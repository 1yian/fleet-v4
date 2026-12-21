import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import type { HostConfig } from "../config/schema.ts";

export const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
export const resolveRemotePathExpr = (raw: string) => (raw === "~" ? '"$HOME"' : raw.startsWith("~/") ? `"$HOME"/${shellQuote(raw.slice(2))}` : shellQuote(raw));

const options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];
export const forwardUnixSocket = (host: HostConfig, remote: string, local: string, signal: AbortSignal) => {
  if (!host.sshTarget) throw Error("SSH requires a remote host");
  return Bun.spawn(["ssh", ...options, "-S", "none", "-o", "ExitOnForwardFailure=yes", "-NT", "-R", `${remote}:${local}`, "--", host.sshTarget], {
    signal, stdin: "ignore", stdout: "ignore", stderr: "ignore",
  }).exited;
};
let directory: string | undefined;

function socketDirectory() {
  const uid = process.getuid!(), prefix = `fleet-ssh-${uid}-`;
  for (const entry of readdirSync("/tmp")) {
    if (!entry.startsWith(prefix)) continue;
    const pid = /^([1-9]\d*)-[A-Za-z0-9]{6}$/u.exec(entry.slice(prefix.length))?.[1];
    if (!pid) continue;
    try { process.kill(Number(pid), 0); continue; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    const path = `/tmp/${entry}`;
    try {
      const dir = lstatSync(path);
      if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) continue;
      for (const name of readdirSync(path)) {
        if (!/^[0-9a-f]{32}(?:\.[A-Za-z0-9]{16})?$/u.test(name)) continue;
        const socket = `${path}/${name}`, stat = lstatSync(socket, { throwIfNoEntry: false });
        if (stat?.isSocket() && stat.uid === uid) unlinkSync(socket);
      }
      rmdirSync(path);
    } catch {}
  }
  const dir = mkdtempSync(`/tmp/${prefix}${process.pid}-`);
  process.once("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

export const sshScope = (host: HostConfig) => JSON.stringify([host.id, host.sshTarget, host.fleetHome, process.env.HOME, process.env.PATH]);

export function sshCommand(host: HostConfig, command: string, plain = false) {
  if (!host.sshTarget) throw Error("SSH requires a remote host");
  let mux = ["-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no"];
  if (!plain) {
    try {
      directory ??= socketDirectory();
      const key = createHash("sha256").update(sshScope(host)).digest("hex").slice(0, 32);
      mux = ["-o", "ControlMaster=auto", "-o", "ControlPersist=60s", "-o", `ControlPath=${directory}/${key}`];
    } catch {}
  }
  return ["ssh", ...options, ...mux, "--", host.sshTarget, command];
}
