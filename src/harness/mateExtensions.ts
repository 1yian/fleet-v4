import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, type EntryId } from "@earendil-works/pi-durable";
import type { BusyMode } from "./fleetExtension.ts";
import { connectMcpServers, readMcpServers } from "./mateMcp.ts";
import type { Dispatch, HostMessage, Lifecycle } from "./piExtensionHost.ts";

type Deliver = (text: string, mode?: BusyMode) => Promise<void>;

function extensionFiles(home: string) {
  const dir = join(home, "extensions");
  try {
    if (existsSync(dir)) return readdirSync(dir).sort().filter((name) => /\.(ts|m?js)$/u.test(name) && !name.endsWith(".d.ts"))
      .map((name) => join(dir, name)).filter((path) => {
        try { return statSync(path).isFile(); } catch { console.warn(`First Mate: unreadable extension ${basename(path)}`); return false; }
      });
  } catch { console.warn("First Mate: could not read extensions directory"); }
  return [];
}

async function startExtension(path: string, deliver: Deliver) {
  const source = basename(path), warn = (hook: string) => console.warn(`First Mate: extension ${source} failed at ${hook}`);
  const worker = new Worker(new URL("./piExtensionHost.ts", import.meta.url), { workerData: path });
  const ready = Promise.withResolvers<Extract<HostMessage, { type: "ready" }> | undefined>();
  const waiting = new Map<number, () => void>(), deliveries = new Set<Promise<void>>();
  let sequence = 0, exited = false;
  worker.on("error", () => { warn("execution"); ready.resolve(undefined); });
  worker.on("exit", () => {
    exited = true;
    ready.resolve(undefined);
    for (const resolve of waiting.values()) resolve();
  });
  worker.on("message", (message: HostMessage) => {
    switch (message.type) {
      case "ready": ready.resolve(message); break;
      case "error": warn(message.hook); break;
      case "message": {
        const result = deliver(`[Extension ${source}] ${message.text}`, message.deliverAs).catch(() => warn("sendUserMessage"));
        deliveries.add(result);
        void result.finally(() => deliveries.delete(result));
        break;
      }
      case "done": void Promise.all(deliveries).then(() => waiting.get(message.id)?.()); break;
    }
  });
  const timer = setTimeout(() => { warn("startup timeout"); ready.resolve(undefined); }, 5_000);
  const started = await ready.promise;
  clearTimeout(timer);
  if (!started) { await worker.terminate(); return; }
  let queue: Promise<void> = Promise.resolve();
  const run = async (event: Lifecycle, timeout: number) => {
    if (exited) return;
    const id = ++sequence;
    try {
      worker.postMessage({ event, id } satisfies Dispatch);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeout);
        waiting.set(id, () => { clearTimeout(timer); resolve(); });
      });
    } catch { warn(event.type); }
    finally { waiting.delete(id); }
  };
  const dispatch = (event: Lifecycle, timeout = 2_000) => (queue = queue.then(() => run(event, timeout)));
  return {
    servers: started.servers, dispatch,
    async close() { await dispatch({ type: "session_shutdown", reason: "quit" }, 2_000); await worker.terminate(); },
  };
}

export async function loadMateExtensions(home: string, scrub: (text: string) => string, deliver: Deliver, isPrimaryMate?: (convId: string) => boolean) {
  const servers = readMcpServers(home);
  const hosts = (await Promise.all(extensionFiles(home).map((path) => startExtension(path, deliver).catch(() => {
    console.warn(`First Mate: could not load extension ${basename(path)}`);
  })))).filter((host) => !!host);
  for (const host of hosts) for (const [name, config] of host.servers) if (!servers.has(name)) servers.set(name, config);
  const mcp = await connectMcpServers(servers, scrub);
  let turnIndex = 0;
  const dispatch = (event: Lifecycle, timeout?: number) => Promise.all(hosts.map((host) => host.dispatch(event, timeout)));
  const turnEnd = (messageEntryId: EntryId, message: AssistantMessage, ids: readonly EntryId[] = [], toolResults: ToolResultMessage[] = []) => {
    const messages = [message, ...toolResults], more = ids.length > 0;
    return dispatch({
      type: "turn_end", turnIndex: turnIndex++, message, messageEntryId: String(messageEntryId), toolResults, toolResultEntryIds: ids.map(String),
      entries: [], continue: more, outcome: "completed",
      context: { contextEntries: [], contextMessages: messages, llmMessages: messages, pendingMessages: [], canContinue: more },
    }, more ? 150 : undefined);
  };
  if (hosts.length) mcp.extensions.push(defineExtension({
    name: "mate-lifecycle",
    hooks: [hook(GenerationTask, {
      async afterTools(assistant, results, api, context) {
        if (isPrimaryMate && !isPrimaryMate(String(api.conversationId))) return undefined;
        const [entry, ...output] = await Promise.all([assistant, ...results].map((id) => api.entry(id, context)));
        const message = entry?.model?.find((m) => m.role === "assistant");
        if (message) await turnEnd(assistant, message, results, output.flatMap((e) => e?.model?.filter((m) => m.role === "toolResult") ?? []));
        return undefined;
      },
    })],
  }));
  return {
    extensions: mcp.extensions,
    start() { turnIndex = 0; void dispatch({ type: "agent_start" }); },
    answer(id: EntryId, message: AssistantMessage) { if (message.stopReason !== "toolUse") void turnEnd(id, message); },
    settled(aborted: boolean) { void dispatch({ type: "agent_settled", aborted }); },
    close: () => Promise.allSettled([mcp.close(), ...hosts.map((host) => host.close())]),
  };
}
