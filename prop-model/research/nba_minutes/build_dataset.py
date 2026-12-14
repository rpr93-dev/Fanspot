#!/usr/bin/env python
"""Build the point-in-time minutes dataset for one or more seasons (research).

Every regular-season listed player-game with >= 5 earlier played games gets the
features of ``features.build`` plus the nba-v1 / nba-v2 projected minutes (the
production engine's ``inputs['minutes_proj']``, no lines passed, as the
tracker calls it).

    .venv/bin/python research/nba_minutes/build_dataset.py --seasons 2025 2026 --out cache/nba/minutes_ds_tune.pkl
"""
from __future__ import annotations

import argparse
import sys
from datetime import timedelta
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from eval_nba import load_frame  # noqa: E402
from features import build  # noqa: E402
from games import load_games  # noqa: E402
from propmodel.nba.model import NBA_VERSIONS, NBAContext, project_nba  # noqa: E402


def baseline_minutes(frame: pd.DataFrame, ds: pd.DataFrame) -> pd.DataFrame:
    out = []
    for d, g in ds.groupby("date"):
        ctx = NBAContext(frame, cutoff=(d - timedelta(days=1)).date())
        for r in g.itertuples(index=False):
            rec = {"date": d, "pid": r.pid, "game_id": r.game_id}
            for v, w in NBA_VERSIONS.items():
                pr = project_nba(ctx, r.pid, r.name, "points", r.team, r.opponent, event_date=d.date(), w=w)
                rec[f"min_{v.replace('-', '')}"] = (pr.inputs or {}).get("minutes_proj") if pr.projection is not None else None
            out.append(rec)
    return ds.merge(pd.DataFrame(out), on=["date", "pid", "game_id"], how="left")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=str(ROOT / "cache"))
    ap.add_argument("--seasons", type=int, nargs="+", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--availability", default=None)
    a = ap.parse_args()
    cache = Path(a.cache)
    frame = load_frame(cache)
    games = load_games(cache)
    av = pd.read_pickle(a.availability or cache / "nba" / "availability.pkl")
    dates = sorted(frame[frame["season"].isin(a.seasons) & (pd.to_numeric(frame["season_type"], errors="coerce") == 2)]["game_date"].unique())
    ds = build(frame, games, av, dates)
    ds = baseline_minutes(frame, ds)
    ds.to_pickle(a.out)
    print(ds.shape, ds.groupby("season").size().to_dict())


if __name__ == "__main__":
    main()
