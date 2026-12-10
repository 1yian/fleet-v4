#!/bin/bash
set -euo pipefail
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
F=${FLEET_HOME:-$HOME/.fleet-v4}
M=$F/repos/fleet-v4
D=$F/deploy
baseline=$F/deploy-baseline
exec >>"$F/logs/deploy.log" 2>&1
echo "$(date -u +%FT%TZ) fetching origin/main"
git -C "$M" fetch origin +refs/heads/main:refs/remotes/origin/main
new=$(git -C "$M" rev-parse origin/main)
git -C "$M" checkout -q -f -B main "$new"
git -C "$M" clean -fd
cd "$D"
old=$(git rev-parse HEAD)
if [ -f "$baseline" ]; then old=$(cat "$baseline"); elif [ "$new" = "$old" ]; then echo "already deployed $old"; exit 0; fi
echo "deploy $old -> $new"
printf '%s\n' "$old" > "$baseline.tmp"
mv "$baseline.tmp" "$baseline"
install=false; web=false
git diff --quiet "$old" "$new" -- bun.lock package.json || install=true
git diff --quiet "$old" "$new" -- web || web=true
rollback() {
  echo "$1 failed; rolling back to $old"
  git checkout -q --detach "$old"
  if $install; then bun install --frozen-lockfile; fi
  if $web; then bun run build:web; fi
  rm "$baseline"
  exit 1
}
git checkout -q --detach "$new" || rollback checkout
if $install; then bun install --frozen-lockfile || rollback install; fi
bun run typecheck || rollback typecheck
if $web; then bun run build:web || rollback 'web build'; fi
for w in "$F"/workspaces/*/*; do
  g=$(git -C "$w" rev-parse --absolute-git-dir 2>/dev/null) || continue
  while [ -d "$g/rebase-merge" ] || [ -d "$g/rebase-apply" ] || [ -f "$g/MERGE_HEAD" ]; do
    echo "deferring restart: rebase/merge in $w"
    sleep 10
  done
done
/usr/bin/python3 - "$F/fleet.pid" "$new" <<'PY'
import json, os, signal, sys, time, urllib.request

def instance():
    with open(sys.argv[1]) as f:
        return json.load(f)

pid = instance()['pid']
print('requesting restart at First Mate quiet point', flush=True)
os.kill(pid, signal.SIGTERM)
while True:
    try:
        current = instance()
        if current['pid'] != pid:
            url = 'http://127.0.0.1:%d/api/hosts' % current['port']
            hosts = json.load(urllib.request.urlopen(url, timeout=10))['hosts']
            break
    except (OSError, ValueError):
        pass
    time.sleep(1)
print('restarted on ' + sys.argv[2], flush=True)
for h in hosts:
    if not h.get('sshTarget') or not h.get('enabled', True):
        continue
    req = urllib.request.Request(url, method='POST', data=json.dumps(dict(h, bootstrap=True)).encode(), headers={'Content-Type': 'application/json'})
    try:
        res = json.load(urllib.request.urlopen(req, timeout=60))
        err = (res.get('probe') or res).get('error') if isinstance(res, dict) else None
        print(f"bootstrapped {h['id']}" + (f" (error: {err})" if err else ''))
    except Exception as e:
        print(f"bootstrap {h['id']} failed: {e}")
PY
rm "$baseline"
