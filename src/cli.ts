#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { FLEET_AXI_VERSION, HUMANIZE_TIMEOUT_SECONDS } from "./axi/shims.ts";
import { resolveFleetHome } from "./config/home.ts";
import type * as lifecycle from "./lifecycle.ts";

export const createFleetInstance: typeof lifecycle.createFleetInstance = async (opts) => (await import("./lifecycle.ts")).createFleetInstance(opts);
export const serveFleet: typeof lifecycle.serveFleet = async (...args) => (await import("./lifecycle.ts")).serveFleet(...args);

async function forwardAxiToDaemon(args: readonly string[]): Promise<number> {
  const humanize = args[0] === "humanize", errors = humanize ? process.stderr : process.stdout;
  if (humanize && args.length === 1 && !process.stdin.isTTY) args = [...args, "--", await Bun.stdin.text()];
  const fleetHome = resolveFleetHome();
  let apiUrl = process.env["FLEET_API_URL"] ?? "";
  if (!apiUrl) { const pidFile = join(fleetHome, "fleet.pid"); if (existsSync(pidFile)) try { const d = JSON.parse(readFileSync(pidFile, "utf8")) as { host?: string; port?: number }; if (d.port) apiUrl = `http://${!d.host || d.host === "0.0.0.0" ? "127.0.0.1" : d.host}:${d.port}`; } catch {} }
  apiUrl ||= "http://127.0.0.1:4100";
  const tokenPath = join(fleetHome, "secrets", "axi.token"), token = process.env["FLEET_AXI_TOKEN"] ?? (existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : "");
  try {
    const res = await fetch(`${apiUrl}/api/axi`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Fleet-Cwd": process.cwd() }, body: JSON.stringify({ args }), timeout: false, signal: AbortSignal.timeout(humanize ? HUMANIZE_TIMEOUT_SECONDS * 1000 : 120_000) });
    (res.ok ? process.stdout : errors).write(await res.text()); return res.status === 200 ? 0 : res.status === 400 ? 2 : 1;
  } catch { errors.write(`error: Fleet daemon unreachable at ${apiUrl}\nhelp: Start Fleet with \`fleet daemon start\` or \`fleet up\`\n`); return 1; }
}

const AXI_COMMANDS = new Set(["trigger", "discord", "humanize", "models", "card", "fork", "browser", "setup", "status"]);

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "-v" || args[0] === "-V" || args[0] === "--version")) { console.log(FLEET_AXI_VERSION); return; }
  const cmd = args[0] ?? "up";
  if (AXI_COMMANDS.has(cmd)) { process.exitCode = await forwardAxiToDaemon(args); return; }
  if (cmd === "review-acp") {
    if (args.length !== 2 || args[1] !== "install") { console.error("Usage: fleet review-acp install"); process.exitCode = 1; return; }
    try { await (await import("./runner/installReviewAcp.ts")).installReviewAcp(); console.log("Fleet v4 reviewer and fixer configured for acp:fleet."); }
    catch (error) { console.error((error as Error).message); process.exitCode = 1; }
    return;
  }
  if (cmd === "tui") return (await import("./tui/index.ts")).runTui(args.slice(1));
  if (cmd === "help" || cmd === "--help" || cmd === "-h") { console.log("Fleet - Local & Multi-Machine Parallel Agent Factory & First Mate\n\nLifecycle: fleet up | tui | review-acp install | daemon install|status|start|stop|restart|logs|uninstall | doctor | host list|discover|add|probe|bootstrap | lock --slots N -- <cmd...>\nAXI: fleet card <create|update|dispatch|ask|return|attach|close|cancel|list|get|needs|initiative> | fork <create|list|finish|promote> | browser reclaim | trigger | discord | humanize [draft] | models | status | setup"); return; }
  if (cmd === "lock") {
    const slots = args.indexOf("--slots"), maxSlots = Math.max(1, Number(slots >= 0 ? args[slots + 1] : 2) || 2), dashIdx = args.indexOf("--"), cmdParts = dashIdx >= 0 ? args.slice(dashIdx + 1) : args.slice(1);
    if (!cmdParts.length) { console.error("Usage: fleet lock --slots N -- <command>"); process.exit(1); }
    const lockRoot = join(resolveFleetHome(), "locks"); mkdirSync(lockRoot, { recursive: true });
    let acquired: string | null = null;
    while (!acquired) { for (let i = 0; i < maxSlots; i++) try { const d = join(lockRoot, `slot-${i}`); mkdirSync(d); acquired = d; break; } catch {} if (!acquired) await new Promise((r) => setTimeout(r, 150)); }
    try { process.exit(await Bun.spawn(cmdParts, { stdout: "inherit", stderr: "inherit", stdin: "inherit" }).exited); } finally { try { rmdirSync(acquired); } catch {} }
  }
  return (await import("./lifecycle.ts")).runLifecycle(cmd, args);
}

if (import.meta.main) void main();
