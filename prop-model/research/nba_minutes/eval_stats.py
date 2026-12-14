#!/usr/bin/env python
"""Stat-level walk-forward eval (eval_nba.run_multi, identical rows) for
nba-v2 vs nba-v3 minutes variants.

v3 variants get, per game, the pregame injury report (availability.pkl) and the
ESPN closing spread; v1/v2 are called exactly as before (no extra inputs).

    .venv/bin/python research/nba_minutes/eval_stats.py --season 2026 --dates 30 --after 2026-01-15 \\
        --coef cache/nba/minutes_fit.coef.json --variants M4_recency+redist M7_all
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from eval_nba import load_frame, run_multi, summarize  # noqa: E402
from games import load_games  # noqa: E402
from propmodel.game_script import GameLines  # noqa: E402
from propmodel.nba.model import NBA_VERSIONS, project_nba  # noqa: E402


def make_project(games: pd.DataFrame, av: dict):
    games = games.copy()
    games["gday"] = games["tip"].dt.tz_convert("America/New_York").dt.date
    by_team = {}
    for g in games.itertuples(index=False):
        for t in (g.home, g.away):
            by_team[(g.gday, t)] = g
    rows, gm = av["rows"], av["games"]
    ok = {str(x) for x in gm.loc[gm["file"].notna(), "game_id"]}
    rep: dict = {}
    for gid, pid, st in rows[["game_id", "player_id", "status"]].itertuples(index=False):
        if isinstance(pid, str):
            rep.setdefault(str(gid), {})[pid] = st

    def project(ctx, pid, name, stat, team, opp, event_date=None, w=None):
        if w is None or w.minutes_model != "v3":
            return project_nba(ctx, pid, name, stat, team, opp, event_date=event_date, w=w)
        g = by_team.get((event_date, team))
        report, lines = None, None
        if g is not None:
            report = rep.get(str(g.game_id), {}) if str(g.game_id) in ok else None
            if g.spread is not None and not pd.isna(g.spread) and g.total is not None and not pd.isna(g.total):
                lines = GameLines(total=float(g.total), spread=float(g.spread), favorite=g.favorite)
        return project_nba(ctx, pid, name, stat, team, opp, event_date=event_date, w=w,
                           availability=report, lines=lines)
    return project


def boot(df_a, df_b, col, n=1000, seed=3):
    """mean(a - b) per stat with a date-clustered bootstrap CI (identical rows)."""
    out = {}
    for stat in sorted(df_a["stat"].unique()):
        a = df_a[df_a.stat == stat].reset_index(drop=True)
        b = df_b[df_b.stat == stat].reset_index(drop=True)
        if col == "mae":
            d = (a.proj - a.act).abs() - (b.proj - b.act).abs()
        else:
            d = a.ll - b.ll
        g = pd.DataFrame({"d": d, "g": a.date}).groupby("g")["d"].agg(["sum", "count"])
        s, c = g["sum"].to_numpy(), g["count"].to_numpy()
        rng = np.random.default_rng(seed)
        idx = rng.integers(0, len(s), size=(n, len(s)))
        bs = s[idx].sum(1) / c[idx].sum(1)
        out[stat] = [round(float(d.mean()), 4), round(float(np.quantile(bs, .025)), 4), round(float(np.quantile(bs, .975)), 4)]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=str(ROOT / "cache"))
    ap.add_argument("--season", type=int, default=2026)
    ap.add_argument("--dates", type=int, default=30)
    ap.add_argument("--after")
    ap.add_argument("--coef", help="JSON {variant: coef} from fit.py; omitted = frozen V3_COEF only")
    ap.add_argument("--variants", nargs="*", default=[])
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()
    cache = Path(a.cache)
    frame = load_frame(cache)
    games = load_games(cache)
    av = pd.read_pickle(cache / "nba" / "availability.pkl")
    f = frame[(frame["season"] == a.season) & (pd.to_numeric(frame["season_type"], errors="coerce") == 2)]
    ds = sorted(f["game_date"].unique())[25:]
    if a.after:
        ds = [d for d in ds if pd.Timestamp(d) > pd.Timestamp(a.after)]
    rng = np.random.default_rng(a.seed)
    dates = sorted(pd.Timestamp(x) for x in rng.choice(ds, size=min(a.dates, len(ds)), replace=False))
    variants = {"nba-v2": NBA_VERSIONS["nba-v2"]}
    if a.coef:
        coefs = json.loads(Path(a.coef).read_text())
        for v in a.variants:
            variants[v] = replace(NBA_VERSIONS["nba-v3"], minutes_coef=coefs[v])
    else:
        variants["nba-v3"] = NBA_VERSIONS["nba-v3"]
    res = run_multi(frame, dates, variants, project=make_project(games, av))
    print(f"dates {len(dates)}: {dates[0].date()} .. {dates[-1].date()}")
    summ = {k: summarize(v) for k, v in res.items()}
    rows = []
    for k, s in summ.items():
        for stat, m in s.items():
            rows.append({"variant": k, "stat": stat, **{x: m[x] for x in ("n", "mae", "bias", "nll", "cov80", "brier")}})
    print(pd.DataFrame(rows).to_string(index=False))
    for k in variants:
        if k == "nba-v2":
            continue
        print(k, "minus nba-v2  MAE", json.dumps(boot(res[k], res["nba-v2"], "mae")),
              " NLL", json.dumps(boot(res[k], res["nba-v2"], "nll")))


if __name__ == "__main__":
    main()
