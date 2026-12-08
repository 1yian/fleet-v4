export const FLEET_AXI_VERSION = "0.1.0";

export function buildAxiShimScript(binName: "fleet" | "fleet-worker" | "fleet-dreamer"): string {
  return `#!/bin/sh
if [ "$#" -eq 1 ] && { [ "$1" = "-v" ] || [ "$1" = "-V" ] || [ "$1" = "--version" ]; }; then
  printf '%s\\n' "${FLEET_AXI_VERSION}"
  exit 0
fi
BIN_NAME="${binName}"
API_URL="\${FLEET_API_URL:-}"
TOKEN="\${FLEET_AXI_TOKEN:-}"
FLEET_HOME="\${FLEET_HOME:-$HOME/.fleet-v4}"
if [ -z "$API_URL" ] && [ -r "$FLEET_HOME/daemon.json" ]; then
  H=$(sed -n 's/.*"host"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$FLEET_HOME/daemon.json" | head -n 1)
  P=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\\([0-9]*\\).*/\\1/p' "$FLEET_HOME/daemon.json" | head -n 1)
  if [ "$H" = "0.0.0.0" ] || [ -z "$H" ]; then H="127.0.0.1"; fi
  if [ -n "$P" ]; then API_URL="http://$H:$P"; fi
fi
API_URL="\${API_URL:-http://127.0.0.1:4100}"
if [ -z "$TOKEN" ] && [ -r "$FLEET_HOME/secrets/axi.token" ]; then
  TOKEN=$(cat "$FLEET_HOME/secrets/axi.token" 2>/dev/null || true)
fi
TMP="\${TMPDIR:-/tmp}/fleet-axi-$$-$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \\n' || echo 0).out"
trap 'rm -f "$TMP"' EXIT HUP INT TERM
N="$#"
I=0
while [ "$I" -lt "$N" ]; do
  ARG="$1"
  shift
  set -- "$@" --data-urlencode "a=$ARG"
  I=$((I + 1))
done
CODE=$(curl -sS -m 120 -o "$TMP" -w '%{http_code}' -X POST \\
  -H "Authorization: Bearer $TOKEN" \\
  --data-urlencode "bin=$BIN_NAME" \\
  "$@" \\
  "$API_URL/api/axi" 2>/dev/null || printf '000')
if [ "$CODE" = "000" ]; then
  printf 'error: Fleet daemon unreachable at %s\\nhelp: Verify Fleet is running (fleet daemon status)\\n' "$API_URL"
  exit 1
fi
cat "$TMP"
case "$CODE" in
  200) exit 0 ;;
  400) exit 2 ;;
  *) exit 1 ;;
esac
`;
}

export const FLEET_MATE_SHIM = buildAxiShimScript("fleet");
export const FLEET_WORKER_SHIM = buildAxiShimScript("fleet-worker");
export const FLEET_DREAMER_SHIM = buildAxiShimScript("fleet-dreamer");
