import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DAEMON_LABEL = "dev.fleet.v4";
export const SYSTEMD_SERVICE = "fleet-v4.service";

export interface InstanceLockInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly startedAt: number;
}

export interface DaemonSpec {
  readonly label: string;
  readonly bunPath: string;
  readonly repoDir: string;
  readonly cliPath: string;
  readonly fleetHome: string;
  readonly host: string;
  readonly port: number;
  readonly logPath: string;
  readonly pathEnv: string;
  readonly homeDir: string;
}

export interface DaemonStatus {
  readonly platform: NodeJS.Platform;
  readonly label: string;
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  readonly host: string | null;
  readonly port: number | null;
  readonly url: string | null;
  readonly healthy: boolean;
  readonly unitPath: string;
  readonly logPath: string;
  readonly fleetHome: string;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function lockFilePath(fleetHome: string): string {
  return join(fleetHome, "fleet.pid");
}

export function readInstanceLock(fleetHome: string): InstanceLockInfo | null {
  const path = lockFilePath(fleetHome);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<InstanceLockInfo>;
    if (typeof raw.pid !== "number") return null;
    return {
      pid: raw.pid,
      host: typeof raw.host === "string" ? raw.host : "127.0.0.1",
      port: typeof raw.port === "number" ? raw.port : 4100,
      startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    };
  } catch {
    return null;
  }
}

export function acquireInstanceLock(
  fleetHome: string,
  info: { readonly host: string; readonly port: number },
): () => void {
  mkdirSync(fleetHome, { recursive: true });
  const path = lockFilePath(fleetHome);
  const payload: InstanceLockInfo = {
    pid: process.pid,
    host: info.host,
    port: info.port,
    startedAt: Date.now(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify(payload)}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        const current = readInstanceLock(fleetHome);
        if (current && current.pid === process.pid) {
          try {
            unlinkSync(path);
          } catch {}
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = readInstanceLock(fleetHome);
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(
          `Fleet is already running for ${fleetHome} (pid ${existing.pid}, http://${existing.host}:${existing.port}). Stop it first or run 'fleet daemon restart'.`,
        );
      }
      if (!existing) {
        try {
          const ageMs = Date.now() - statSync(path).mtimeMs;
          if (ageMs < 2000) {
            throw new Error(`Fleet startup lock is busy at ${path}. Retry in a moment.`);
          }
        } catch {}
      }
      try {
        unlinkSync(path);
      } catch {}
    }
  }

  throw new Error(`Unable to acquire Fleet instance lock at ${path}`);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderLaunchdPlist(spec: DaemonSpec): string {
  const args = [
    spec.bunPath,
    "run",
    spec.cliPath,
    "up",
    "--host",
    spec.host,
    "--port",
    String(spec.port),
  ];
  const argsXml = args.map((a) => `\t\t<string>${escapeXml(a)}</string>`).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t<string>${escapeXml(spec.label)}</string>`,
    "\t<key>WorkingDirectory</key>",
    `\t<string>${escapeXml(spec.repoDir)}</string>`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    argsXml,
    "\t</array>",
    "\t<key>EnvironmentVariables</key>",
    "\t<dict>",
    "\t\t<key>FLEET_HOME</key>",
    `\t\t<string>${escapeXml(spec.fleetHome)}</string>`,
    "\t\t<key>HOME</key>",
    `\t\t<string>${escapeXml(spec.homeDir)}</string>`,
    "\t\t<key>PATH</key>",
    `\t\t<string>${escapeXml(spec.pathEnv)}</string>`,
    "\t</dict>",
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    "\t<key>KeepAlive</key>",
    "\t<true/>",
    "\t<key>ThrottleInterval</key>",
    "\t<integer>5</integer>",
    "\t<key>StandardOutPath</key>",
    `\t<string>${escapeXml(spec.logPath)}</string>`,
    "\t<key>StandardErrorPath</key>",
    `\t<string>${escapeXml(spec.logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function systemdQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function renderSystemdUnit(spec: DaemonSpec): string {
  const execStart = [
    spec.bunPath,
    "run",
    spec.cliPath,
    "up",
    "--host",
    spec.host,
    "--port",
    String(spec.port),
  ]
    .map(systemdQuote)
    .join(" ");
  return [
    "[Unit]",
    "Description=Fleet v4 Local Agent Harness & Web App",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${spec.repoDir}`,
    `Environment=${systemdQuote(`FLEET_HOME=${spec.fleetHome}`)}`,
    `Environment=${systemdQuote(`HOME=${spec.homeDir}`)}`,
    `Environment=${systemdQuote(`PATH=${spec.pathEnv}`)}`,
    `ExecStart=${execStart}`,
    "Restart=always",
    "RestartSec=5",
    `StandardOutput=append:${spec.logPath}`,
    `StandardError=append:${spec.logPath}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function resolveDaemonUnitPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    return join(homedir(), "Library", "LaunchAgents", `${DAEMON_LABEL}.plist`);
  }
  if (platform === "linux") {
    return join(homedir(), ".config", "systemd", "user", SYSTEMD_SERVICE);
  }
  throw new Error(`Daemon installation is supported on macOS and Linux (current platform: ${platform})`);
}

export function resolveDaemonLogPath(fleetHome: string): string {
  return join(fleetHome, "logs", "fleet.log");
}

export function buildDaemonSpec(opts: {
  readonly fleetHome: string;
  readonly host: string;
  readonly port: number;
}): DaemonSpec {
  const repoDir = resolve(import.meta.dir, "..");
  const cliPath = join(repoDir, "src", "cli.ts");
  const fallbackPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const pathParts = [
    dirname(process.execPath),
    ...(process.env.PATH ?? fallbackPath).split(":"),
  ].filter(Boolean);
  const pathEnv = [...new Set(pathParts)].join(":");
  return {
    label: DAEMON_LABEL,
    bunPath: process.execPath,
    repoDir,
    cliPath,
    fleetHome: opts.fleetHome,
    host: opts.host,
    port: opts.port,
    logPath: resolveDaemonLogPath(opts.fleetHome),
    pathEnv,
    homeDir: homedir(),
  };
}

function runCmd(cmd: string[]): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const res = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: res.exitCode,
    stdout: res.stdout.toString().trim(),
    stderr: res.stderr.toString().trim(),
  };
}

function launchdDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return `gui/${uid}`;
}

function parseUnitHostPort(unitPath: string): { host: string | null; port: number | null } {
  if (!existsSync(unitPath)) return { host: null, port: null };
  const text = readFileSync(unitPath, "utf8");
  const plistHost = text.match(/<string>--host<\/string>\s*<string>([^<]+)<\/string>/);
  const plistPort = text.match(/<string>--port<\/string>\s*<string>(\d+)<\/string>/);
  if (plistHost || plistPort) {
    return {
      host: plistHost?.[1] ?? null,
      port: plistPort ? Number(plistPort[1]) : null,
    };
  }
  const sysHost = text.match(/--host"?\s+"?([^\s"]+)/);
  const sysPort = text.match(/--port"?\s+"?(\d+)/);
  return {
    host: sysHost?.[1] ?? null,
    port: sysPort ? Number(sysPort[1]) : null,
  };
}

async function probeHealth(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  try {
    const res = await fetch(`http://${probeHost}:${port}/api/bootstrap`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForHealth(host: string, port: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(host, port, 1200)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

export async function getDaemonStatus(fleetHome: string): Promise<DaemonStatus> {
  const platform = process.platform;
  const unitPath = resolveDaemonUnitPath(platform);
  const logPath = resolveDaemonLogPath(fleetHome);
  const installed = existsSync(unitPath);
  const lock = readInstanceLock(fleetHome);
  const lockAlive = lock ? isPidAlive(lock.pid) : false;
  const parsed = parseUnitHostPort(unitPath);

  let loaded = false;
  let servicePid: number | null = null;

  if (platform === "darwin") {
    const print = runCmd(["launchctl", "print", `${launchdDomain()}/${DAEMON_LABEL}`]);
    loaded = print.exitCode === 0;
    const pidMatch = print.stdout.match(/\bpid = (\d+)/);
    if (pidMatch) servicePid = Number(pidMatch[1]);
  } else if (platform === "linux") {
    const show = runCmd([
      "systemctl",
      "--user",
      "show",
      SYSTEMD_SERVICE,
      "--property=LoadState,ActiveState,MainPID",
    ]);
    loaded = show.exitCode === 0 && show.stdout.includes("LoadState=loaded");
    const pidMatch = show.stdout.match(/MainPID=(\d+)/);
    if (pidMatch && Number(pidMatch[1]) > 0) servicePid = Number(pidMatch[1]);
  }

  const pid = servicePid ?? (lockAlive && lock ? lock.pid : null);
  const running = pid !== null && isPidAlive(pid);
  const host = lock?.host ?? parsed.host;
  const port = lock?.port ?? parsed.port;
  const url = host && port ? `http://${host}:${port}` : null;
  const healthy = host && port ? await probeHealth(host, port) : false;

  return {
    platform,
    label: platform === "darwin" ? DAEMON_LABEL : SYSTEMD_SERVICE,
    installed,
    loaded,
    running,
    pid,
    host,
    port,
    url,
    healthy,
    unitPath,
    logPath,
    fleetHome,
  };
}

export async function installDaemon(opts: {
  readonly fleetHome: string;
  readonly host: string;
  readonly port: number;
}): Promise<DaemonStatus> {
  const platform = process.platform;
  const unitPath = resolveDaemonUnitPath(platform);
  const spec = buildDaemonSpec(opts);
  mkdirSync(dirname(unitPath), { recursive: true });
  mkdirSync(dirname(spec.logPath), { recursive: true });

  const content = platform === "darwin" ? renderLaunchdPlist(spec) : renderSystemdUnit(spec);
  writeFileSync(unitPath, content, { mode: 0o600 });

  if (platform === "darwin") {
    const domain = launchdDomain();
    runCmd(["launchctl", "bootout", `${domain}/${DAEMON_LABEL}`]);
    const stopDeadline = Date.now() + 5000;
    while (Date.now() < stopDeadline) {
      const existing = readInstanceLock(opts.fleetHome);
      if (!existing || !isPidAlive(existing.pid)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    let boot = runCmd(["launchctl", "bootstrap", domain, unitPath]);
    if (boot.exitCode !== 0) {
      await new Promise((r) => setTimeout(r, 400));
      boot = runCmd(["launchctl", "bootstrap", domain, unitPath]);
    }
    if (boot.exitCode !== 0) {
      throw new Error(`launchctl bootstrap failed: ${boot.stderr || boot.stdout}`);
    }
    const kick = runCmd(["launchctl", "kickstart", "-k", `${domain}/${DAEMON_LABEL}`]);
    if (kick.exitCode !== 0) {
      throw new Error(`launchctl kickstart failed: ${kick.stderr || kick.stdout}`);
    }
  } else if (platform === "linux") {
    const reload = runCmd(["systemctl", "--user", "daemon-reload"]);
    if (reload.exitCode !== 0) {
      throw new Error(`systemctl daemon-reload failed: ${reload.stderr || reload.stdout}`);
    }
    const enable = runCmd(["systemctl", "--user", "enable", "--now", SYSTEMD_SERVICE]);
    if (enable.exitCode !== 0) {
      throw new Error(`systemctl enable failed: ${enable.stderr || enable.stdout}`);
    }
    runCmd(["systemctl", "--user", "restart", SYSTEMD_SERVICE]);
  }

  await waitForHealth(opts.host, opts.port);
  return getDaemonStatus(opts.fleetHome);
}

export async function startDaemon(fleetHome: string): Promise<DaemonStatus> {
  const platform = process.platform;
  const unitPath = resolveDaemonUnitPath(platform);
  if (!existsSync(unitPath)) {
    throw new Error(`Fleet daemon is not installed (${unitPath}). Run 'fleet daemon install' first.`);
  }
  const parsed = parseUnitHostPort(unitPath);
  if (platform === "darwin") {
    const domain = launchdDomain();
    const check = runCmd(["launchctl", "print", `${domain}/${DAEMON_LABEL}`]);
    if (check.exitCode !== 0) {
      const boot = runCmd(["launchctl", "bootstrap", domain, unitPath]);
      if (boot.exitCode !== 0) {
        throw new Error(`launchctl bootstrap failed: ${boot.stderr || boot.stdout}`);
      }
    }
    const kick = runCmd(["launchctl", "kickstart", `${domain}/${DAEMON_LABEL}`]);
    if (kick.exitCode !== 0) {
      throw new Error(`launchctl kickstart failed: ${kick.stderr || kick.stdout}`);
    }
  } else if (platform === "linux") {
    const res = runCmd(["systemctl", "--user", "start", SYSTEMD_SERVICE]);
    if (res.exitCode !== 0) throw new Error(`systemctl start failed: ${res.stderr || res.stdout}`);
  }
  if (parsed.host && parsed.port) {
    await waitForHealth(parsed.host, parsed.port);
  }
  return getDaemonStatus(fleetHome);
}

export async function stopDaemon(fleetHome: string): Promise<DaemonStatus> {
  const platform = process.platform;
  if (platform === "darwin") {
    runCmd(["launchctl", "bootout", `${launchdDomain()}/${DAEMON_LABEL}`]);
  } else if (platform === "linux") {
    runCmd(["systemctl", "--user", "stop", SYSTEMD_SERVICE]);
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const lock = readInstanceLock(fleetHome);
    if (!lock || !isPidAlive(lock.pid)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  return getDaemonStatus(fleetHome);
}

export async function restartDaemon(fleetHome: string): Promise<DaemonStatus> {
  const platform = process.platform;
  const unitPath = resolveDaemonUnitPath(platform);
  if (!existsSync(unitPath)) {
    throw new Error(`Fleet daemon is not installed (${unitPath}). Run 'fleet daemon install' first.`);
  }
  const parsed = parseUnitHostPort(unitPath);
  if (platform === "darwin") {
    const domain = launchdDomain();
    const check = runCmd(["launchctl", "print", `${domain}/${DAEMON_LABEL}`]);
    if (check.exitCode !== 0) {
      const boot = runCmd(["launchctl", "bootstrap", domain, unitPath]);
      if (boot.exitCode !== 0) {
        throw new Error(`launchctl bootstrap failed: ${boot.stderr || boot.stdout}`);
      }
    }
    const kick = runCmd(["launchctl", "kickstart", "-k", `${domain}/${DAEMON_LABEL}`]);
    if (kick.exitCode !== 0) {
      throw new Error(`launchctl kickstart failed: ${kick.stderr || kick.stdout}`);
    }
  } else if (platform === "linux") {
    const res = runCmd(["systemctl", "--user", "restart", SYSTEMD_SERVICE]);
    if (res.exitCode !== 0) throw new Error(`systemctl restart failed: ${res.stderr || res.stdout}`);
  }
  if (parsed.host && parsed.port) {
    await waitForHealth(parsed.host, parsed.port);
  }
  return getDaemonStatus(fleetHome);
}

export async function uninstallDaemon(fleetHome: string): Promise<DaemonStatus> {
  const platform = process.platform;
  await stopDaemon(fleetHome);
  const unitPath = resolveDaemonUnitPath(platform);
  if (platform === "linux") {
    runCmd(["systemctl", "--user", "disable", SYSTEMD_SERVICE]);
  }
  if (existsSync(unitPath)) {
    unlinkSync(unitPath);
  }
  if (platform === "linux") {
    runCmd(["systemctl", "--user", "daemon-reload"]);
  }
  return getDaemonStatus(fleetHome);
}

export async function showDaemonLogs(
  fleetHome: string,
  opts?: { readonly lines?: number; readonly follow?: boolean },
): Promise<void> {
  const logPath = resolveDaemonLogPath(fleetHome);
  if (!existsSync(logPath)) {
    console.log(`No daemon logs yet at ${logPath}`);
    return;
  }
  const lines = Math.max(1, opts?.lines ?? 100);
  if (opts?.follow) {
    const proc = Bun.spawn(["tail", "-n", String(lines), "-f", logPath], {
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
    });
    const code = await proc.exited;
    process.exit(code);
  }
  const content = readFileSync(logPath, "utf8").split("\n");
  console.log(content.slice(-lines).join("\n"));
}
