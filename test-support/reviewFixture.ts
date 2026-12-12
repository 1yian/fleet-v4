import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function installReviewFixture(bin: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "no-mistakes"), `#!/bin/sh
set -eu
root="\${REVIEW_HOME:-$HOME}/review-fixture"
mkdir -p "$root"
case "$*" in
  doctor) if [ -f "$root/slow" ]; then sleep 4; fi; if [ -f "$root/missing-agent" ]; then echo '✗ gate validation  no runnable agent'; else echo '✓ gate validation  pi is runnable'; fi; exit 0 ;;
  'daemon status') if [ -f "$root/running" ]; then echo '● daemon running (pid 100)'; else echo '○ daemon not running'; fi; exit 0 ;;
  'daemon start') echo start >> "$root/running"; exit 0 ;;
esac
test -f "$root/running"
common=$(git rev-parse --path-format=absolute --git-common-dir)
id=$(printf %s "$common" | git hash-object --stdin)
gate="$root/$id.git"
case "$*" in
  status) if [ -f "$gate/registered" ]; then echo "  gate:  $gate"; else echo 'repo not initialized'; fi ;;
  'init --skip-user-skill')
    git init -q --bare "$gate"
    touch "$gate/hooks/post-receive"; chmod +x "$gate/hooks/post-receive"
    if git remote get-url no-mistakes >/dev/null 2>&1; then test "$(git remote get-url no-mistakes)" = "$gate" || { echo 'remote no-mistakes already exists' >&2; exit 1; }; else git remote add no-mistakes "$gate"; fi
    echo init >> "$gate/registered" ;;
  'axi status'|'axi run'*)
    test -f "$gate/registered" && test ! -f "$root/axi-unavailable" || exit 1
    if [ "$2" = run ]; then git push -q no-mistakes HEAD; echo "$PWD" >> "$gate/runs"; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
}

export function installServiceManagerShims(bin: string) {
  mkdirSync(bin, { recursive: true });
  const shim = resolve(import.meta.dirname, "serviceManagerShim.ts");
  for (const tool of ["systemctl", "launchctl"]) writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shim)} ${tool} "$@"\n`, { mode: 0o755 });
}
