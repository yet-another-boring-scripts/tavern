#!/bin/bash
# Starts Tavern (and the TURN relay when configured) if not running (idempotent; a host timer calls it every 2 minutes after container restarts).
D="$(cd "$(dirname "$0")/.." && pwd)"
cd "$D" || exit 1
[ -f .env ] || exit 0 # not configured yet
mkdir -p run data
set -a; . ./.env; set +a
running() { [ -f "run/$1.pid" ] && grep -qsa "$2" "/proc/$(cat "run/$1.pid")/cmdline"; }
if ! running tavern server.mjs; then
  eval "$(fnm env)" 2>/dev/null
  setsid nohup node server.mjs >> data/tavern.log 2>&1 < /dev/null &
  echo $! > run/tavern.pid
fi
# turn/tavern-turn is built with `cd turn && go build -o tavern-turn .`; it needs TURN_SECRET and TURN_PUBLIC_IP from .env
if [ -n "$TURN_SECRET" ] && [ -x turn/tavern-turn ] && ! running turn tavern-turn; then
  setsid nohup turn/tavern-turn >> data/turn.log 2>&1 < /dev/null &
  echo $! > run/turn.pid
fi
