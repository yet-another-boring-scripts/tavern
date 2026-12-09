#!/bin/bash
# Starts Tavern if it is not running (idempotent; a host timer calls it every 2 minutes after container restarts).
D="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$D/run/tavern.pid" ] && grep -qsa "server.mjs" "/proc/$(cat "$D/run/tavern.pid")/cmdline"; then exit 0; fi
cd "$D" || exit 1
[ -f .env ] || exit 0 # not configured yet
mkdir -p run data
set -a; . ./.env; set +a
eval "$(fnm env)" 2>/dev/null
setsid nohup node server.mjs >> data/tavern.log 2>&1 < /dev/null &
echo $! > run/tavern.pid
