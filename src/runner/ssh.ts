import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { HostConfig } from "../config/schema.ts";

export const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
export const resolveRemotePathExpr = (raw: string) => (raw === "~" ? '"$HOME"' : raw.startsWith("~/") ? `"$HOME"/${shellQuote(raw.slice(2))}` : shellQuote(raw));

const options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
let directory: string | undefined;

function socketDirectory() {
  const dir = mkdtempSync(`/tmp/fleet-ssh-${process.getuid!()}-${process.pid}-`);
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
