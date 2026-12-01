"""V5 research harness (point accuracy + component diagnostics, no sportsbook lines).

Answers, on identical rows with a strict (season, week) cutoff:

1. Passing (Phase 4): how much passing-yard error comes from ATTEMPTS vs
   YARDS PER ATTEMPT? (log-error decomposition: log(yhat/y) = log(att_hat/att)
   + log(ypa_hat/ypa)), split by role situation (QB change on the team,
   few recent starts, returning from absence).
2. Adaptive efficiency (Phase 4.1): does the change-point window help?
3. Game environment (research only): V4's game-script term evaluated WITH the
   nflverse schedule's spread/total. Those are CLOSING lines, i.e. known only
   at kickoff, so this measures the term's potential, not something a
   prediction made earlier could have used verbatim.
4. Rushing (Phase 6): which V4 components move rushing projections away from V3.

Usage:  .venv/Scripts/python eval_v5.py --seasons 2023 2024 --out eval_out
        .venv/Scripts/python eval_v5.py --seasons 2026 --first-week 3 --last-week 12
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from eval_v4 import _boot_ci, before, load_frames, sample
from propmodel.data_pipeline import COL_POSITION, COL_SEASON, COL_WEEK, _stat_value, fetch_player_history
from propmodel.game_script import script_adjustment
from propmodel.model import ModelWeights, project
from propmodel.opponent import _allowed_per_team_week, team_week_rates
from propmodel.role import resolve_role
from propmodel.stats import get_stat
from propmodel.v4.league import build_context
from propmodel.v4.model import player_rows, project_v4
from propmodel.v5.config import V5Config
from propmodel.v5.independent import project_v5, team_context_for

STATS = ["passing_yards", "rushing_yards", "receiving_yards", "receptions"]


def implied_totals(sched: pd.DataFrame) -> dict:
    out = {}
    s = sched.dropna(subset=["spread_line", "total_line"])
    for r in s.itertuples():
        home = (r.total_line + r.spread_line) / 2.0   # spread_line = expected home margin (verified)
        away = (r.total_line - r.spread_line) / 2.0
        out[(int(r.season), int(r.week), str(r.home_team))] = home
        out[(int(r.season), int(r.week), str(r.away_team))] = away
    return out


def run(weekly, seasons, cap, first, last, seed, sched):
    imp = implied_totals(sched) if sched is not None else {}
    cfg = replace(V5Config(), qb_role_mixture=False)   # "v4" column = V4 engine exactly
    variants = {
        "v5": V5Config(),                                   # V5 defaults (QB role mixture on)
        "v5_adaptive": replace(cfg, adaptive_efficiency="changepoint"),
        "v4_no_opponent": replace(cfg, use_opponent=False),
        "v4_no_decomposition": replace(cfg, use_decomposition=False),
        "v4_no_shrinkage": replace(cfg, use_efficiency_shrinkage=False),
        "v4_volume_hl8": replace(cfg, volume_halflife=8.0),
    }
    weights = ModelWeights()
    recs = []
    for stat in STATS:
        spec = get_stat(stat)
        tw = _allowed_per_team_week(weekly, spec)
        rv = weekly.apply(lambda r: _stat_value(r, spec), axis=1)
        pos_mask = weekly[COL_POSITION].astype(str).str.upper().isin(spec.positions)
        memo = {}
        rows = sample(weekly, stat, seasons, cap, first, last, seed)
        print(f"[eval5] {stat}: {len(rows)} rows", flush=True)
        for pid, S, W, opp, team in rows:
            if (S, W) not in memo:
                prior = before(weekly, S, W)
                sub = tw[(tw[COL_SEASON] < S) | ((tw[COL_SEASON] == S) & (tw[COL_WEEK] < W))]
                pm = pos_mask & ((weekly[COL_SEASON] < S) | ((weekly[COL_SEASON] == S) & (weekly[COL_WEEK] < W)))
                pv = rv[pm].dropna().astype(float)
                memo[(S, W)] = (prior, build_context(prior, stat, spec.positions),
                                team_week_rates(sub, window=8, min_games=3, shrink_games=weights.opp_shrink),
                                float(pv.mean()) if len(pv) else None)
            prior, ctx, rates, pprior = memo[(S, W)]
            tgt = weekly[(weekly["player_id"] == pid) & (weekly[COL_SEASON] == S) & (weekly[COL_WEEK] == W)]
            if tgt.empty:
                continue
            t0 = tgt.iloc[0]
            actual = _stat_value(t0, spec)
            if actual is None or (isinstance(actual, float) and math.isnan(actual)):
                continue
            h8 = fetch_player_history(pid, spec, n_games=8, seasons=[S - 1, S], fetcher=lambda _: prior)
            if h8.games.empty or h8.n_games < 3:
                continue
            orow = rates[rates["team"] == opp.upper()] if not rates.empty else rates
            opp_f = {"factor": float(orow.iloc[0]["ratio"]), "available": True} if len(orow) else {"factor": 1.0}
            role = resolve_role([], h8.player_name, team, h8.position)
            v3 = project(h8, opp_f, script_adjustment("X", "Y", None), weights, position_prior=pprior, role_info=role)
            h16 = fetch_player_history(pid, spec, n_games=16, seasons=[S - 1, S], fetcher=lambda _: prior)
            prow = player_rows(weekly, pid, 16, before=(S, W))
            team_cur = str(prow["recent_team"].iloc[-1]) if "recent_team" in prow.columns and len(prow) else team
            tctx = team_context_for(prior, team_cur, pid) if stat == "passing_yards" else None
            v4 = project_v5(h16, prow, ctx, cfg, opponent=opp, role_info=role, team_context=tctx)
            if v3.projection is None or v4.projection.projection is None:
                continue
            it = imp.get((S, W, team_cur))
            v4s = project_v4(h16, prow, ctx, cfg, opponent=opp, implied_total=it, role_info=role) if it else None
            rec = {"stat": stat, "player_id": pid, "season": S, "week": W, "actual": float(actual),
                   "v3": float(v3.projection), "v4": float(v4.projection.projection),
                   "v4_script_closing": float(v4s.projection.projection) if v4s and v4s.projection.projection is not None else None,
                   "implied_total": it}
            for name, c in variants.items():
                r2 = project_v5(h16, prow, ctx, c, opponent=opp, role_info=role, team_context=tctx)
                rec[name] = None if r2.projection.projection is None else float(r2.projection.projection)
                if name == "v5_adaptive":
                    rec["adaptive_shift"] = bool((r2.v4.get("adaptive") or {}).get("shift_detected"))
            if stat == "passing_yards":
                d = v4.v4.get("passing_diagnostics") or {}
                att = float(t0.get("attempts") or 0)
                rec.update({
                    "att_hat": d.get("projected_attempts"), "att": att,
                    "ypa_hat": (v4.v4.get("efficiency") or 0) * (v4.v4.get("opponent_factor") or 1),
                    "ypa": float(actual) / att if att > 0 else None,
                    "starts_last8": d.get("starts_last8"), "was_last_starter": d.get("was_team_last_starter"),
                    "qb_changes": d.get("team_qb_changes_last8"),
                })
            recs.append(rec)
    return pd.DataFrame(recs)


def _mae(d, col):
    dd = d.dropna(subset=[col])
    return float((dd[col] - dd["actual"]).abs().mean()), float((dd[col] - dd["actual"]).mean()), int(len(dd))


def summarize(df):
    out = {}
    for stat, d in df.groupby("stat", sort=False):
        b = {"n": int(len(d))}
        for col in ["v3", "v4", "v5", "v5_adaptive", "v4_no_opponent", "v4_no_decomposition", "v4_no_shrinkage",
                    "v4_volume_hl8"]:
            mae, bias, n = _mae(d, col)
            b[col] = {"mae": mae, "bias": bias, "n": n}
        b["ci_v5_adaptive_minus_v4"] = _boot_ci(d.dropna(subset=["v5_adaptive"]), "v5_adaptive", "v4")
        b["ci_v5_minus_v4"] = _boot_ci(d.dropna(subset=["v5"]), "v5", "v4")
        b["ci_v5_minus_v3"] = _boot_ci(d.dropna(subset=["v5"]), "v5", "v3")
        b["adaptive_shift_rate"] = float(d["adaptive_shift"].mean())
        sc = d.dropna(subset=["v4_script_closing"])
        if len(sc) > 20:
            b["script_closing_lines"] = {"n": int(len(sc)), "v4_mae": _mae(sc, "v4")[0],
                                         "v4_script_mae": _mae(sc, "v4_script_closing")[0],
                                         "ci": _boot_ci(sc, "v4_script_closing", "v4")}
        # Rushing/all: how far V4 moves from V3 and which component explains it.
        diff = (d["v4"] - d["v3"])
        b["v4_minus_v3"] = {"mean": float(diff.mean()), "mean_abs": float(diff.abs().mean())}
        b["component_shift_vs_v4"] = {c: float((d[c] - d["v4"]).abs().mean())
                                      for c in ["v4_no_opponent", "v4_no_decomposition", "v4_no_shrinkage", "v4_volume_hl8"]}
        if stat == "passing_yards":
            q = d.dropna(subset=["att_hat", "ypa_hat", "ypa"]).query("att > 0 and actual > 0")
            e_att = np.log(q["att_hat"] / q["att"])
            e_ypa = np.log(q["ypa_hat"] / q["ypa"])
            tot = e_att + e_ypa
            b["passing_decomposition"] = {
                "n": int(len(q)),
                "var_log_error": float(tot.var()), "var_attempts": float(e_att.var()),
                "var_ypa": float(e_ypa.var()), "cov2": float(2 * np.cov(e_att, e_ypa)[0, 1]),
                "attempts_mae": float((q["att_hat"] - q["att"]).abs().mean()),
                "attempts_bias": float((q["att_hat"] - q["att"]).mean()),
                "ypa_mae": float((q["ypa_hat"] - q["ypa"]).abs().mean()),
                "ypa_bias": float((q["ypa_hat"] - q["ypa"]).mean()),
            }
            groups = {
                "regular_starter": d[(d["starts_last8"] >= 6) & (d["was_last_starter"] == True)],  # noqa: E712
                "few_recent_starts": d[d["starts_last8"] < 6],
                "not_team_last_starter": d[d["was_last_starter"] == False],  # noqa: E712
                "team_qb_changed": d[d["qb_changes"] >= 1],
            }
            b["passing_by_situation"] = {k: {"n": int(len(g)), "v4_mae": _mae(g, "v4")[0] if len(g) else None,
                                             "v4_bias": _mae(g, "v4")[1] if len(g) else None,
                                             "share_abs_error": float((g["v4"] - g["actual"]).abs().sum()
                                                                      / max((d["v4"] - d["actual"]).abs().sum(), 1e-9))}
                                         for k, g in groups.items()}
        out[stat] = b
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--seasons", nargs="+", type=int, required=True)
    ap.add_argument("--per-week-cap", type=int, default=12)
    ap.add_argument("--first-week", type=int, default=3)
    ap.add_argument("--last-week", type=int, default=18)
    ap.add_argument("--seed", type=int, default=17)
    ap.add_argument("--cache-dir", default="cache")
    ap.add_argument("--stats", nargs="*")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    global STATS
    if a.stats:
        STATS = a.stats
    from propmodel.schedule import load_schedule
    sched = load_schedule(a.cache_dir, fetch=False)
    weekly = load_frames(a.cache_dir)
    df = run(weekly, a.seasons, a.per_week_cap, a.first_week, a.last_week, a.seed, sched)
    s = summarize(df)
    print(json.dumps(s, indent=1, default=str))
    if a.out:
        d = Path(a.out)
        d.mkdir(parents=True, exist_ok=True)
        tag = "-".join(map(str, a.seasons))
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        df.to_csv(d / f"v5_rows_{tag}_{stamp}.csv", index=False)
        (d / f"v5_summary_{tag}_{stamp}.json").write_text(json.dumps(s, indent=1, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
