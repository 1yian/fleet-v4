import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext, ExtensionEvent, McpServerConfig } from "@earendil-works/pi-coding-agent";

export type Lifecycle = Extract<ExtensionEvent, { type: "session_start" | "session_info_changed" | "agent_start" | "turn_end" | "agent_settled" | "session_shutdown" }>;
export type Dispatch = { event: Lifecycle; id?: number };
export type HostMessage =
  | { type: "ready"; servers: [string, McpServerConfig][] }
  | { type: "message"; text: string; deliverAs?: "steer" | "followUp" }
  | { type: "error"; hook: string }
  | { type: "done"; id: number };

const post = (message: HostMessage) => parentPort!.postMessage(message);
const ctx = {
  cwd: homedir(),
  sessionManager: { getSessionId: () => "firstmate", getSessionName: () => "firstmate" },
} satisfies Pick<ExtensionContext, "cwd"> & { sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getSessionName"> };

type Handler = (event: Lifecycle, context: typeof ctx) => unknown;
const hooks = new Map<string, Handler[]>(), servers = new Map<string, McpServerConfig>();
const pi = {
  on(type, handler) {
    const list = hooks.get(type) ?? [];
    list.push(handler);
    hooks.set(type, list);
  },
  registerMcpServer(name, config) {
    if (typeof name !== "string") throw Error("Expected MCP server name");
    servers.set(name, config);
  },
  sendUserMessage(text, options) {
    if (typeof text === "string" && text.trim()) post({ type: "message", text, deliverAs: options?.deliverAs });
  },
} satisfies Pick<ExtensionAPI, "registerMcpServer" | "sendUserMessage"> & { on(type: string, handler: Handler): void };

async function dispatch({ event, id }: Dispatch) {
  await Promise.all((hooks.get(event.type) ?? []).map(async (handler) => {
    try { await handler(event, ctx); } catch { post({ type: "error", hook: event.type }); }
  }));
  if (id !== undefined) post({ type: "done", id });
}

const extension = await import(pathToFileURL(workerData).href);
await extension.default(pi);
await dispatch({ event: { type: "session_start", reason: "startup" } });
parentPort!.on("message", dispatch);
post({ type: "ready", servers: [...servers] });
void dispatch({ event: { type: "session_info_changed", name: ctx.sessionManager.getSessionName() } });
