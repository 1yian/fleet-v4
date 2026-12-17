import { readFileSync } from "node:fs";
import { shellQuote } from "../runner/hosts.ts";

const script = readFileSync(new URL("./worker.py", import.meta.url), "utf8");

export function startWorkerBrowser(sshTarget: string | undefined, shared?: { port: number; env: { BU_CDP_URL: string } }) {
  const port = String(shared?.port ?? 0);
  const forward = shared ? ["-R", `127.0.0.1:${port}:127.0.0.1:${port}`] : [];
  const proc = Bun.spawn(sshTarget ? [
    "ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", ...forward,
    "--", sshTarget, `/bin/sh -lc ${shellQuote(`exec python3 -c ${shellQuote(script)} ${port}`)}`,
  ] : ["python3", "-c", script, port], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const ready = async () => {
    const timer = setTimeout(() => proc.kill(), 25_000);
    try {
      const reader = proc.stdout.getReader();
      let line = "";
      while (!line.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw Error((await new Response(proc.stderr).text()).trim().slice(0, 300) || "Could not start worker browser");
        line += new TextDecoder().decode(value);
      }
      const env = JSON.parse(line) as Record<string, string>;
      if (shared) env.BU_CDP_URL = shared.env.BU_CDP_URL;
      return env;
    } finally { clearTimeout(timer); }
  };
  return {
    env: ready(), exited: proc.exited,
    async stop() {
      proc.stdin.end();
      const timer = setTimeout(() => proc.kill("SIGKILL"), 8_000);
      try { await proc.exited; } finally { clearTimeout(timer); }
    },
  };
}
