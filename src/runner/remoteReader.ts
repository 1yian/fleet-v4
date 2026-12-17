import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { HostConfig } from "../config/schema.ts";
import { resolveRemotePathExpr, shellQuote, sshCommand, sshScope } from "./ssh.ts";

export function probeScript(host: HostConfig) {
  return [
    'echo "OS=$(uname -s)"; echo "ARCH=$(uname -m)"; echo "HOST=$(hostname)"',
    'echo "CPUS=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1)"',
    'echo "MEM=$(awk \'/MemTotal/{printf "%.1f", $2/1048576}\' /proc/meminfo 2>/dev/null || sysctl -n hw.memsize 2>/dev/null | awk \'{printf "%.1f", $1/1073741824}\' || echo 0)"',
    'echo "FREE=$(awk \'/MemAvailable/{printf "%.1f", $2/1048576}\' /proc/meminfo 2>/dev/null || echo 0)"',
    'echo "LOAD=$(uptime | awk -F\'load averages?: \' \'{print $2}\' | awk -F\',| \' \'{print $1}\' || echo 0)"',
    `FH=${resolveRemotePathExpr(host.fleetHome)}; echo "FH=$FH"; [ -x "$FH/shims/worker/fleet-worker" ] && echo "SHIMS=1" || echo "SHIMS=0"`,
    'for b in git bun node gh; do p=$(command -v "$b" 2>/dev/null || true); echo "BIN_$b=$p"; done',
  ].join("; ");
}

export type RemoteOp = "probe" | "stat" | "read" | "nofollow" | "exists" | "realpath";
type Reply = { ok: boolean; stdout: string; stderr: string };
const helpers = new Map<string, ReturnType<typeof connect>>();

const program = String.raw`
import base64, json, os, signal, stat, subprocess, sys

def query(op, path):
    if op == 'probe':
        return subprocess.check_output(['/bin/sh', '-c', sys.argv[1]], stdin=subprocess.DEVNULL, timeout=14).decode()
    if op == 'exists':
        return '1' if os.path.exists(path) else '0'
    if op == 'realpath':
        try:
            result = subprocess.run(['realpath', path], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            return os.fsdecode(result.stdout) if result.returncode == 0 else '__NF__'
        except OSError:
            return '__NF__'
    if op not in ('read', 'nofollow', 'stat'):
        raise ValueError('Unknown operation')
    info = os.lstat(path)
    kind = 'symlink' if stat.S_ISLNK(info.st_mode) else 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else 'other'
    size, data = info.st_size, ''
    if op == 'stat' and kind == 'symlink':
        try:
            target = os.stat(path)
            size = target.st_size if stat.S_ISREG(target.st_mode) else 0
        except OSError:
            size = 0
    if op != 'stat':
        if op == 'nofollow' and kind == 'symlink': return 'INVALID'
        if os.path.isdir(path): return 'directory|0|0'
        if not os.path.isfile(path): return 'INVALID'
        flags = os.O_NONBLOCK | (os.O_NOFOLLOW if op == 'nofollow' else 0)
        with os.fdopen(os.open(path, flags), 'rb') as f:
            opened = os.fstat(f.fileno())
            if not stat.S_ISREG(opened.st_mode): return 'INVALID'
            if kind != 'symlink': info = opened
            content = f.read()
        size, data = len(content), base64.b64encode(content).decode('ascii')
    return '%s|%d|%d\n%s' % (kind, size, info.st_mtime, data)

for line in sys.stdin:
    signal.alarm(45)
    seq, op, path = json.loads(line)
    try:
        reply = [seq, query(op, path), '']
    except (FileNotFoundError, NotADirectoryError):
        reply = [seq, 'NF', '']
    except Exception as e:
        reply = [seq, '', str(e)]
    print(json.dumps(reply), flush=True)
`;

function connect(host: HostConfig, key: string) {
  const cmd = `exec python3 -I -u -c ${shellQuote(program)} ${shellQuote(probeScript(host))}`;
  const args = sshCommand(host, `/bin/sh -lc ${shellQuote(cmd)}`);
  const child = spawn("ssh", args.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
  let pending: ((reply?: Reply) => void) | undefined;
  let sequence = 0, idle: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (helpers.get(key) !== request) return;
    helpers.delete(key);
    child.stdout.destroy();
    child.stdin.destroy();
    child.kill("SIGKILL");
    pending?.();
    clearTimeout(idle);
  };
  child.on("error", stop).once("exit", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  const lines = createInterface({ input: child.stdout });
  lines.on("error", stop).once("close", stop).on("line", line => {
    try {
      const [id, stdout, stderr] = JSON.parse(line);
      if (id !== sequence || !pending || typeof stdout !== "string" || typeof stderr !== "string") return stop();
      pending({ ok: !stderr, stdout, stderr });
    } catch { stop(); }
  });
  child.unref();
  (child.stdout as NodeJS.ReadableStream & { unref?: () => void }).unref?.();

  function request(op: RemoteOp, path: string, timeout: number, signal?: AbortSignal) {
    if (pending || signal?.aborted) return;
    return new Promise<Reply | undefined>(resolve => {
      clearTimeout(idle);
      const id = ++sequence;
      const timer = setTimeout(stop, timeout);
      pending = reply => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        pending = undefined;
        if (helpers.get(key) === request) idle = setTimeout(stop, 30_000).unref();
        resolve(reply);
      };
      signal?.addEventListener("abort", stop, { once: true });
      try { child.stdin.write(JSON.stringify([id, op, path]) + "\n"); } catch { stop(); }
    });
  }
  return request;
}

export function readRemote(host: HostConfig, op: RemoteOp, path: string, timeout: number, signal?: AbortSignal) {
  const key = sshScope(host);
  let request = helpers.get(key);
  if (!request) {
    request = connect(host, key);
    helpers.set(key, request);
  }
  return request(op, path, timeout, signal);
}
