import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createMcpToolName, McpClient, mcpNamespace, mcpServerSummary, normalizeMcpInputSchema, StdioTransport, StreamableHttpTransport, toMcpModelContent, validateMcpServerConfig } from "@earendil-works/pi-mcp";

const globMatch = (pattern: string, name: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u").test(name);

function toolExposure(config: { exposure?: unknown; toolExposure?: unknown }, tool: string) {
  const overrides = config.toolExposure;
  if (overrides && typeof overrides === "object") {
    if (Object.hasOwn(overrides, tool)) return Reflect.get(overrides, tool);
    const match = Object.keys(overrides).filter((pattern) => pattern.includes("*") && globMatch(pattern, tool)).sort((a, b) => b.length - a.length)[0];
    if (match) return Reflect.get(overrides, match);
  }
  return config.exposure ?? "codemode";
}

const expandHome = (value: string) => value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;

export function readMcpServers(home: string) {
  const servers = new Map<string, unknown>(), file = join(home, "mcp.json");
  try {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf8").trim();
      if (raw) for (const [name, config] of Object.entries(JSON.parse(raw).mcpServers ?? {})) servers.set(name, config);
    }
  } catch { console.warn("First Mate: could not read mcp.json"); }
  return servers;
}

export async function connectMcpServers(servers: Map<string, unknown>, scrub: (text: string) => string) {
  const clients: McpClient[] = [], names = new Set<string>();
  const connections = await Promise.all([...servers].map(async ([name, raw]) => {
    const server = validateMcpServerConfig(name, raw);
    if (server.kind === "invalid") { console.warn(`First Mate: invalid MCP server ${name}`); return; }
    const { config } = server;
    if (config.enabled === false) return;
    const timeout = (config.timeout ?? 60) * 1000, startup = Math.min(timeout, 5_000);
    const client = new McpClient({ name: "fleet", version: "4", protocol: config.protocol, requestTimeoutMs: timeout, connectTimeoutMs: startup });
    try {
      await client.connect(server.kind === "http"
        ? new StreamableHttpTransport({ url: server.config.url, headers: server.config.headers })
        : new StdioTransport({ command: expandHome(server.config.command), args: server.config.args?.map(expandHome), cwd: resolve(homedir(), expandHome(server.config.cwd ?? ".")), env: server.config.env }));
      const tools = client.serverCapabilities?.tools ? await client.listTools({ timeoutMs: startup }) : [];
      clients.push(client);
      return { name, config, client, tools };
    } catch {
      console.warn(`First Mate: could not load MCP server ${name}`);
      await client.close().catch(() => {});
    }
  }));
  const extensions: Extension[] = [], instructions: string[] = [];
  let search = false;
  for (const connection of connections) {
    if (!connection) continue;
    const { name, config, client } = connection;
    const namespace = mcpNamespace(name), description = mcpServerSummary(config.description, client.instructions);
    const tools = connection.tools.flatMap((tool) => {
      const exposure = toolExposure(config, tool.name);
      if (exposure === "hidden") return [];
      const direct = exposure === "direct" || exposure === "immediate", codemode = exposure === "codemode" || exposure === "codemode-deferred";
      if (!direct && !codemode && exposure !== "deferred") { console.warn(`First Mate: unknown MCP exposure on ${name}`); return []; }
      if (exposure === "deferred") search = true;
      const toolName = createMcpToolName(name, tool.name, (key) => names.has(key));
      if (names.has(toolName)) return [];
      names.add(toolName);
      const label = [tool.description, tool.title].find((text) => typeof text === "string" && text.trim());
      return [defineTool({
        name: toolName, description: scrub(label || `${name}/${tool.name}`),
        parameters: normalizeMcpInputSchema(tool.inputSchema), deferred: direct ? undefined : true, callers: codemode ? ["tools"] : undefined,
        async execute(args, _api, context) {
          const result = await client.callTool(tool.name, args as Record<string, unknown>, { signal: context.abortSignal });
          return { output: await toMcpModelContent(name, result), isError: result.isError };
        },
      })];
    });
    if (tools.length) {
      extensions.push(defineExtension({ name: `mcp:${name}`, namespace: { name: namespace, description: scrub(description), instructions: client.instructions && scrub(client.instructions) }, tools }));
      if (client.instructions) instructions.push(`${namespace}:\n${scrub(client.instructions)}`);
    }
  }
  if (search) extensions.push(createToolSearchExtension());
  if (instructions.length) extensions.push(defineExtension({ name: "mcp-instructions", sections: [section("mcp", () => instructions.join("\n\n"))] }));
  return { extensions, close: () => Promise.allSettled(clients.map((client) => client.close())) };
}
