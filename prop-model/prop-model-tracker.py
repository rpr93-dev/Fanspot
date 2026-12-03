#!/usr/bin/env python
"""Simulated betting tracker CLI (SIMULATION ONLY — never places bets).

    prop-model-tracker.py lock     [--game KEY ...] [--week N] [--event-id ID]
    prop-model-tracker.py settle   [--game KEY ...] [--game-status-json FILE]
    prop-model-tracker.py backfill            # lock every ledger game from pre-kickoff records only
    prop-model-tracker.py summary  [--version v3|v6]
    prop-model-tracker.py audit               # annotate pre-fix picks (integrity), idempotent
    prop-model-tracker.py resolve  --id PICK --status void|won|lost|push --note TEXT   (manual verification)

Game keys are ledger keys ``YYYYMMDD|TEAM|OPP`` (sorted team pair). All
commands print one JSON object; exit 0 on success, 1 on failure, 2 on bad args.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from propmodel import tracker as T  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["lock", "settle", "backfill", "summary", "resolve", "audit"])
    ap.add_argument("--game", action="append", help="ledger game key (repeatable); default = all")
    ap.add_argument("--week", type=int)
    ap.add_argument("--event-id")
    ap.add_argument("--game-status-json", help="JSON {gameKey: 'canceled'|'postponed'}")
    ap.add_argument("--game-status", choices=["canceled", "postponed"], help="status for the single --game")
    ap.add_argument("--version", choices=["v3", "v6"])
    ap.add_argument("--id")
    ap.add_argument("--status", choices=["void", "won", "lost", "push"])
    ap.add_argument("--note")
    ap.add_argument("--ledger", help="ledger.json path (default prop-model/ledger/ledger.json)")
    ap.add_argument("--tracker", help="tracker.json path (default prop-model/tracker/tracker.json)")
    ap.add_argument("--cache-dir", default=str(HERE / "cache"))
    args = ap.parse_args(argv)
    ledger = Path(args.ledger) if args.ledger else None
    tracker = Path(args.tracker) if args.tracker else None
    try:
        if args.command == "lock":
            out = T.run_lock(ledger, tracker, args.game, origin="live", week=args.week, event_id=args.event_id)
        elif args.command == "backfill":
            out = T.run_lock(ledger, tracker, args.game, origin="backfill")
            # Backfill replays pre-kickoff snapshots from the ledger. With no
            # ledger there is nothing to replay; say so rather than returning an
            # empty result that reads like success.
            from propmodel.ledger import ledger_path as _ledger_path

            led = T.read_ledger(ledger)
            out["ledger"] = str(Path(ledger) if ledger else _ledger_path())
            out["games"] = len(led.get("games") or {})
            if not out["games"]:
                out["hint"] = (
                    "nothing to replay: backfill locks picks from pre-kickoff ledger snapshots, "
                    "so copy the production ledger.json into prop-model/ledger/ first"
                )
            elif not out["results"]:
                out["hint"] = "ledger games were found but none produced a new pick"
        elif args.command == "settle":
            status = json.loads(Path(args.game_status_json).read_text()) if args.game_status_json else None
            if args.game_status and args.game and len(args.game) == 1:
                status = {args.game[0]: args.game_status}
            out = T.run_settle(ledger, tracker, args.game, cache_dir=Path(args.cache_dir), game_status=status)
        elif args.command == "audit":
            tpath = Path(tracker) if tracker else T.tracker_path()
            with T.LOCK, T._FileLock(tpath):
                data = T.read_tracker(tpath)
                out = {"ok": True, **T.audit_integrity(data)}
                if out["annotated"]:
                    T.write_tracker(data, tpath)
        elif args.command == "resolve":
            if not (args.id and args.status and args.note):
                print("resolve needs --id, --status and --note", file=sys.stderr)
                return 2
            out = resolve(tracker, args.id, args.status, args.note)
        else:
            data = T.read_tracker(tracker)
            picks = [p for p in data["picks"].values() if not args.version or p["modelVersion"] == args.version]
            settled = [p for p in picks if p["status"] in ("won", "lost", "push") and not p.get("excluded")]
            staked = sum(p["stake"] for p in settled)
            profit = sum(T.pick_profit(p) or 0 for p in settled)
            out = {"ok": True, "picks": len(picks), "settled": len(settled),
                   "won": sum(p["status"] == "won" for p in settled),
                   "lost": sum(p["status"] == "lost" for p in settled),
                   "push": sum(p["status"] == "push" for p in settled),
                   "net": round(profit, 2), "roi": (profit / staked) if staked else None}
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": type(e).__name__, "message": str(e)}))
        return 1
    print(json.dumps(out, default=str))
    return 0


def resolve(tracker, pick_id: str, status: str, note: str) -> dict:
    """Manual verification for awaiting picks (e.g. confirmed DNP => void)."""
    tpath = Path(tracker) if tracker else T.tracker_path()
    with T.LOCK, T._FileLock(tpath):
        data = T.read_tracker(tpath)
        pick = data["picks"].get(pick_id)
        if not pick:
            raise KeyError(f"no pick {pick_id}")
        if pick["status"] not in (T.STATUS_AWAITING, T.STATUS_PENDING):
            raise ValueError(f"pick is already {pick['status']}; resolve only applies to unsettled picks")
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        pick["status"] = status
        pick["settledAt"] = now
        pick["settlement"] = {"source": "manual", "note": note}
        T._log(data, "resolve", id=pick_id, status=status, note=note)
        T.write_tracker(data, tpath)
    return {"ok": True, "id": pick_id, "status": status}


if __name__ == "__main__":
    sys.exit(main())
