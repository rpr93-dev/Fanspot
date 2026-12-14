#!/usr/bin/env python
"""Fetch + parse the pregame NBA injury report for every game (research).

For each game: the last report whose nominal slot is <= tip - 75 min
(``injury_report.DEFAULT_LEAD``). PDFs are cached under
``<cache>/nba/injury_pdf/`` (misses too), requests are spaced >= 0.5 s, and a
plain User-Agent is sent. Output: ``<cache>/nba/availability.pkl`` with one row
per (game_id, team, listed player) and a per-game table of the slot used.

    .venv/bin/python research/nba_minutes/fetch_reports.py --seasons 2026 2027 [--no-fetch]
"""
from __future__ import annotations

import argparse
import logging
import sys
from collections import defaultdict
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from games import load_games  # noqa: E402
from propmodel.nba.injury_report import NOT_SUBMITTED, ReportCache, match_rows, parse_pdf, report_date  # noqa: E402
from propmodel.nba.players import normalize_name  # noqa: E402


def rosters(frame: pd.DataFrame) -> dict:
    """team -> {normalized name: player_id} over the whole frame (names only;
    an id appears once per team it ever played for). Ambiguous names dropped."""
    out: dict = defaultdict(dict)
    amb: dict = defaultdict(set)
    for team, pid, name in frame[["team", "player_id", "player_name"]].drop_duplicates().itertuples(index=False):
        k = normalize_name(name)
        prev = out[team].get(k)
        if prev is not None and prev != str(pid):
            amb[team].add(k)
        out[team][k] = str(pid)
    for t, ks in amb.items():
        for k in ks:
            out[t].pop(k, None)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=str(ROOT / "cache"))
    ap.add_argument("--seasons", type=int, nargs="+", default=[2026, 2027])
    ap.add_argument("--no-fetch", action="store_true")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--out")
    ap.add_argument("--interval", type=float, default=0.5)
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    cache = Path(a.cache)
    sys.path.insert(0, str(ROOT))
    from eval_nba import load_frame
    frame = load_frame(cache)
    ros = rosters(frame)
    games = load_games(cache, a.seasons)
    games = games[games["season_type"].isin([2, 3, 5])].sort_values("tip")
    if a.limit:
        games = games.head(a.limit)
    rc = ReportCache(cache / "nba" / "injury_pdf", fetch=not a.no_fetch, min_interval=a.interval)
    parsed: dict = {}
    recs, meta = [], []
    for i, g in enumerate(games.itertuples(index=False)):
        path, slot = rc.report_for_tip(g.tip.to_pydatetime() if hasattr(g.tip, "to_pydatetime") else g.tip)
        m = {"game_id": g.game_id, "tip": g.tip, "slot": slot, "file": path.name if path else None,
             "home_listed": None, "away_listed": None, "home_submitted": None, "away_submitted": None}
        if path is not None:
            if path.name not in parsed:
                try:
                    parsed[path.name] = parse_pdf(path)
                except Exception as e:  # noqa: BLE001
                    logging.warning("parse %s: %s", path.name, e)
                    parsed[path.name] = []
            rows = parsed[path.name]
            gdate = g.tip.tz_convert("America/New_York").date() if hasattr(g.tip, "tz_convert") else None
            mine = [r for r in rows if r.team in (g.home, g.away) and report_date(r.game_date) == gdate]
            for side, team in (("home", g.home), ("away", g.away)):
                tr = [r for r in mine if r.team == team]
                m[f"{side}_listed"] = sum(1 for r in tr if r.status != NOT_SUBMITTED)
                m[f"{side}_submitted"] = not any(r.status == NOT_SUBMITTED for r in tr)
            for r in match_rows([r for r in mine if r.status != NOT_SUBMITTED], ros):
                r.update(game_id=g.game_id, slot=slot)
                recs.append(r)
        meta.append(m)
        if i % 100 == 0:
            logging.info("%d/%d games, %d requests, %d files parsed", i, len(games), rc.requests, len(parsed))
    av = pd.DataFrame(recs)
    gm = pd.DataFrame(meta)
    out = Path(a.out) if a.out else cache / "nba" / "availability.pkl"
    pd.to_pickle({"rows": av, "games": gm}, out)
    print(f"games {len(gm)}, with report {gm['file'].notna().sum()}, rows {len(av)}, "
          f"unmatched names {int(av['player_id'].isna().sum()) if len(av) else 0}, requests {rc.requests} -> {out}")


if __name__ == "__main__":
    main()
