#!/usr/bin/env bash
# Keeps the CowAgent preview server alive (auto-restarts on crash).
# Start detached: setsid nohup bash start-preview.sh >/dev/null 2>&1 </dev/null &
set -u
cd "$(dirname "$0")"
PORT="${PORT:-3000}"
LOG="${TMPDIR:-/data/user/0/ai.antigem/files/usr/tmp}/cowagent-preview.log"
mkdir -p "$(dirname "$LOG")"
while true; do
  echo "[$(date -Iseconds)] starting CowAgent preview on :${PORT}" >>"$LOG"
  PORT="$PORT" ./node_modules/.bin/tsx server.ts >>"$LOG" 2>&1
  code=$?
  echo "[$(date -Iseconds)] server exited ($code), restarting in 2s" >>"$LOG"
  sleep 2
done
