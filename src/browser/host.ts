import { resolveRemotePathExpr } from "../runner/hosts.ts";

const loopback = "127.0.0.1";

export class ChromeHost {
  readonly name = process.env.FLEET_BROWSER_HOST || "p620";
  private readonly port = Number(process.env.FLEET_BROWSER_PORT ?? 19223);
  private tunnel?: Bun.Subprocess;

  async connect(restart: boolean) {
    this.close();
    const port = this.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("Invalid Chrome port");
    const profile = resolveRemotePathExpr(process.env.FLEET_BROWSER_PROFILE || "~/.fleet-v4/browser/profile");
    const unit = `fleet-chrome-${port}`;
    const script = `set -eu
profile=${profile}
unit=${unit}
probe() { curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:${port}/json/version >/dev/null; }
if systemctl --user is-active --quiet "$unit"; then
  if ${restart} || ! probe; then systemctl --user stop "$unit"; fi
fi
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
      if (value && new TextDecoder().decode(value) === "ready") return `http://${loopback}:${localPort}`;
      proc.kill();
      throw Error(`Could not start Chrome on ${this.name}. ${(await new Response(proc.stderr).text()).trim().slice(0, 200)}`);
    } finally { clearTimeout(timeout); }
  }

  close() {
    this.tunnel?.kill();
    this.tunnel = undefined;
  }
}
