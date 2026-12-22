import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { releaseReserve, storageFull } from "./system/storage.ts";
import { dirname, join, resolve } from "node:path";

const DAEMON_LABEL = "dev.fleet.v4", SYSTEMD_SERVICE = "fleet-v4.service";
interface InstanceLockInfo { readonly pid: number; readonly host: string; readonly port: number; readonly startedAt: number; }
export interface DaemonStatus { readonly platform: NodeJS.Platform; readonly label: string; readonly installed: boolean; readonly loaded: boolean; readonly running: boolean; readonly pid: number | null; readonly host: string | null; readonly port: number | null; readonly url: string | null; readonly healthy: boolean; readonly unitPath: string; readonly logPath: string; readonly fleetHome: string; }

const lockPath = (fh: string) => join(fh, "fleet.pid"), logPath = (fh: string) => join(fh, "logs", "fleet.log");
const domain = () => `gui/${typeof process.getuid === "function" ? process.getuid() : 501}`;
const xml = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const sdq = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const run = (cmd: string[]) => { const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" }); return { ok: r.exitCode === 0, stdout: r.stdout.toString().trim(), stderr: r.stderr.toString().trim() }; };
const must = (cmd: string[], label: string) => { const r = run(cmd); if (!r.ok) throw new Error(`${label} failed: ${r.stderr || r.stdout}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isPidAlive = (pid: number) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; } };

export function readInstanceLock(fh: string): InstanceLockInfo | null {
  const p = lockPath(fh);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<InstanceLockInfo>;
    return typeof raw.pid === "number" ? { pid: raw.pid, host: typeof raw.host === "string" ? raw.host : "127.0.0.1", port: typeof raw.port === "number" ? raw.port : 4100, startedAt: raw.startedAt ?? 0 } : null;
  } catch { return null; }
}

export function acquireInstanceLock(fh: string, info: { readonly host: string; readonly port: number }): () => void {
  mkdirSync(fh, { recursive: true });
  const p = lockPath(fh);
  for (let i = 0; i < 3; i++) {
    try {
      const fd = openSync(p, "wx", 0o600);
      try { writeSync(fd, `${JSON.stringify({ pid: process.pid, ...info, startedAt: Date.now() })}\n`); }
      catch (error) { unlinkSync(p); throw error; }
      finally { closeSync(fd); }
      return () => { if (readInstanceLock(fh)?.pid === process.pid) try { unlinkSync(p); } catch {} };
    } catch (err) {
      if (storageFull(err) && releaseReserve(fh)) continue;
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const ex = readInstanceLock(fh);
      if (ex && isPidAlive(ex.pid)) throw new Error(`Fleet is already running for ${fh} (pid ${ex.pid}, http://${ex.host}:${ex.port}). Stop it first or run 'fleet daemon restart'.`);
      if (!ex) { let fresh = false; try { fresh = Date.now() - statSync(p).mtimeMs < 2000; } catch {} if (fresh) throw new Error(`Fleet startup lock is busy at ${p}. Retry in a moment.`); }
      try { unlinkSync(p); } catch {}
    }
  }
  throw new Error(`Unable to acquire Fleet instance lock at ${p}`);
}

function resolveDaemonUnitPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return join(homedir(), "Library", "LaunchAgents", `${DAEMON_LABEL}.plist`);
  if (platform === "linux") return join(homedir(), ".config", "systemd", "user", SYSTEMD_SERVICE);
  throw new Error(`Daemon installation is supported on macOS and Linux (current platform: ${platform})`);
}

function renderUnit(platform: NodeJS.Platform, opts: { readonly fleetHome: string; readonly host: string; readonly port: number }): string {
  const repoDir = resolve(import.meta.dir, ".."), args = [process.execPath, "run", join(repoDir, "src", "cli.ts"), "up", "--host", opts.host, "--port", String(opts.port)];
  const pathEnv = [...new Set([dirname(process.execPath), ...(process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin").split(":")])].filter(Boolean).join(":"), log = logPath(opts.fleetHome);
  return platform === "darwin"
    ? `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${DAEMON_LABEL}</string>\n  <key>WorkingDirectory</key><string>${xml(repoDir)}</string>\n  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>\n  <key>EnvironmentVariables</key><dict><key>FLEET_HOME</key><string>${xml(opts.fleetHome)}</string><key>HOME</key><string>${xml(homedir())}</string><key>PATH</key><string>${xml(pathEnv)}</string></dict>\n  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ExitTimeOut</key><integer>660</integer><key>ThrottleInterval</key><integer>5</integer>\n  <key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>\n</dict></plist>\n`
    : `[Unit]\nDescription=Fleet v4 Local Agent Harness & Web App\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nWorkingDirectory=${repoDir}\nEnvironment=${sdq(`FLEET_HOME=${opts.fleetHome}`)}\nEnvironment=${sdq(`HOME=${homedir()}`)}\nEnvironment=${sdq(`PATH=${pathEnv}`)}\nExecStart=${args.map(sdq).join(" ")}\nTimeoutStopSec=660\nRestart=always\nRestartSec=5\nStandardOutput=append:${log}\nStandardError=append:${log}\n\n[Install]\nWantedBy=default.target\n`;
}

function parseUnitHostPort(unitPath: string): { host: string | null; port: number | null } {
  if (!existsSync(unitPath)) return { host: null, port: null };
  const t = readFileSync(unitPath, "utf8");
  const h = t.match(/<string>--host<\/string>\s*<string>([^<]+)<\/string>/) ?? t.match(/--host"?\s+"?([^\s"]+)/);
  const p = t.match(/<string>--port<\/string>\s*<string>(\d+)<\/string>/) ?? t.match(/--port"?\s+"?(\d+)/);
  return { host: h?.[1] ?? null, port: p ? Number(p[1]) : null };
}

export const serviceUrl = (host: string, port: number) => { const target = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host; return `http://${target.includes(":") ? `[${target}]` : target}:${port}`; };
const probeHealth = async (host: string, port: number, timeoutMs = 1500) => { try { return (await fetch(`${serviceUrl(host, port)}/api/ready`, { signal: AbortSignal.timeout(timeoutMs) })).ok; } catch { return false; } };
const waitUntil = async (ms: number, step: number, check: () => Promise<boolean> | boolean) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await sleep(step); } return false; };
const lockGone = (fh: string) => () => { const l = readInstanceLock(fh); return !l || !isPidAlive(l.pid); };

export function readServiceManager(platform: NodeJS.Platform): { loaded: boolean; pid: number | null } {
  if (platform === "darwin") {
    const p = run(["launchctl", "print", `${domain()}/${DAEMON_LABEL}`]);
    return { loaded: p.ok, pid: Number(p.stdout.match(/\bpid = (\d+)/)?.[1]) || null };
  }
  if (platform === "linux") {
    const s = run(["systemctl", "--user", "show", SYSTEMD_SERVICE, "--property=LoadState,MainPID"]);
    return { loaded: s.ok && s.stdout.includes("LoadState=loaded"), pid: Number(s.stdout.match(/MainPID=(\d+)/)?.[1]) || null };
  }
  return { loaded: false, pid: null };
}

export async function getDaemonStatus(fleetHome: string): Promise<DaemonStatus> {
  const platform = process.platform, unitPath = resolveDaemonUnitPath(platform), lock = readInstanceLock(fleetHome), parsed = parseUnitHostPort(unitPath);
  const { loaded, pid: servicePid } = readServiceManager(platform);
  const pid = servicePid ?? (lock && isPidAlive(lock.pid) ? lock.pid : null), host = lock?.host ?? parsed.host, port = lock?.port ?? parsed.port;
  return { platform, label: platform === "darwin" ? DAEMON_LABEL : SYSTEMD_SERVICE, installed: existsSync(unitPath), loaded, running: pid !== null && isPidAlive(pid), pid, host, port, url: host && port ? `http://${host}:${port}` : null, healthy: host && port ? await probeHealth(host, port) : false, unitPath, logPath: logPath(fleetHome), fleetHome };
}

export async function installDaemon(opts: { readonly fleetHome: string; readonly host: string; readonly port: number }): Promise<DaemonStatus> {
  const platform = process.platform, unitPath = resolveDaemonUnitPath(platform);
  mkdirSync(dirname(unitPath), { recursive: true }); mkdirSync(dirname(logPath(opts.fleetHome)), { recursive: true });
  const previous = readInstanceLock(opts.fleetHome)?.pid ?? null;
  writeFileSync(unitPath, renderUnit(platform, opts), { mode: 0o600 });
  if (platform === "darwin") {
    const d = domain();
    run(["launchctl", "bootout", `${d}/${DAEMON_LABEL}`]);
    await waitUntil(5000, 150, lockGone(opts.fleetHome));
    if (!run(["launchctl", "bootstrap", d, unitPath]).ok) { await sleep(400); must(["launchctl", "bootstrap", d, unitPath], "launchctl bootstrap"); }
  } else {
    must(["systemctl", "--user", "daemon-reload"], "systemctl daemon-reload");
    must(["systemctl", "--user", "enable", "--now", SYSTEMD_SERVICE], "systemctl enable");
    must(["systemctl", "--user", "restart", SYSTEMD_SERVICE], "systemctl restart");
  }
  let launchedPid = 0;
  const launched = await waitUntil(10_000, 250, async () => {
    const lock = readInstanceLock(opts.fleetHome), manager = readServiceManager(platform).pid;
    if (!lock || !manager || lock.pid !== manager || lock.pid === previous || !isPidAlive(lock.pid) || lock.host !== opts.host || lock.port !== opts.port || !await probeHealth(opts.host, opts.port, 1200)) return false;
    launchedPid = lock.pid; return true;
  });
  if (!launched) throw new Error(`Fleet service did not start at ${opts.host}:${opts.port}. Check ${logPath(opts.fleetHome)}.`);
  return { ...(await getDaemonStatus(opts.fleetHome)), pid: launchedPid };
}

export async function startDaemon(fleetHome: string, restart = false): Promise<DaemonStatus> {
  const unitPath = resolveDaemonUnitPath();
  if (!existsSync(unitPath)) throw new Error(`Fleet daemon is not installed (${unitPath}). Run 'fleet daemon install' first.`);
  const { host, port } = parseUnitHostPort(unitPath);
  if (process.platform === "darwin") {
    const d = domain(), loaded = run(["launchctl", "print", `${d}/${DAEMON_LABEL}`]).ok;
    if (loaded && restart) { must(["launchctl", "bootout", `${d}/${DAEMON_LABEL}`], "launchctl bootout"); await waitUntil(10_000, 150, lockGone(fleetHome)); }
    must(["launchctl", !loaded || restart ? "bootstrap" : "kickstart", ...(!loaded || restart ? [d, unitPath] : [`${d}/${DAEMON_LABEL}`])], "launchctl");
  } else must(["systemctl", "--user", restart ? "restart" : "start", SYSTEMD_SERVICE], "systemctl");
  if (host && port) await waitUntil(10_000, 250, () => probeHealth(host, port, 1200));
  return getDaemonStatus(fleetHome);
}

export async function restartDaemon(fleetHome: string): Promise<DaemonStatus> {
  const lock = readInstanceLock(fleetHome), status = await getDaemonStatus(fleetHome);
  if (!lock || !status.loaded || status.pid !== lock.pid || !status.running) return startDaemon(fleetHome, true);
  process.kill(lock.pid, "SIGTERM");
  await waitUntil(660_000, 250, () => { const next = readInstanceLock(fleetHome); return !!next && next.pid !== lock.pid && probeHealth(next.host, next.port); });
  const next = await getDaemonStatus(fleetHome);
  if (next.pid === lock.pid) throw new Error("Fleet did not restart before the shutdown deadline");
  return next;
}

export async function stopDaemon(fleetHome: string): Promise<DaemonStatus> {
  run(process.platform === "darwin" ? ["launchctl", "bootout", `${domain()}/${DAEMON_LABEL}`] : ["systemctl", "--user", "stop", SYSTEMD_SERVICE]);
  await waitUntil(5000, 150, lockGone(fleetHome));
  return getDaemonStatus(fleetHome);
}

export async function uninstallDaemon(fleetHome: string): Promise<DaemonStatus> {
  await stopDaemon(fleetHome);
  const unitPath = resolveDaemonUnitPath();
  if (process.platform === "linux") run(["systemctl", "--user", "disable", SYSTEMD_SERVICE]);
  if (existsSync(unitPath)) unlinkSync(unitPath);
  if (process.platform === "linux") run(["systemctl", "--user", "daemon-reload"]);
  return getDaemonStatus(fleetHome);
}

export async function showDaemonLogs(fleetHome: string, opts?: { readonly lines?: number; readonly follow?: boolean }): Promise<void> {
  const p = logPath(fleetHome);
  if (!existsSync(p)) { console.log(`No daemon logs yet at ${p}`); return; }
  const lines = Math.max(1, opts?.lines ?? 100);
  if (opts?.follow) process.exit(await Bun.spawn(["tail", "-n", String(lines), "-f", p], { stdout: "inherit", stderr: "inherit", stdin: "inherit" }).exited);
  console.log(readFileSync(p, "utf8").split("\n").slice(-lines).join("\n"));
}
