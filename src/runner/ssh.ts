import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { HostConfig } from "../config/schema.ts";

export const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
export const resolveRemotePathExpr = (raw: string) => (raw === "~" ? '"$HOME"' : raw.startsWith("~/") ? `"$HOME"/${shellQuote(raw.slice(2))}` : shellQuote(raw));

const options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
let directory: string | undefined;

function socketDirectory() {
  const uid = process.getuid!(), prefix = `fleet-ssh-${uid}-`;
  for (const entry of readdirSync("/tmp")) {
    if (!entry.startsWith(prefix)) continue;
    const pid = /^(\d+)-\w{6}$/u.exec(entry.slice(prefix.length))?.[1];
    if (!pid) continue;
    try { process.kill(Number(pid), 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      const path = `/tmp/${entry}`, stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory() && stat.uid === uid) rmSync(path, { recursive: true, force: true });
    }
  }
  const dir = mkdtempSync(`/tmp/${prefix}${process.pid}-`);
  process.once("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

export const sshScope = (host: HostConfig) => JSON.stringify([host.id, host.sshTarget, host.fleetHome, process.env.HOME, process.env.PATH]);

export function sshCommand(host: HostConfig, command: string, plain = false) {
  if (!host.sshTarget) throw Error("SSH requires a remote host");
  let mux: string[] = [];
  if (!plain) {
    try {
      directory ??= socketDirectory();
      const key = createHash("sha256").update(sshScope(host)).digest("hex").slice(0, 32);
      mux = ["-o", "ControlMaster=auto", "-o", "ControlPersist=60s", "-o", `ControlPath=${directory}/${key}`];
    } catch {}
  }
  return ["ssh", ...options, ...mux, "--", host.sshTarget, command];
}
