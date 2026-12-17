import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defineExtension, defineTool, GenerationTask, hook, section } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createMcpToolName, McpClient, mcpNamespace, mcpServerSummary, normalizeMcpInputSchema, StdioTransport, toLlmContent } from "@earendil-works/pi-mcp";
import { resolveFleetHome } from "../config/home.ts";

const execute = promisify(execFile);
const server = "reason-network", agent = "pi", session = "firstmate";
const identity = { REASON_NETWORK_AGENT: agent, REASON_NETWORK_SESSION: session };

export async function connectReasonNetwork(fleetHome: string, deliver: (text: string) => Promise<void>, report: (error: unknown) => void) {
  const cwd = homedir();
  const override = process.env["FLEET_REASON_NETWORK_BIN"], binDir = process.env["REASON_NETWORK_BIN_DIR"];
  const binary = override !== undefined ? Bun.which(override) : fleetHome === resolveFleetHome()
    ? (binDir ? Bun.which(resolve(cwd, binDir, server)) : null) ?? Bun.which(join(cwd, ".reason", "bin", server)) ?? Bun.which(join(cwd, ".local", "bin", server))
    : null;
  if (!binary) return;
  const client = new McpClient({ name: "fleet", version: "4", connectTimeoutMs: 1_000, requestTimeoutMs: 11 * 60_000 });
  const discovery = AbortSignal.timeout(2_500);
  let tools;
  try {
    await client.connect(new StdioTransport({ command: binary, args: ["mcp"], cwd, env: identity }));
    tools = await client.listTools({ signal: discovery });
  } catch (error) {
    await client.close().catch(report);
    report(error);
    return;
  }

  let tail = Promise.resolve("");
  const run = (...args: string[]) => {
    tail = tail.then(async () => {
      const { stdout } = await execute(binary, args, { cwd, env: { ...process.env, ...identity }, timeout: 10_000 });
      return stdout.trim();
    }).catch((error) => { report(error); return ""; });
    return tail;
  };
  const event = (...args: string[]) => run("hook", agent, ...args, "--session", session);
  let state: "running" | "paused" | "closed" = "running";
  let busy = false, polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const receive = async (kind: "poll" | "post-tool-use") => {
    if (state !== "running") return;
    const text = await event(kind);
    if (text) await deliver(text);
  };
  const poll = async () => {
    if (busy || polling) return;
    polling = true;
    try { await receive("poll"); } catch (error) { report(error); } finally { polling = false; }
  };

  const instructions = client.instructions;
  const extension = defineExtension({
    name: server,
    namespace: { name: mcpNamespace(server), description: mcpServerSummary(undefined, instructions), instructions },
    sections: [section(server, () => instructions)],
    tools: tools.map((tool) => defineTool({
      name: createMcpToolName(server, tool.name), description: tool.description ?? tool.name,
      parameters: normalizeMcpInputSchema(tool.inputSchema), deferred: true,
      execute: async (args, _api, context) => {
        const result = await client.callTool(tool.name, args as Record<string, unknown>, { signal: context.abortSignal });
        return { output: toLlmContent(result), isError: result.isError === true };
      },
    })),
    hooks: [hook(GenerationTask, {
      afterTools: async () => {
        await receive("post-tool-use");
        return undefined;
      },
    })],
  });
  return {
    extensions: [extension, createToolSearchExtension()],
    start() {
      void event("status", "--state", "idle");
      void event("doing", "--doing", "Fleet First Mate");
      timer = setInterval(poll, 5_000);
      void poll();
    },
    async setBusy(active: boolean) {
      if (state === "closed" || busy === active) return;
      busy = active;
      await event("status", "--state", active ? "busy" : "idle");
      if (!active) void poll();
    },
    pause() {
      state = "paused";
      clearInterval(timer);
    },
    async close() {
      state = "closed";
      clearInterval(timer);
      await client.close().catch(report);
      await event("session-end");
    },
  };
}
