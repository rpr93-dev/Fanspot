"""Shrink the game-day ledger to the essentials once a game is settled.

The hourly refresh banks a DraftKings snapshot per game per hour (up to 200),
which is what grew ``ledger.json`` to tens of MB. After a game is over only a
few captures are ever read again:

* the closing capture (latest strictly before kickoff) — grading + NBA backfill;
* every capture a tracker pick was priced from (its ``oddsAt``);
* for NFL pre-game snapshots, the capture ``tracker.resolve_price`` would pick
  for each prediction row, so ``prop-model-tracker.py backfill`` replays to the
  identical pick after compaction.

Everything else (intermediate hours, post-kickoff pulls) is dropped. A game is
compacted once, ``keep_days`` after kickoff, and stamped ``compacted``. Picks,
``pre``, ``live`` and ``finalLines`` are never touched.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Optional

from .ledger import parse_iso


def _kickoff(game: dict) -> Optional[datetime]:
    return parse_iso(game.get("kickoff")) or parse_iso(((game.get("pre") or {}).get("meta") or {}).get("kickoff"))


def keep_indices(game: dict, odds_times: set[str]) -> set[int]:
    from . import tracker as T
    snaps = game.get("lines") or []
    kick = _kickoff(game)
    stamps = [parse_iso(s.get("recordedAt")) if isinstance(s, dict) else None for s in snaps]
    keep: set[int] = set()
    pre_kick = [i for i, ts in enumerate(stamps) if ts is not None and (kick is None or ts < kick)]
    if pre_kick:
        keep.add(max(pre_kick, key=lambda i: stamps[i]))
    want = {parse_iso(t) for t in odds_times if t}
    want.discard(None)
    pre = game.get("pre") or {}
    predicted = parse_iso(pre.get("recordedAt"))
    if kick is not None and predicted is not None and predicted < kick:
        rows = list(pre.get("rows") or []) + list((pre.get("meta") or {}).get("v6Rows") or [])
        for row in rows:
            if isinstance(row, dict) and row.get("player") and row.get("stat"):
                hit = T.resolve_price(game, row, predicted, kick)
                if hit and hit.get("oddsSource") != "snapshot_row":
                    want.add(parse_iso(hit["oddsAt"]))
    for i, ts in enumerate(stamps):
        if ts is not None and ts in want:
            keep.add(i)
    return keep


def compact(ledger: dict, odds_times_by_game: dict[str, set[str]], now: Optional[datetime] = None,
            keep_days: float = 3.0) -> dict:
    now = now or datetime.now(timezone.utc)
    games = ledger.get("games") or {}
    done = dropped = 0
    for key, game in games.items():
        if not isinstance(game, dict) or game.get("compacted"):
            continue
        kick = _kickoff(game)
        snaps = game.get("lines") or []
        if kick is None or now - kick < timedelta(days=keep_days) or not snaps:
            continue
        keep = keep_indices(game, odds_times_by_game.get(key, set()))
        game["lines"] = [s for i, s in enumerate(snaps) if i in keep]
        game["compacted"] = {"at": now.isoformat(timespec="seconds"), "kept": len(keep),
                             "dropped": len(snaps) - len(keep)}
        done += 1
        dropped += len(snaps) - len(keep)
    return {"games": done, "snapshotsDropped": dropped}


def odds_times(nfl_tracker: dict, nba_tracker: dict) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for p in (nfl_tracker.get("picks") or {}).values():
        if p.get("oddsAt"):
            out.setdefault(p["gameKey"], set()).add(p["oddsAt"])
    for key, g in (nba_tracker.get("games") or {}).items():
        if g.get("oddsAt"):
            out.setdefault(key, set()).add(g["oddsAt"])
    for p in (nba_tracker.get("picks") or {}).values():
        if p.get("oa"):
            out.setdefault(p["g"], set()).add(p["oa"])
    return out
