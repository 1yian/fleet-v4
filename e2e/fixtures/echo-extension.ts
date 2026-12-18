import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";

const record = (text: string) => appendFileSync(join(import.meta.dirname, "events"), `${text}\n`);
const extension: ExtensionFactory = (pi: ExtensionAPI) => {
  let busy = false, timer: ReturnType<typeof setInterval>;
  pi.on("session_start", async (event, ctx) => {
    const id = ctx.sessionManager.getSessionId(), name = ctx.sessionManager.getSessionName();
    record(`${event.type}:${id}:${name}:${ctx.cwd}`);
    await Promise.resolve();
    pi.registerMcpServer("plugin", {
      command: process.execPath, args: [join(import.meta.dirname, "echo-mcp.ts"), "plugin"], env: { SESSION_ID: id },
      description: "Plugin echo service", exposure: "deferred",
    });
    const inbox = join(import.meta.dirname, "inbound");
    timer = setInterval(() => {
      if (busy || !existsSync(inbox)) return;
      unlinkSync(inbox);
      pi.sendUserMessage("Idle delivery");
    }, 20);
  });
  pi.on("session_info_changed", (event) => record(`${event.type}:${event.name}`));
  pi.on("agent_start", (event) => { busy = true; record(event.type); });
  pi.on("turn_end", async (event) => {
    const result = event.toolResults[0];
    record(`${event.type}:${event.turnIndex}:${result?.toolName ?? "final"}`);
    if (!busy || result?.toolName !== "mcp__plugin__echo") return;
    await Bun.sleep(5);
    pi.sendUserMessage("New priority", { deliverAs: "steer" });
    pi.sendUserMessage("Next task", { deliverAs: "followUp" });
  });
  pi.on("agent_settled", (event) => { busy = false; record(`${event.type}:${event.aborted}`); });
  pi.on("session_shutdown", (event) => { clearInterval(timer); record(`${event.type}:${event.reason}`); });
};
export default extension;
