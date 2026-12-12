#!/usr/bin/env python
"""NBA walk-forward evaluation (no network, no lines needed).

For a sample of game dates, project every player who actually played (and had
>= min_games before) for points/rebounds/assists/threes using ONLY games before
that date (cutoff = date - 1), then score vs the actual box score.

Metrics per stat: MAE, bias, NB log-loss (mean -log P(actual)), 80% interval
coverage (p10..p90), and "line hit": accuracy of over/under calls at a
proxy line = the player's own trailing-10 mean rounded to .5 (a stand-in for a
book line; real lines are graded by the tracker).

    .venv/bin/python eval_nba.py --dates 40 [--season 2026] [--weights k=v ...]
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import replace
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from propmodel.nba.model import NBAContext, NBAWeights, project_nba, nb_prob_over  # noqa: E402

STATS = {"points": "pts", "rebounds": "reb", "assists": "ast", "threes": "fg3m"}


def load_frame(cache: Path) -> pd.DataFrame:
    fr = []
    for p in sorted((cache / "nba").glob("frame_*.pkl")):
        b = pd.read_pickle(p)
        fr.append(b["frame"] if isinstance(b, dict) else b)
    f = pd.concat(fr, ignore_index=True).drop_duplicates(subset=["game_id", "player_id"], keep="last")
    f["game_date"] = pd.to_datetime(f["game_date"])
    return f.reset_index(drop=True)


def nb_logpmf(k, mean, phi):
    mean = max(mean, 1e-6); phi = max(phi, 1.0)
    if phi <= 1 + 1e-6:
        return k * math.log(mean) - mean - math.lgamma(k + 1)
    r = mean / (phi - 1.0); p = 1.0 / phi
    return math.lgamma(k + r) - math.lgamma(r) - math.lgamma(k + 1) + r * math.log(p) + k * math.log1p(-p)


def run(frame, dates, w, project=project_nba, min_minutes=0.0):
    return run_multi(frame, dates, {"_": w}, project, min_minutes)["_"]


def run_multi(frame, dates, variants: dict, project=project_nba, min_minutes=0.0):
    """Score several NBAWeights variants on IDENTICAL rows (shared contexts)."""
    out = {k: [] for k in variants}
    w0 = next(iter(variants.values()))
    for d in dates:
        ctx = NBAContext(frame, cutoff=(d - timedelta(days=1)).date())
        day = frame[(frame["game_date"] == d) & ~frame["dnp"] & (frame["minutes"].fillna(0) > min_minutes)]
        if "season_type" in day.columns:
            day = day[pd.to_numeric(day["season_type"], errors="coerce").fillna(2) == 2]
        hist = ctx.played
        for _, r in day.iterrows():
            ph = hist[hist["player_id"] == r["player_id"]].sort_values("game_date", ascending=False)
            if len(ph) < w0.min_games:
                continue
            for stat, col in STATS.items():
              for vk, w in variants.items():
                pr = project(ctx, r["player_id"], r.get("player_name") or str(r["player_id"]), stat,
                             r["team"], r["opponent"], event_date=d.date(), w=w)
                if pr.projection is None:
                    continue
                rows = out[vk]
                act = float(r[col])
                line = round(float(ph[col].head(10).mean()) * 2) / 2
                if line == int(line):
                    line += 0.5
                phi = (pr.pred_sd ** 2) / pr.projection if pr.projection > 0 and pr.pred_sd else 1.0
                pov = nb_prob_over(pr.projection, phi, line)
                rows.append({"date": d, "pid": r["player_id"], "stat": stat, "proj": pr.projection, "act": act,
                             "p10": pr.p10, "p90": pr.p90, "ll": -nb_logpmf(int(round(act)), pr.projection, phi),
                             "line": line, "pov": pov, "over": act > line})
    return {k: pd.DataFrame(v) for k, v in out.items()}


def summarize(df):
    out = {}
    for stat, g in df.groupby("stat"):
        conf = g[(g["pov"] - 0.5).abs() >= 0.08]
        out[stat] = {
            "n": len(g), "mae": round(float((g.proj - g.act).abs().mean()), 4),
            "bias": round(float((g.proj - g.act).mean()), 4),
            "nll": round(float(g.ll.mean()), 4),
            "cov80": round(float(((g.act >= g.p10) & (g.act <= g.p90)).mean()), 3),
            "brier": round(float(((g.pov - g.over.astype(float)) ** 2).mean()), 5),
            "hit_conf": round(float(((conf.pov > 0.5) == conf.over).mean()), 4) if len(conf) else None,
            "n_conf": len(conf),
        }
    return out


def pick_dates(frame, season, n, seed=7):
    f = frame[frame["season"] == season]
    ds = sorted(f["game_date"].unique())
    ds = ds[25:]  # skip the first ~3 weeks (priors dominate)
    rng = np.random.default_rng(seed)
    return sorted(pd.Timestamp(x) for x in rng.choice(ds, size=min(n, len(ds)), replace=False))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=str(HERE / "cache"))
    ap.add_argument("--season", type=int, default=2026)
    ap.add_argument("--dates", type=int, default=30)
    ap.add_argument("--out")
    a = ap.parse_args()
    frame = load_frame(Path(a.cache))
    dates = pick_dates(frame, a.season, a.dates)
    df = run(frame, dates, NBAWeights())
    s = summarize(df)
    print(json.dumps(s, indent=1))
    if a.out:
        df.to_pickle(a.out)


if __name__ == "__main__":
    main()
