import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveRemotePathExpr, shellQuote } from "../runner/hosts.ts";
import type { BrowserInput } from "./session.ts";

const helper = readFileSync(new URL("./display.py", import.meta.url), "utf8");
const provision = readFileSync(new URL("./project.py", import.meta.url), "utf8");
export type ProjectBrowser = { hostId: string; project: string; sshTarget: string; fleetHome: string };
export type DisplayFrame = { width: number; height: number; jpeg: string };

const loopback = "127.0.0.1";

export class ChromeHost {
  readonly name: string;
  readonly unit: string;
  private readonly port: number;
  private tunnel?: Bun.Subprocess;

  constructor(readonly project?: ProjectBrowser) {
    this.name = project?.sshTarget ?? (process.env.FLEET_BROWSER_HOST || "p620");
    this.port = project ? 0 : Number(process.env.FLEET_BROWSER_PORT ?? 19223);
    this.unit = project ? `fleet-chrome-${createHash("sha256").update(JSON.stringify(project)).digest("hex").slice(0, 32)}` : `fleet-chrome-${this.port}`;
  }

  get service() { return `${this.name}:${this.unit}`; }

  private async projectEndpoint(restart: boolean, project: ProjectBrowser) {
    const command = `exec python3 -c ${shellQuote(provision)} ${this.unit} ${shellQuote(project.fleetHome)} ${restart}`;
    const proc = Bun.spawn(["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", this.name, `/bin/sh -lc ${shellQuote(command)}`], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 22_000 });
    this.tunnel = proc;
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const match = /^(\d+) (\/devtools\/browser\/[\w-]+)$/u.exec(stdout.trim());
    if (code || !match || this.tunnel !== proc) throw Error(`Could not start Chrome on ${this.name}. ${stderr.trim().slice(-300)}`);
    return { port: Number(match[1]), instance: match[2] };
  }

  async connect(restart: boolean) {
    this.close();
    const endpoint = this.project && await this.projectEndpoint(restart, this.project);
    const port = endpoint?.port ?? this.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid Chrome port");
    const profile = resolveRemotePathExpr(process.env.FLEET_BROWSER_PROFILE || "~/.fleet-v4/browser/profile");
    const unit = this.unit;
    const script = endpoint ? "printf ready; exec cat >/dev/null" : `set -eu
profile=${profile}
unit=${unit}
probe() { curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:${port}/json/version >/dev/null; }
if systemctl --user is-active --quiet "$unit"; then
  if ${restart} || ! probe; then systemctl --user stop "$unit"; fi
fi
if ${restart} && systemctl --user is-active --quiet "$unit"; then echo 'Chrome did not stop' >&2; exit 1; fi
if ! systemctl --user is-active --quiet "$unit"; then
  if probe; then echo 'Chrome port is already occupied' >&2; exit 1; fi
  mkdir -p -m 700 "$profile"
  if [ -d "$profile/Default" ]; then set -- --restore-last-session; else set -- about:blank; fi
  systemd-run --user --quiet --collect --unit="$unit" xvfb-run -a -s '-screen 0 1440x900x24 -nolisten tcp' google-chrome --user-data-dir="$profile" --remote-debugging-address=127.0.0.1 --remote-debugging-port=${port} --no-first-run --no-default-browser-check --disable-session-crashed-bubble --window-size=1440,900 --window-position=0,0 "$@"
fi
curl --noproxy '*' -fs --max-time 2 --retry 8 --retry-delay 1 --retry-connrefused http://127.0.0.1:${port}/json/version >/dev/null
printf ready
exec cat >/dev/null`;
    const reservation = Bun.listen({ hostname: loopback, port: 0, socket: { data() {} } });
    const localPort = reservation.port;
    reservation.stop(true);
    const proc = Bun.spawn(["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "-L", `${loopback}:${localPort}:${loopback}:${port}`, "--", this.name, script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.tunnel = proc;
    const timeout = setTimeout(() => proc.kill(), 22_000);
    try {
      const { value } = await proc.stdout.getReader().read();
      if (value && new TextDecoder().decode(value) === "ready") return { base: `http://${loopback}:${localPort}`, instance: endpoint?.instance };
      proc.kill();
      throw Error(`Could not start Chrome on ${this.name}. ${(await new Response(proc.stderr).text()).trim().slice(0, 200)}`);
    } finally { clearTimeout(timeout); }
  }

  private displayProcess(mode: "mobile" | "desktop" | "restore") {
    const run = `exec uv run --quiet --no-project --with mss==10.2.0 --with pillow==13.0.0 --with python-xlib==0.33 python -u -c ${shellQuote(helper)} ${this.unit} ${mode}`;
    const command = this.project ? `/bin/sh -lc ${shellQuote(run)}` : run;
    return Bun.spawn(["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "--", this.name, command], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  }

  async restoreDisplay() {
    const proc = this.displayProcess("restore");
    const timer = setTimeout(() => proc.kill(), 20_000);
    try {
      proc.stdin.end();
      if (await proc.exited !== 0) throw Error(`Could not confirm Chrome window restoration on ${this.name}. Try again.`);
    } finally { clearTimeout(timer); }
  }

  display(mobile: boolean, frame: (image: DisplayFrame) => void, failed: (reason: string) => void) {
    const proc = this.displayProcess(mobile ? "mobile" : "desktop");
    let closed = false;
    const timer = setTimeout(() => proc.kill(), 20_000);
    const read = async () => {
      let pending = "";
      const reader = proc.stdout.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += Buffer.from(value).toString();
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          clearTimeout(timer);
          if (!closed) frame(JSON.parse(line) as DisplayFrame);
        }
      }
      if (!closed) throw Error("Display disconnected");
    };
    void read().catch(() => {
      proc.kill();
      if (!closed) failed(`Chrome display unavailable on ${this.name}. Retry to reconnect.`);
    }).finally(() => clearTimeout(timer));
    return {
      async send(input: BrowserInput) {
        proc.stdin.write(`${JSON.stringify(input)}\n`);
        await proc.stdin.flush();
      },
      async stop() {
        closed = true;
        const timeout = setTimeout(() => proc.kill("SIGKILL"), 3000);
        try { proc.stdin.end(); await proc.exited; }
        finally { clearTimeout(timeout); }
      },
    };
  }

  close() {
    this.tunnel?.kill();
    this.tunnel = undefined;
  }
}
