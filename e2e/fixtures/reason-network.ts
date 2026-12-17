#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const root = dirname(process.argv[1]!);
const args = process.argv.slice(2);
const agent = process.env["REASON_NETWORK_AGENT"], session = process.env["REASON_NETWORK_SESSION"];
const record = (event: string) => appendFileSync(join(root, "events"), JSON.stringify({ agent, session, event }) + "\n");
record(args.join(" "));
if (args[0] === "mcp") {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    if (id === undefined) continue;
    let result;
    if (method === "initialize") {
      result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "reason-network", version: "1" }, instructions: `Native instructions for ${session} in ${root}` };
    } else if (method === "tools/list") {
      const tools = ["list_team", "send_message", "check_inbox", "message_status", "ask_user"].map((name) => ({
        name, description: `Native Reason Network ${name}`, inputSchema: { type: "object", properties: { message: { type: "string" } } },
      }));
      result = { tools };
    } else if (method === "tools/call") {
      const { name, arguments: input } = params;
      if (name === "send_message") writeFileSync(join(root, "post-tool-use"), `<reason-message>Reply to ${session}: ${input.message}</reason-message>`);
      result = { content: [{ type: "text", text: `${session}/${name}: ${input.message ?? "received"}` }], isError: name === "ask_user" };
    } else throw Error(`Unknown method ${method}`);
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
  record("mcp closed");
} else if (args[0] === "hook" && ["poll", "post-tool-use"].includes(args[2]!)) {
  const path = join(root, args[2]!);
  if (existsSync(path)) {
    console.log(readFileSync(path, "utf8"));
    unlinkSync(path);
  }
}
