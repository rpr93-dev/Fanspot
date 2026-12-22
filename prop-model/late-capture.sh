#!/bin/bash
# NBA post-lineup capture: for games tipping within ~55 min, bank one fresh
# DraftKings snapshot and run the simulated tracker's "nba-starter" shadow lock
# (a no-op until ESPN has posted both starting fives). Idle when no game is near.
# The hourly line-refresh.sh already does this for games it happens to catch
# inside the window; this finer cron catches the rest.
# Cron: */10 * * * * /home/kc-llm/Fanspot/prop-model/late-capture.sh
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$ROOT/prop-model/late-capture.log"

{
  cd "$ROOT/prop-model" || exit 1
  "./.venv/bin/python" "$ROOT/prop-model/line_refresh.py" --late-only --base http://127.0.0.1:3010/fanspot 2>&1
  rc=$?
  [ "$rc" -eq 0 ] || echo "===== $(date -u +%FT%TZ) late capture end (exit $rc) ====="
} >> "$LOG" 2>&1
exit "$rc"
