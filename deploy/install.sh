#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
F=$HOME/.fleet-v4
agent=$HOME/Library/LaunchAgents/dev.fleet.v4.deploy.plist
domain=gui/$(id -u)
mkdir -p "$F/bin" "$F/logs" "$F/deploy-queue" "$(dirname "$agent")"
launchctl bootout "$domain/dev.fleet.v4.deploy" 2>/dev/null || true
install -m 644 watch.ts "$F/bin/watch.ts"
install -m 755 fleet-deploy.sh "$F/bin/fleet-deploy.sh"
sed "s|/Users/yian/|$HOME/|g" dev.fleet.v4.deploy.plist > "$agent"
launchctl bootstrap "$domain" "$agent"
touch "$F/deploy-queue/update"
