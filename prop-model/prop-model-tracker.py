#!/usr/bin/env python
"""Simulated betting tracker CLI (SIMULATION ONLY — never places bets).

    prop-model-tracker.py lock     [--game KEY ...] [--week N] [--event-id ID]
    prop-model-tracker.py settle   [--game KEY ...] [--game-status-json FILE]
    prop-model-tracker.py backfill            # lock every ledger game from pre-kickoff records only
    prop-model-tracker.py summary  [--version v3|v6]
    prop-model-tracker.py audit               # annotate pre-fix picks (integrity), idempotent
    prop-model-tracker.py compact-ledger      # drop line snapshots nothing reads (games > 3 days old)
    prop-model-tracker.py backfill --sport nba  # replay NBA v1+v2 picks from banked pre-tip DK captures (nba-v3 is live-only)
    prop-model-tracker.py backfill-unders --sport nba [--dry-run] [--game KEY ...]
                                              # nba-unders HISTORICAL SIMULATION from the nba-v1 picks' own captures
                                              # (origin=backfill, integrity=historical_simulation; tipped games only)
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
    ap.add_argument("command", choices=["lock", "settle", "backfill", "backfill-unders", "summary", "resolve", "audit",
                                        "compact-ledger"])
    ap.add_argument("--game", action="append", help="ledger game key (repeatable); default = all")
    ap.add_argument("--week", type=int)
    ap.add_argument("--event-id")
    ap.add_argument("--game-status-json", help="JSON {gameKey: 'canceled'|'postponed'}")
    ap.add_argument("--game-status", choices=["canceled", "postponed"], help="status for the single --game")
    ap.add_argument("--version", choices=["v3", "v6", "v7", "unders", "jump"])
    ap.add_argument("--late", action="store_true",
                    help="NBA lock only: post-lineup shadow lock (nba-starter) for the single --game; "
                         "no-op unless tip-off is within 60 min and ESPN has both starting fives")
    ap.add_argument("--id")
    ap.add_argument("--status", choices=["void", "won", "lost", "push"])
    ap.add_argument("--note")
    ap.add_argument("--ledger", help="ledger.json path (default prop-model/ledger/ledger.json)")
    ap.add_argument("--tracker", help="tracker.json path (default prop-model/tracker/tracker.json)")
    ap.add_argument("--nba-tracker", help="compact-ledger: NBA tracker path (default prop-model/tracker/tracker-nba.json.gz)")
    ap.add_argument("--cache-dir", default=str(HERE / "cache"))
    ap.add_argument("--sport", choices=["nfl", "nba"], default="nfl")
    ap.add_argument("--no-fetch", action="store_true", help="NBA: read cached box scores only")
    ap.add_argument("--dry-run", action="store_true", 
                    help="backfill-unders, compact-ledger: report what would change, write nothing")
    ap.add_argument("--now", help="backfill-unders: ISO clock override (only games tipped before it are replayed)")
    args = ap.parse_args(argv)
    if args.command == "compact-ledger":
        return compact_main(args)
    if args.command == "backfill-unders" and args.sport != "nba":
        print("backfill-unders is NBA only (--sport nba)", file=sys.stderr)
        return 2
    if args.sport == "nba":
        return nba_main(args)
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


def compact_main(args) -> int:
    """Drop captures nothing reads any more. Holds the ledger lock throughout, so
    captures arriving meanwhile wait and are kept."""
    from propmodel import ledger as L
    from propmodel.ledger_compact import compact, odds_times
    from propmodel.nba import tracker_nba as N
    try:
        lpath = Path(args.ledger) if args.ledger else L.ledger_path()
        nfl = Path(args.tracker) if args.tracker else T.tracker_path()
        nba = N.tracker_path(Path(args.nba_tracker) if args.nba_tracker else None)
        for path in (lpath, nfl, nba):
            if not path.exists():  # without its picks we would delete the captures they were priced from
                raise FileNotFoundError(f"{path} is missing; not compacting")
        with L.ledger_lock(lpath):
            before = lpath.stat().st_size
            data = L.read_ledger(lpath)
            out = compact(data, odds_times(T.read_tracker(nfl), N.read_tracker(nba)))
            after = len(json.dumps(data, ensure_ascii=False).encode("utf-8")) if out["games"] else before
            if out["games"] and not args.dry_run:
                L.write_ledger(data, lpath)
        out.update({"ok": True, "dryRun": args.dry_run, "bytesBefore": before, "bytesAfter": after})
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": type(e).__name__, "message": str(e)}))
        return 1
    print(json.dumps(out))
    return 0


def nba_main(args) -> int:
    """NBA tracker: picks are projected server-side from banked DK captures."""
    from propmodel.nba import tracker_nba as N
    ledger = Path(args.ledger) if args.ledger else None
    tracker = Path(args.tracker) if args.tracker else None
    kw = {"cache_dir": Path(args.cache_dir), "fetch": not args.no_fetch}
    try:
        if args.command == "lock" and args.late:
            if not args.game or len(args.game) != 1:
                print("--late needs exactly one --game", file=sys.stderr)
                return 2
            out = N.run_lock_late(args.game[0], args.event_id, ledger_file=ledger, tracker_file=tracker, **kw)
        elif args.command in ("lock", "backfill"):
            out = N.run_lock(args.game, origin="live" if args.command == "lock" else "backfill",
                             ledger_file=ledger, tracker_file=tracker,
                             event_id=args.event_id if args.command == "lock" else None, **kw)
            if args.command == "backfill":
                out["settle"] = N.run_settle(None, tracker_file=tracker, **kw)["results"]
        elif args.command == "settle":
            status = json.loads(Path(args.game_status_json).read_text()) if args.game_status_json else None
            if args.game_status and args.game and len(args.game) == 1:
                status = {args.game[0]: args.game_status}
            out = N.run_settle(args.game, tracker_file=tracker, game_status=status, **kw)
        elif args.command == "backfill-unders":
            from propmodel.ledger import parse_iso
            out = N.run_backfill_unders(ledger_file=ledger, tracker_file=tracker, dry_run=args.dry_run,
                                        game_keys=args.game, now=parse_iso(args.now) if args.now else None)
            if not args.dry_run and out.get("created"):
                # settle the replayed games' new picks (box scores are final)
                done = N.read_tracker(tracker)
                keys = sorted({p["g"] for p in done["picks"].values()
                               if p["v"] == N.UNDERS_VERSION and p.get("ig") == N.INTEGRITY_HISTORICAL
                               and p["status"] in (N.STATUS_PENDING, N.STATUS_AWAITING)})
                out["settle"] = N.run_settle(keys, tracker_file=tracker, **kw)["results"] if keys else []
        elif args.command == "summary":
            data = N.read_tracker(tracker)
            out = {"ok": True, **{v: N.summary(data, v) for v in N.ALL_VERSIONS},
                   # backfilled baseline: reported apart, never in the totals above
                   N.INTEGRITY_HISTORICAL: {v: N.summary(data, v, integrity=N.INTEGRITY_HISTORICAL)
                                            for v in N.BASELINE_VERSIONS}}
        else:
            print(f"{args.command} is not supported for --sport nba", file=sys.stderr)
            return 2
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
