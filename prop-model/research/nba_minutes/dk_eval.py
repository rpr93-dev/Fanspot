#!/usr/bin/env python
"""Market test at DraftKings closing lines (research, current season, run ONCE).

Rows: every settled NBA player/stat with a DK close in tracker.picks_clv
(model_version='nba-v1' = one row per priced player/stat; exported read-only to
a TSV). For each version the projection is made exactly as the tracker does
(box scores cut the day before the ET game date; v2 gets no lines, as tracked)
and v3 additionally gets the pregame injury report (slot <= tip - 75 min) and
the ESPN closing spread. Reported on identical rows:
  * log loss of P(over | no push) at the close line vs the power-de-vigged close
  * simulated ROI of the nba-v2 selection rule (tracker_nba.select) at the close price
  * game-clustered bootstrap 95% CIs

    .venv/bin/python research/nba_minutes/dk_eval.py --tsv cache/nba/dk_close.tsv --versions nba-v2 nba-v3
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from eval_nba import load_frame  # noqa: E402
from games import load_games  # noqa: E402
from propmodel.game_script import GameLines  # noqa: E402
from propmodel.nba.model import NBA_VERSIONS, NBAContext, project_nba  # noqa: E402
from propmodel.nba.players import NameIndex  # noqa: E402
from propmodel.nba.teams import normalize_nba_team  # noqa: E402
from propmodel.nba.tracker_nba import line_probs, select  # noqa: E402
from propmodel.v6.odds import american_payout, devig  # noqa: E402


def load_rows(tsv: Path) -> pd.DataFrame:
    df = pd.read_csv(tsv, sep="\t", dtype={"player_id": str})
    df = df[df["game_key"].astype(str).str.contains(r"\|")]
    df["kickoff"] = pd.to_datetime(df["kickoff"], utc=True)
    for c in ("close_line", "close_over", "close_under", "actual"):
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df = df[df["status"].isin(["won", "lost", "push"]) & df["actual"].notna()]
    df["gday"] = df["kickoff"].dt.tz_convert("America/New_York").dt.date
    return df.reset_index(drop=True)


def availability_index(av: dict) -> tuple[dict, dict]:
    rows, games = av["rows"], av["games"]
    by_game: dict = {}
    for gid, pid, st in rows[["game_id", "player_id", "status"]].itertuples(index=False):
        if isinstance(pid, str):
            by_game.setdefault(str(gid), {})[pid] = st
    ok = {str(g.game_id): g for g in games.itertuples(index=False) if g.file}
    return by_game, ok


def logloss(p, y):
    p = np.clip(np.asarray(p, float), 1e-6, 1 - 1e-6)
    return -(y * np.log(p) + (1 - y) * np.log(1 - p))


def cluster_ci(values: np.ndarray, weights: np.ndarray, groups: np.ndarray, n=2000, seed=11):
    """ratio sum(values)/sum(weights) with a cluster bootstrap 95% CI."""
    g = pd.DataFrame({"v": values, "w": weights, "g": groups}).groupby("g")[["v", "w"]].sum()
    v, w = g["v"].to_numpy(), g["w"].to_numpy()
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(v), size=(n, len(v)))
    bs = v[idx].sum(1) / np.maximum(w[idx].sum(1), 1e-9)
    return float(v.sum() / max(w.sum(), 1e-9)), float(np.quantile(bs, 0.025)), float(np.quantile(bs, 0.975))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tsv", required=True)
    ap.add_argument("--cache", default=str(ROOT / "cache"))
    ap.add_argument("--versions", nargs="+", default=["nba-v2", "nba-v3"])
    ap.add_argument("--out")
    a = ap.parse_args()
    cache = Path(a.cache)
    frame = load_frame(cache)
    games = load_games(cache, (2027,))
    games["gday"] = games["tip"].dt.tz_convert("America/New_York").dt.date
    gkey = {(r.gday, frozenset((r.home, r.away))): r for r in games.itertuples(index=False)}
    av_by_game, av_ok = availability_index(pd.read_pickle(cache / "nba" / "availability.pkl"))
    rows = load_rows(Path(a.tsv))
    recs = []
    stats = {"no_game": 0, "no_player": 0, "no_report": 0}
    for gday, grp in rows.groupby("gday"):
        ctx = NBAContext(frame, cutoff=gday - timedelta(days=1))
        index = NameIndex(ctx.history)
        for r in grp.itertuples(index=False):
            teams = sorted(normalize_nba_team(p) for p in str(r.game_key).split("|")[1:3])
            g = gkey.get((gday, frozenset(teams)))
            if g is None:
                stats["no_game"] += 1
                continue
            pid = str(r.player_id)
            team = index.last_team.get(pid)
            if team not in teams:
                stats["no_player"] += 1
                continue
            opp = teams[1] if teams[0] == team else teams[0]
            report = av_by_game.get(str(g.game_id), {}) if str(g.game_id) in av_ok else None
            if report is None:
                stats["no_report"] += 1
            lines = None
            if g.spread is not None and not pd.isna(g.spread) and g.total is not None and not pd.isna(g.total):
                lines = GameLines(total=float(g.total), spread=float(g.spread), favorite=g.favorite)
            rec = {"game": r.game_key, "gday": gday, "pid": pid, "stat": r.stat, "line": float(r.close_line),
                   "over": float(r.close_over), "under": float(r.close_under), "actual": float(r.actual)}
            ok = True
            for v in a.versions:
                w = NBA_VERSIONS[v]
                kw = {}
                if w.minutes_model == "v3":
                    kw = {"availability": report, "lines": lines}
                pr = project_nba(ctx, pid, r.player, r.stat, team, opp, event_date=gday, w=w, **kw)
                if pr.projection is None:
                    ok = False
                    break
                p_over, push = line_probs(pr.projection, pr.pred_sd, float(r.close_line))
                rec[f"{v}_p"] = p_over
                rec[f"{v}_push"] = push
                rec[f"{v}_min"] = (pr.inputs or {}).get("minutes_proj")
            if ok:
                recs.append(rec)
    df = pd.DataFrame(recs)
    df = df[df["actual"] != df["line"]].reset_index(drop=True)  # pushes carry no over/under information
    y = (df["actual"] > df["line"]).astype(float).to_numpy()
    df["p_mkt"] = [devig(o, u, "power")[0] for o, u in zip(df["over"], df["under"])]
    groups = df["game"].to_numpy()
    out = {"rows": int(len(df)), "games": int(df["game"].nunique()), "dropped": stats,
           "market_logloss": round(float(logloss(df["p_mkt"], y).mean()), 4)}
    ones = np.ones(len(df))
    for v in a.versions:
        ll = logloss(df[f"{v}_p"], y)
        llm = logloss(df["p_mkt"], y)
        m, lo, hi = cluster_ci(ll - llm, ones, groups)
        profit, bets = [], []
        for p, push, o, u, act, line in zip(df[f"{v}_p"], df[f"{v}_push"], df["over"], df["under"], df["actual"], df["line"]):
            s = select("nba-v2", p, push, o, u)
            if s is None or not s["playable"]:
                profit.append(0.0); bets.append(0.0)
                continue
            odds = o if s["side"] == "over" else u
            win = (act > line) if s["side"] == "over" else (act < line)
            profit.append(american_payout(odds) if win else -1.0)
            bets.append(1.0)
        profit, bets = np.array(profit), np.array(bets)
        df[f"{v}_profit"], df[f"{v}_bet"] = profit, bets
        roi, rlo, rhi = cluster_ci(profit, bets, groups)
        out[v] = {"logloss": round(float(ll.mean()), 4),
                  "logloss_minus_market": [round(m, 4), round(lo, 4), round(hi, 4)],
                  "bets": int(bets.sum()), "roi_nba_v2_rule": [round(roi, 4), round(rlo, 4), round(rhi, 4)]}
    if len(a.versions) == 2:
        v0, v1 = a.versions
        d, lo, hi = cluster_ci(logloss(df[f"{v1}_p"], y) - logloss(df[f"{v0}_p"], y), ones, groups)
        out[f"{v1}_minus_{v0}_logloss"] = [round(d, 4), round(lo, 4), round(hi, 4)]
        # ROI difference per game cluster: profit per bet of each, paired by game
        g = df.groupby("game")[[f"{v0}_profit", f"{v0}_bet", f"{v1}_profit", f"{v1}_bet"]].sum()
        rng = np.random.default_rng(5)
        idx = rng.integers(0, len(g), size=(2000, len(g)))
        A = g.to_numpy()
        r0 = A[idx, 0].sum(1) / A[idx, 1].sum(1)
        r1 = A[idx, 2].sum(1) / A[idx, 3].sum(1)
        point = A[:, 2].sum() / A[:, 3].sum() - A[:, 0].sum() / A[:, 1].sum()
        out[f"{v1}_minus_{v0}_roi"] = [round(float(point), 4), round(float(np.quantile(r1 - r0, 0.025)), 4),
                                       round(float(np.quantile(r1 - r0, 0.975)), 4)]
        for s, gs in df.groupby("stat"):
            ys = (gs["actual"] > gs["line"]).astype(float).to_numpy()
            out.setdefault("by_stat", {})[s] = {
                "n": int(len(gs)), "market": round(float(logloss(gs["p_mkt"], ys).mean()), 4),
                **{v: round(float(logloss(gs[f"{v}_p"], ys).mean()), 4) for v in a.versions}}
    print(json.dumps(out, indent=1, default=str))
    if a.out:
        df.to_pickle(a.out)


if __name__ == "__main__":
    main()
