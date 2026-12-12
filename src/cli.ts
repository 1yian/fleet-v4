#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FLEET_AXI_VERSION } from "./axi/shims.ts";
import { CardStore } from "./board/store.ts";
import { EventBus } from "./board/types.ts";
import { ConfigStore, resolveFleetHome } from "./config/store.ts";
import { acquireInstanceLock, getDaemonStatus, installDaemon, restartDaemon, serviceUrl, showDaemonLogs, startDaemon, stopDaemon, uninstallDaemon } from "./daemon.ts";
import { DecisionLayer } from "./decisions/decide.ts";
import type { BashPolicyConfig } from "./harness/bashTool.ts";
import { FleetRuntime } from "./harness/runtime.ts";
import { DreamingService } from "./memory/dreaming.ts";
import { ModelRouter } from "./router/modelRouter.ts";
import type { PeerDiscovery } from "./runner/hosts.ts";
import { machineReview } from "./runner/review.ts";
import { SecretScrubber } from "./security/secretScrubber.ts";
import { SecretStore } from "./security/secretStore.ts";
import { startFleetHttpServer } from "./server/http.ts";

export async function createFleetInstance(opts?: {
  readonly fleetHome?: string; readonly peerDiscovery?: PeerDiscovery; readonly startScheduler?: boolean;
  readonly pollIntervalMs?: number; readonly wakeCoalesceMs?: number; readonly minWakeGapMs?: number;
  readonly compactTokenThreshold?: number; readonly cacheColdMs?: number; readonly coldCompactMinTokens?: number;
  readonly dreamEveryNTurns?: number; readonly dreamEveryNCards?: number; readonly optchatBudget?: number;
  readonly staleCardThresholdMs?: number; readonly bashPolicy?: Partial<BashPolicyConfig>; readonly workerToolLeaseMs?: number; readonly beforeStart?: (runtime: FleetRuntime) => void;
}): Promise<FleetRuntime> {
  const fleetHome = resolveFleetHome(opts?.fleetHome), configStore = new ConfigStore(fleetHome), cfg = configStore.get(), secretStore = new SecretStore(fleetHome), bus = new EventBus();
  const scrubber = new SecretScrubber(secretStore, (e) => bus.publish("security.redacted", { count: e.count, names: e.names }));
  const cards = new CardStore(fleetHome, bus, (mate) => configStore.get().lanes.find((l) => l.id === mate)?.parentMateId ?? "firstmate", (owner, project) => {
    const lane = configStore.get().lanes.find((l) => l.id === owner);
    if (!configStore.getRepo(project) || (owner !== "firstmate" && (!lane || (lane.allowedRepos.length && !lane.allowedRepos.includes(project))))) throw Error("Project unavailable to trigger owner");
  }, (text) => scrubber.scrubText(text));
  const router = await ModelRouter.create(cfg), decisions = new DecisionLayer(router, { jevModelId: cfg.jevModel, jevThreshold: cfg.jevThreshold });
  const dreaming = new DreamingService({ memoryDir: configStore.memoryDir, router, cards, scrubber, bus });
  const runtime = new FleetRuntime({ configStore, secretStore, scrubber, bus, cards, router, decisions, dreaming, peerDiscovery: opts?.peerDiscovery, pollIntervalMs: opts?.pollIntervalMs, wakeCoalesceMs: opts?.wakeCoalesceMs, minWakeGapMs: opts?.minWakeGapMs, compactTokenThreshold: opts?.compactTokenThreshold, cacheColdMs: opts?.cacheColdMs, coldCompactMinTokens: opts?.coldCompactMinTokens, dreamEveryNTurns: opts?.dreamEveryNTurns, dreamEveryNCards: opts?.dreamEveryNCards, optchatBudget: opts?.optchatBudget, staleCardThresholdMs: opts?.staleCardThresholdMs, bashPolicy: opts?.bashPolicy, workerToolLeaseMs: opts?.workerToolLeaseMs });
  opts?.beforeStart?.(runtime);
  if (opts?.startScheduler !== false) await runtime.start();
  return runtime;
}

export async function serveFleet(fleetHome: string, host: string, port: number, options: { beforeStart?: (runtime: FleetRuntime) => void; restartGraceMs?: number } = {}) {
  const releaseLock = acquireInstanceLock(fleetHome, { host, port });
  let runtime: FleetRuntime | null = null;
  try {
    runtime = await createFleetInstance({ fleetHome, startScheduler: false, beforeStart: options.beforeStart });
    let server: ReturnType<typeof startFleetHttpServer> | undefined, closing = false;
    const shutdown = async (waitForMate: boolean) => {
      if (closing) return;
      closing = true;
      if (waitForMate) await runtime?.stopAtQuietPoint(options.restartGraceMs); else await runtime?.stop();
      server?.stop(); runtime?.cards.close(); releaseLock(); process.exit(0);
    };
    process.on("SIGINT", () => void shutdown(false)); process.on("SIGTERM", () => void shutdown(true)); process.on("exit", () => releaseLock());
    const instance = runtime;
    await instance.start(() => { server = startFleetHttpServer(instance, { host, port }); console.log(`Fleet running at http://${server.hostname}:${server.port} (home: ${fleetHome})`); });
  } catch (err) { await runtime?.stop().catch(() => {}); runtime?.cards.close(); releaseLock(); throw err; }
}

const BootstrapReview = z.object({ instance: z.object({ pid: z.number() }), diagnostics: z.object({ hosts: z.array(z.object({ hostId: z.string(), reachable: z.boolean(), error: z.string().optional() })) }) });

async function installedReviewFailure(status: { readonly host: string | null; readonly port: number | null; readonly pid: number | null }, hostId: string): Promise<string | null> {
  if (!status.host || !status.port || !status.pid) return "the service did not report its address and process";
  try {
    const res = await fetch(`${serviceUrl(status.host, status.port)}/api/bootstrap`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return `the service answered HTTP ${res.status}`;
    const { instance, diagnostics } = BootstrapReview.parse(await res.json());
    if (instance.pid !== status.pid) return `${status.host}:${status.port} is answered by another process (${instance.pid}), not the installed service (${status.pid})`;
    const probe = diagnostics.hosts.find((h) => h.hostId === hostId);
    return !probe ? "the service did not check this machine" : probe.error ?? (probe.reachable ? null : "this machine is unreachable");
  } catch (error) { return (error as Error).message; }
}

const flagVal = (args: string[], flag: string) => { const idx = args.indexOf(flag); return idx >= 0 ? args[idx + 1] : undefined; };

async function forwardAxiToDaemon(args: readonly string[]): Promise<number> {
  const fleetHome = resolveFleetHome();
  let apiUrl = process.env["FLEET_API_URL"] ?? "";
  if (!apiUrl) { const pidFile = join(fleetHome, "fleet.pid"); if (existsSync(pidFile)) try { const d = JSON.parse(readFileSync(pidFile, "utf8")) as { host?: string; port?: number }; if (d.port) apiUrl = `http://${!d.host || d.host === "0.0.0.0" ? "127.0.0.1" : d.host}:${d.port}`; } catch {} }
  apiUrl ||= "http://127.0.0.1:4100";
  const tokenPath = join(fleetHome, "secrets", "axi.token"), token = process.env["FLEET_AXI_TOKEN"] ?? (existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : "");
  try {
    const res = await fetch(`${apiUrl}/api/axi`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ args }), signal: AbortSignal.timeout(120_000) });
    process.stdout.write(await res.text()); return res.status === 200 ? 0 : res.status === 400 ? 2 : 1;
  } catch { process.stdout.write(`error: Fleet daemon unreachable at ${apiUrl}\nhelp: Start Fleet with \`fleet daemon start\` or \`fleet up\`\n`); return 1; }
}

const AXI_COMMANDS = new Set(["trigger", "models", "cards", "card", "view", "dispatch", "initiative", "needs", "escalate", "return", "emit", "decide", "close", "cancel", "setup", "ui", "status"]);

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "-v" || args[0] === "-V" || args[0] === "--version")) { console.log(FLEET_AXI_VERSION); return; }
  const cmd = args[0] ?? "up";
  if (AXI_COMMANDS.has(cmd)) { process.exitCode = await forwardAxiToDaemon(args); return; }
  if (cmd === "help" || cmd === "--help" || cmd === "-h") { console.log("Fleet - Local & Multi-Machine Parallel Agent Factory & First Mate\n\nLifecycle: fleet up | daemon install|status|start|stop|restart|logs|uninstall | doctor | host list|discover|add|probe|bootstrap | lock --slots N -- <cmd...>\nAXI: fleet trigger | models | cards | card <id> | dispatch | initiative | needs | escalate | return | emit | close | cancel | status | setup | ui"); return; }
  if (cmd === "daemon") {
    const sub = args[1] ?? "status", fleetHome = resolveFleetHome();
    if (sub === "logs") { const raw = flagVal(args, "--lines") ?? flagVal(args, "-n"); return showDaemonLogs(fleetHome, { lines: raw ? Number(raw) || 100 : 100, follow: args.includes("--follow") || args.includes("-f") }); }
    if (sub === "install") {
      const store = new ConfigStore(fleetHome), cfg = store.get(), port = Number(flagVal(args, "--port") ?? cfg.port), host = flagVal(args, "--host") ?? cfg.host;
      if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error(`Invalid port: ${port}`); process.exit(1); }
      await machineReview(store, store.getLocalHost(), true);
      const status = await installDaemon({ fleetHome, host, port }); console.log(JSON.stringify(status, null, 2));
      if (!status.healthy) { process.exitCode = 1; return; }
      const failure = await installedReviewFailure(status, store.getLocalHost().id);
      if (failure) { console.error(`Fleet is installed but its service cannot run local review: ${failure}`); process.exitCode = 1; }
      return;
    }
    const actions: Record<string, () => Promise<{ healthy: boolean }>> = { status: () => getDaemonStatus(fleetHome), start: () => startDaemon(fleetHome), stop: () => stopDaemon(fleetHome), restart: () => restartDaemon(fleetHome), uninstall: () => uninstallDaemon(fleetHome) };
    const fn = actions[sub]; if (!fn) { console.error("Usage: fleet daemon install [--host H] [--port P] | status | start | stop | restart | logs [-f] | uninstall"); process.exit(1); }
    const status = await fn(); console.log(JSON.stringify(status, null, 2)); if ((sub === "start" || sub === "restart") && !status.healthy) process.exitCode = 1; return;
  }
  if (cmd === "lock") {
    const maxSlots = Math.max(1, Number(flagVal(args, "--slots") ?? 2) || 2), dashIdx = args.indexOf("--"), cmdParts = dashIdx >= 0 ? args.slice(dashIdx + 1) : args.slice(1);
    if (!cmdParts.length) { console.error("Usage: fleet lock --slots N -- <command>"); process.exit(1); }
    const lockRoot = join(resolveFleetHome(), "locks"); mkdirSync(lockRoot, { recursive: true });
    let acquired: string | null = null;
    while (!acquired) { for (let i = 0; i < maxSlots; i++) try { const d = join(lockRoot, `slot-${i}`); mkdirSync(d); acquired = d; break; } catch {} if (!acquired) await new Promise((r) => setTimeout(r, 150)); }
    try { process.exit(await Bun.spawn(cmdParts, { stdout: "inherit", stderr: "inherit", stdin: "inherit" }).exited); } finally { try { rmdirSync(acquired); } catch {} }
  }
  if (cmd === "up") { const fleetHome = resolveFleetHome(), cfg = new ConfigStore(fleetHome).get(); return serveFleet(fleetHome, flagVal(args, "--host") ?? cfg.host, Number(flagVal(args, "--port") ?? cfg.port)); }
  const runtime = await createFleetInstance({ startScheduler: false });
  try {
    if (cmd === "host") {
      const sub = args[1] ?? "list";
      if (sub === "list") console.log(JSON.stringify({ hosts: runtime.configStore.get().hosts }, null, 2));
      else if (sub === "discover") console.log(JSON.stringify({ peers: runtime.discoverPeers() }, null, 2));
      else if (args[2] && ["add", "probe", "bootstrap"].includes(sub)) {
        const result = sub === "add" ? await runtime.addAndBootstrapHost({ sshTarget: args[2] }) : await runtime.probeHostById(args[2], sub === "bootstrap");
        const probe = "probe" in result ? result.probe : result;
        console.log(JSON.stringify(result, null, 2));
        if (!probe.reachable || probe.error) process.exitCode = 1;
      }
      else { console.error("Usage: fleet host list | discover | add <ssh-target> | probe <id> | bootstrap <id>"); process.exitCode = 1; }
    } else if (cmd === "doctor") {
      const [accounts, diagnostics] = await Promise.all([runtime.router.getAccountStatuses(), runtime.runDiagnostics({ probeRemoteHosts: true })]);
      console.log(JSON.stringify({ fleetHome: runtime.configStore.fleetHome, accounts: accounts.map((a) => ({ id: a.id, family: a.family, authType: a.authType, healthy: a.healthy })), jev: runtime.decisions.getStats(), scrubber: runtime.scrubber.getStats(), pulse: runtime.cards.getPulse(), diagnostics }, null, 2));
    } else { console.error(`Unknown command: ${cmd}`); process.exitCode = 1; }
  } finally { await runtime.stop(); runtime.cards.close(); }
}

if (import.meta.main) void main();
