#!/bin/bash
# Daily prop-pipeline warm: refresh the shared nflverse disk cache, then pull
# live lines for imminent games. Read-only (never writes ledger snapshots).
# Cron: 0 6 * * * /home/kc-llm/Fanspot/prop-model/daily-warm.sh
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$ROOT/prop-model/daily-warm.log"

{
  echo "===== $(date -u +%FT%TZ) daily warm start ====="
  cd "$ROOT/prop-model" || exit 1
  # V6 live projections need their nflreadpy source cache. On a cold cache the
  # first request would otherwise spend its 170 s API timeout downloading (and
  # refused rows render as "n/a"). Per-season files are persistent, so this is
  # a cheap no-op once warmed.
  "./.venv/bin/python" -m propmodel.cli --warm-v6-sources 2>&1 | tail -3
  # One CLI pull refreshes the whole shared weekly file (24h TTL) for the route.
  "./.venv/bin/python" -m propmodel.cli \
    --player "C.J. Stroud" --stat passing_yards --team HOU --opponent LV \
    2>&1 | tail -3
  # Live props + DK lines for games kicking off in the next 96h.
  # Public deployment: the app is published under /fanspot (port 3010, pm2).
  "./.venv/bin/python" "$ROOT/prop-model/daily_warm.py" --hours 96 --base http://127.0.0.1:3010/fanspot 2>&1
  rc=$?  # before $(date) below replaces it
  echo "===== $(date -u +%FT%TZ) daily warm end (exit $rc) ====="
} >> "$LOG" 2>&1
exit "$rc"
