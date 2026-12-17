#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = process.env["HOME"]!;
if (process.cwd() !== root) throw Error("Reason fixture must run in its isolated home");
const args = process.argv.slice(2);
const agent = process.env["REASON_NETWORK_AGENT"], session = process.env["REASON_NETWORK_SESSION"];
const record = (event: string) => appendFileSync(join(root, "events"), JSON.stringify({ agent, session, event, binary: process.argv[1] }) + "\n");
const string = { type: "string" }, boolean = { type: "boolean" }, strings = { type: "array", items: string };
const schema = (properties: Record<string, object>, required: string[] = []) => ({ type: "object", properties: { session_id: string, ...properties }, required });
const tools = [
  { name: "list_team", description: "List your team's live agent sessions", inputSchema: schema({ filter: string, all: boolean }) },
  { name: "send_message", description: "Send a message to one teammate's agent session", inputSchema: schema({ idempotency_key: string, to: string, message: string, reply_to: string, notify: boolean, files: strings }, ["to", "message"]) },
  { name: "check_inbox", description: "Read messages sent to this session", inputSchema: schema({ wait_secs: { type: "integer", minimum: 0 } }) },
  { name: "message_status", description: "Check your outgoing messages without resending", inputSchema: schema({ ids: strings }, ["ids"]) },
  { name: "ask_user", description: "Ask your own user with a pop-up on their screen", inputSchema: schema({ question: string, about: string }, ["question"]) },
];
record(args.join(" "));
if (args[0] === "mcp") {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, params, id } = JSON.parse(line);
    if (id === undefined) continue;
    let result;
    if (method === "initialize") {
      result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "reason-network", version: "1" }, instructions: `Native instructions for ${session} in ${root}` };
    } else if (method === "tools/list") {
      result = { tools };
    } else if (method === "tools/call") {
      const { name, arguments: input } = params;
      const tool = tools.find(t => t.name === name);
      const missing = tool?.inputSchema.required.find(key => !Object.hasOwn(input ?? {}, key));
      if (!tool || missing) {
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: missing ? `missing field ${missing}` : `Unknown tool ${name}` } }));
        continue;
      }
      const resultText = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
      switch (name) {
        case "list_team": result = resultText("sam/release@laptop  pi  idle"); break;
        case "check_inbox": result = resultText("No messages."); break;
        case "message_status": result = resultText(JSON.stringify(input.ids.map((id: string) => ({ id, stage: "unknown" })))); break;
        case "ask_user": result = input.about
          ? resultText(`no message ${input.about} from a teammate to this session`, true)
          : resultText("Sam approved."); break;
        case "send_message":
          writeFileSync(join(root, "post-tool-use"), `<reason-message>Reply to ${session}: ${input.message}</reason-message>`);
          result = resultText(`→ ${input.to}: queued\nmessage id msg-1\n`); break;
      }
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
