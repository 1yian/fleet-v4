import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FLEET_AXI_VERSION = "0.2.0";

export const HUMANIZE_TIMEOUT_SECONDS = 930;

export function axiShimScript(commandName: "fleet" | "fleet-worker" | "fleet-dreamer" | "humanize"): string {
  const tokenBlock = commandName === "fleet"
    ? `TOKEN="\${FLEET_AXI_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$HOME_DIR/secrets/axi.token" ]; then
  TOKEN=$(cat "$HOME_DIR/secrets/axi.token" 2>/dev/null)
fi`
    : `TOKEN="\${FLEET_AXI_TOKEN:-}"`;
  return `#!/bin/sh
set -u
${commandName === "humanize" ? `if [ "\${1:-}" != humanize ]; then
  echo 'Use fleet humanize [draft] or fleet-worker for card commands.' >&2
  exit 2
fi` : ""}
HOME_DIR="\${FLEET_HOME:-$HOME/.fleet-v4}"
API_URL="\${FLEET_API_URL:-}"
if [ -z "$API_URL" ] && [ -f "$HOME_DIR/fleet.pid" ]; then
  PID_HOST=$(sed -n 's/.*"host"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$HOME_DIR/fleet.pid" 2>/dev/null | head -n 1)
  PID_PORT=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$HOME_DIR/fleet.pid" 2>/dev/null | head -n 1)
  if [ -n "$PID_PORT" ]; then
    [ "$PID_HOST" = "0.0.0.0" ] || [ -z "$PID_HOST" ] && PID_HOST="127.0.0.1"
    API_URL="http://$PID_HOST:$PID_PORT"
  fi
fi
[ -z "$API_URL" ] && API_URL="http://127.0.0.1:4100"
${tokenBlock}
TMP_OUT=$(mktemp "\${TMPDIR:-/tmp}/fleet-axi.XXXXXX")
trap 'rm -f "$TMP_OUT"' EXIT
CMD="\${1:-}"
TIMEOUT=120
PIPE_DRAFT=no
if [ "$CMD" = humanize ]; then
  TIMEOUT=${HUMANIZE_TIMEOUT_SECONDS}
  if [ "$#" = 1 ] && [ ! -t 0 ]; then PIPE_DRAFT=yes; fi
fi
N=$#
for a in "$@"; do
  set -- "$@" --data-urlencode "a=$a"
done
while [ "$N" -gt 0 ]; do shift; N=$((N - 1)); done
if [ "$PIPE_DRAFT" = yes ]; then set -- "$@" --data-urlencode a=-- --data-urlencode a@-; fi
HTTP_CODE=$(curl --silent --show-error --max-time "$TIMEOUT" --output "$TMP_OUT" --write-out "%{http_code}" \\
  -X POST "$API_URL/api/axi" \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "X-Fleet-Cwd: $(pwd)" \\
  -H "Content-Type: application/x-www-form-urlencoded" "$@" 2>/dev/null) || HTTP_CODE="000"
if [ "$CMD" = humanize ] && [ "$HTTP_CODE" != 200 ]; then exec >&2; fi
if [ -s "$TMP_OUT" ]; then cat "$TMP_OUT"; fi
case "$HTTP_CODE" in
  200) exit 0 ;;
  400) exit 2 ;;
  000)
    printf 'error: Fleet daemon unreachable at %s\\nhelp: Ensure Fleet is running (\\\`fleet status\\\` or \\\`fleet daemon status\\\`).\\n' "$API_URL"
    exit 1
    ;;
  *) exit 1 ;;
esac
`;
}

export const BROWSER_SHIM = readFileSync(new URL("../browser/cli.py", import.meta.url), "utf8");
export const FLEET_WORKER_SHIM = axiShimScript("fleet-worker");
export const WORKER_HUMANIZE_SHIM = axiShimScript("humanize");
export const roleShimsDir = (shimsDir: string, role: "mate" | "worker" | "dreamer") => join(shimsDir, role);

export function ensureRoleShims(shimsDir: string): string | undefined {
  const shims = [
    ["mate", "fleet", axiShimScript("fleet")],
    ["worker", "fleet-worker", FLEET_WORKER_SHIM],
    ["worker", "fleet", WORKER_HUMANIZE_SHIM],
    ["dreamer", "fleet-dreamer", axiShimScript("fleet-dreamer")],
  ] as const;
  for (const [role, bin, script] of shims) {
    const dir = roleShimsDir(shimsDir, role);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, bin);
    writeFileSync(file, script, "utf8");
    chmodSync(file, 0o755);
  }
  const browser = join(roleShimsDir(shimsDir, "worker"), "browser-use");
  try {
    writeFileSync(browser, BROWSER_SHIM, { mode: 0o755 });
    chmodSync(browser, 0o755);
    if (!Bun.which("python3")) return "Fleet browser unavailable: install Python 3 on the worker machine.";
  } catch {
    return `Fleet browser unavailable: cannot install its browser-use shim at ${browser}. Check permissions.`;
  }
}
