"""V3 vs V4 walk-forward evaluation on the cached nflverse weekly frame.

What this CAN measure (no sportsbook lines exist in the repo cache):
  point accuracy (MAE / RMSE / bias / correlation), interval coverage,
  distribution calibration (PIT), and probability quality at PROXY lines
  (line = the player's last-5 mean rounded to .5 — a stand-in for a posted
  line, clearly labelled as such).
What it CANNOT measure: win rate / ROI against real DraftKings lines. That is
Muse's job (see V4-MUSE-BACKTEST.md).

Guarantees
- Strict temporal cutoff: a row for (season S, week W) only sees games with
  (season, week) < (S, W). (eval_honest.py used ``season < S or week < W``,
  which leaks later seasons' early weeks into earlier seasons — fixed there
  too.)
- Identical rows: every candidate is scored on the rows where BOTH V3 and V4
  produce a projection; coverage differences are reported separately.
- Ablations: each V4 feature group switched off on the same rows.

Usage (from prop-model/):
    .venv/Scripts/python eval_v4.py --seasons 2023 2024 --fit      # fit on dev, print constants
    .venv/Scripts/python eval_v4.py --seasons 2025 --out eval_out  # check season
"""

from __future__ import annotations

import argparse
import glob
import json
import math
import sys
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from propmodel.data_pipeline import COL_POSITION, COL_SEASON, COL_WEEK, fetch_player_history, normalize_weekly, _stat_value
from propmodel.game_script import script_adjustment
from propmodel.model import ModelWeights, _normal_cdf, project, recency_weights
from propmodel.opponent import _allowed_per_team_week, team_week_rates
from propmodel.role import resolve_role
from propmodel.stats import get_stat
from propmodel.v4 import distributions as D
from propmodel.v4.config import V4Config
from propmodel.v4.league import STAT_PLAN, build_context, opportunities, successes
from propmodel.v4.model import player_rows, project_v4

STATS = ["passing_yards", "rushing_yards", "receiving_yards", "receptions", "tds",
         "passing_tds", "completions", "passing_attempts", "interceptions"]

ABLATIONS = {
    "v4_no_opponent": {"use_opponent": False},
    "v4_no_shrinkage": {"use_efficiency_shrinkage": False},
    "v4_no_decomposition": {"use_decomposition": False},
    "v4_winsorize": {"winsorize": True},
    "v4_vol_hl8": {"volume_halflife": 8.0},
    "v4_history8": {"history_games": 8},
}


def load_frames(cache_dir: str) -> pd.DataFrame:
    hits = sorted(glob.glob(f"{cache_dir}/*.pkl"))
    if not hits:
        raise SystemExit(f"no cached weekly frames under {cache_dir}/")
    frames = [normalize_weekly(pd.read_pickle(p)) for p in hits]
    w = normalize_weekly(pd.concat(frames, ignore_index=True))
    return w.drop_duplicates(subset=["player_id", COL_SEASON, COL_WEEK], keep="last")


def before(frame: pd.DataFrame, season: int, week: int) -> pd.DataFrame:
    return frame[(frame[COL_SEASON] < season) | ((frame[COL_SEASON] == season) & (frame[COL_WEEK] < week))]


def sample(weekly, stat, seasons, cap, first, last, seed):
    spec = get_stat(stat)
    rng = np.random.default_rng(seed)
    out = []
    for s in seasons:
        pool_s = weekly[(weekly[COL_SEASON] == s) & weekly[COL_WEEK].between(first, last)
                        & weekly[COL_POSITION].astype(str).str.upper().isin(spec.positions)]
        if "games" in pool_s.columns:
            pool_s = pool_s[pd.to_numeric(pool_s["games"], errors="coerce").fillna(1) >= 1]
        # Eligibility must use PREGAME information only: a player is sampled when
        # his median volume over his previous 4 played games marks a role a prop
        # would plausibly be posted for. (Selecting on the target game's own
        # volume conditions on the outcome and biases every model low.)
        thr = {"attempts": 20, "carries": 8, "targets": 3}.get(STAT_PLAN[stat][0][0], 1)
        allw = weekly[weekly[COL_POSITION].astype(str).str.upper().isin(spec.positions)].copy()
        if "games" in allw.columns:
            allw = allw[pd.to_numeric(allw["games"], errors="coerce").fillna(1) >= 1]
        allw = allw.sort_values(["player_id", COL_SEASON, COL_WEEK])
        allw["_opp"] = opportunities(allw, stat)
        allw["_pre"] = allw.groupby("player_id")["_opp"].transform(
            lambda x: x.shift(1).rolling(4, min_periods=3).median())
        elig = allw.loc[allw["_pre"] >= thr, ["player_id", COL_SEASON, COL_WEEK]]
        ekeys = set(map(tuple, elig.astype({COL_SEASON: int, COL_WEEK: int}).values.tolist()))
        mask = [(str(r["player_id"]), int(r[COL_SEASON]), int(r[COL_WEEK])) in ekeys for _, r in pool_s.iterrows()]
        pool_s = pool_s[mask]
        for wk in range(first, last + 1):
            pool = pool_s[pool_s[COL_WEEK] == wk]
            if pool.empty:
                continue
            idx = rng.choice(pool.index.to_list(), size=min(cap, len(pool)), replace=False)
            for i in idx:
                r = pool.loc[i]
                out.append((str(r["player_id"]), int(s), int(wk), str(r.get("opponent_team")),
                            str(r.get("recent_team") or r.get("team") or "")))
    return out


def _pit_discrete(dist, actual, rng) -> float:
    a = int(round(actual))
    lo = D.cdf_int(dist, a - 1)
    hi = D.cdf_int(dist, a)
    return float(lo + rng.random() * (hi - lo))


def evaluate(weekly, seasons, cfg, weights, cap, first, last, seed):
    rng = np.random.default_rng(seed)
    recs = []
    for stat in STATS:
        spec = get_stat(stat)
        tw = _allowed_per_team_week(weekly, spec)
        rv = weekly.apply(lambda r: _stat_value(r, spec), axis=1)
        pos_mask = weekly[COL_POSITION].astype(str).str.upper().isin(spec.positions)
        ctx_memo, rate_memo, prior_memo = {}, {}, {}
        rows = sample(weekly, stat, seasons, cap, first, last, seed)
        print(f"[eval] {stat}: {len(rows)} sampled rows", flush=True)
        for pid, S, W, opp, team in rows:
            key = (S, W)
            if key not in ctx_memo:
                prior = before(weekly, S, W)
                ctx_memo[key] = build_context(prior, stat, spec.positions)
                sub = tw[(tw[COL_SEASON] < S) | ((tw[COL_SEASON] == S) & (tw[COL_WEEK] < W))]
                rate_memo[key] = team_week_rates(sub, window=8, min_games=3, shrink_games=weights.opp_shrink)
                pm = pos_mask & ((weekly[COL_SEASON] < S) | ((weekly[COL_SEASON] == S) & (weekly[COL_WEEK] < W)))
                pv = rv[pm].dropna().astype(float)
                prior_memo[key] = float(pv.mean()) if len(pv) else None
            hist_frame = before(weekly, S, W)
            target = weekly[(weekly["player_id"] == pid) & (weekly[COL_SEASON] == S) & (weekly[COL_WEEK] == W)]
            if target.empty:
                continue
            actual = _stat_value(target.iloc[0], spec)
            if stat == "tds":
                actual = sum(float(target.iloc[0][c]) for c in spec.columns if not pd.isna(target.iloc[0].get(c)))
            if actual is None or (isinstance(actual, float) and math.isnan(actual)):
                continue
            seasons_h = [S - 1, S]
            h8 = fetch_player_history(pid, spec, n_games=8, seasons=seasons_h, fetcher=lambda _: hist_frame)
            if h8.games.empty or h8.n_games < 3:
                continue
            rates = rate_memo[key]
            orow = rates[rates["team"] == opp.upper()] if not rates.empty else rates
            opp_f = {"factor": float(orow.iloc[0]["ratio"]), "available": True} if len(orow) else {"factor": 1.0}
            role = resolve_role([], h8.player_name, team, h8.position)
            v3 = project(h8, opp_f, script_adjustment("X", "Y", None), weights,
                         position_prior=prior_memo[key], role_info=role)
            prow = player_rows(weekly, pid, 24, before=(S, W))
            h16 = fetch_player_history(pid, spec, n_games=cfg.history_games, seasons=seasons_h,
                                       fetcher=lambda _: hist_frame)
            v4 = project_v4(h16, prow.tail(cfg.history_games), ctx_memo[key], cfg, opponent=opp, role_info=role)
            if v3.projection is None or v4.projection.projection is None:
                continue
            vals = h8.games["value"].to_numpy(dtype=float)
            last5 = float(np.mean(vals[-5:]))
            w8 = float(np.average(vals[-8:], weights=recency_weights(len(vals[-8:]), weights.halflife)))
            proxy = math.floor(last5) + 0.5
            dist = v4.v4["dist"]
            p4 = D.line_probabilities(dist, proxy)
            p3_over = 1.0 - _normal_cdf(proxy, v3.projection, max(v3.pred_sd or 0.01, 0.01))
            rec = {
                "stat": stat, "player_id": pid, "season": S, "week": W, "game_key": f"{S}-{W}",
                "position": h8.position, "actual": float(actual),
                "v3": float(v3.projection), "v4": float(v4.projection.projection),
                "last5": last5, "w8": w8,
                "v3_cov68": bool(v3.low <= actual <= v3.high),
                "v4_cov68": bool(v4.projection.low <= actual <= v4.projection.high),
                "v4_cov50": bool(v4.projection.p25 <= actual <= v4.projection.p75),
                "v4_cov80": bool(v4.projection.p10 <= actual <= v4.projection.p90),
                "v3_cov50": bool(abs(actual - v3.projection) <= 0.674 * (v3.pred_sd or 0)),
                "v3_cov80": bool(abs(actual - v3.projection) <= 1.2816 * (v3.pred_sd or 0)),
                "v4_pit": _pit_discrete(dist, actual, rng),
                "v3_pit": _normal_cdf(actual, v3.projection, max(v3.pred_sd or 0.01, 0.01)),
                "proxy_line": proxy, "proxy_over": 1.0 if actual > proxy else 0.0,
                "v3_p_over": p3_over, "v4_p_over": p4["over"] / max(p4["over"] + p4["under"], 1e-9),
                "v4_sd": float(v4.projection.pred_sd), "v3_sd": float(v3.pred_sd or 0),
            }
            for name, over in ABLATIONS.items():
                c2 = replace(cfg, **over)
                r2 = project_v4(h16, prow.tail(c2.history_games), ctx_memo[key], c2, opponent=opp, role_info=role)
                rec[name] = None if r2.projection.projection is None else float(r2.projection.projection)
            recs.append(rec)
    return pd.DataFrame(recs)


def _m(err):
    err = np.asarray(err, dtype=float)
    return {"mae": float(np.mean(np.abs(err))), "rmse": float(math.sqrt(np.mean(err ** 2))), "bias": float(np.mean(err))}


def _boot_ci(d, a, b, n_boot=400, seed=7):
    """95% player-cluster bootstrap CI for MAE(a) - MAE(b)."""
    groups = [g for _, g in d.groupby("player_id")]
    if len(groups) < 5:
        return [None, None]
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(n_boot):
        s = pd.concat([groups[i] for i in rng.integers(0, len(groups), len(groups))])
        out.append((s[a] - s["actual"]).abs().mean() - (s[b] - s["actual"]).abs().mean())
    lo, hi = np.percentile(out, [2.5, 97.5])
    return [float(lo), float(hi)]


def _brier(p, y):
    p = np.clip(np.asarray(p, float), 1e-6, 1 - 1e-6)
    y = np.asarray(y, float)
    return float(np.mean((p - y) ** 2)), float(-np.mean(y * np.log(p) + (1 - y) * np.log(1 - p)))


def summarize(df: pd.DataFrame) -> dict:
    out = {}
    for stat, d in df.groupby("stat", sort=False):
        block = {"n": int(len(d))}
        for col in ["v3", "v4", "last5", "w8"] + list(ABLATIONS):
            dd = d.dropna(subset=[col])
            block[col] = {**_m(dd[col] - dd["actual"]),
                          "corr": float(np.corrcoef(dd[col], dd["actual"])[0, 1]) if len(dd) > 2 else None,
                          "n": int(len(dd))}
        block["delta_mae_v4_vs_v3_ci"] = _boot_ci(d, "v4", "v3")
        block["delta_mae_v4_vs_w8_ci"] = _boot_ci(d, "v4", "w8")
        for v in ("v3", "v4"):
            block[f"{v}_coverage"] = {k: float(d[f"{v}_{k}"].mean()) for k in ("cov50", "cov68", "cov80")}
            hist, _ = np.histogram(d[f"{v}_pit"], bins=10, range=(0, 1))
            block[f"{v}_pit_deciles"] = [round(float(x) / len(d), 3) for x in hist]
            br, ll = _brier(d[f"{v}_p_over"], d["proxy_over"])
            block[f"{v}_proxy_line"] = {"brier": br, "logloss": ll,
                                        "mean_p_over": float(d[f"{v}_p_over"].mean())}
        block["proxy_over_rate"] = float(d["proxy_over"].mean())
        out[stat] = block
    return out


def fit_shrinkage(weekly: pd.DataFrame, seasons: list[int]) -> dict:
    """Method-of-moments empirical-Bayes pseudo-count k = sigma^2 / tau^2 per stat.

    Unit = player-season; observed rate r_i = sum y / sum n over N_i opps.
    Var(r_i) ~= tau^2 + sigma^2 / N_i  =>  tau^2 = Var(r) - mean(sigma^2/N).
    """
    out = {}
    w = weekly[weekly[COL_SEASON].isin(seasons)]
    for stat, (_, _, kind) in STAT_PLAN.items():
        if kind == "volume":
            continue
        spec = get_stat(stat)
        for pos in spec.positions if stat in ("tds", "receiving_yards", "receptions") else spec.positions[:1]:
            rows = w[w[COL_POSITION].astype(str).str.upper() == pos]
            n = opportunities(rows, stat)
            y = successes(rows, stat)
            g = pd.DataFrame({"pid": rows["player_id"], "s": rows[COL_SEASON], "n": n, "y": y})
            agg = g.groupby(["pid", "s"]).agg(n=("n", "sum"), y=("y", "sum"))
            agg = agg[agg["n"] >= {"attempts": 150, "carries": 60, "targets": 30}.get(STAT_PLAN[stat][0][0], 30)]
            if len(agg) < 15:
                continue
            r = agg["y"] / agg["n"]
            mu = float(agg["y"].sum() / agg["n"].sum())
            if kind == "yards":
                pr = rows.assign(_n=n, _y=y)
                own = pr.groupby(["player_id", COL_SEASON]).apply(
                    lambda t: ((t["_y"] - t["_n"] * (t["_y"].sum() / max(t["_n"].sum(), 1))) ** 2).sum() / max(t["_n"].sum(), 1),
                    include_groups=False)
                sigma2 = float(own.median())
            else:
                sigma2 = mu * (1 - mu)
            tau2 = float(np.var(r, ddof=1) - np.mean(sigma2 / agg["n"]))
            out[f"{stat}:{pos}"] = {"n_units": int(len(agg)), "mu": mu, "sigma2": sigma2,
                                    "tau2": tau2, "k": (sigma2 / tau2) if tau2 > 0 else None}
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cache-dir", default="cache")
    ap.add_argument("--seasons", nargs="+", type=int, required=True)
    ap.add_argument("--per-week-cap", type=int, default=12)
    ap.add_argument("--first-week", type=int, default=3)
    ap.add_argument("--last-week", type=int, default=18)
    ap.add_argument("--seed", type=int, default=17)
    ap.add_argument("--stats", nargs="*")
    ap.add_argument("--v4-config", help="JSON V4 config overrides")
    ap.add_argument("--fit", action="store_true", help="also print method-of-moments shrinkage on these seasons")
    ap.add_argument("--out")
    args = ap.parse_args(argv)

    global STATS
    if args.stats:
        STATS = args.stats
    weekly = load_frames(args.cache_dir)
    from propmodel.v4.config import load_config
    cfg = load_config(json.loads(Path(args.v4_config).read_text()) if args.v4_config else None)
    if args.fit:
        print(json.dumps(fit_shrinkage(weekly, args.seasons), indent=1))
    df = evaluate(weekly, args.seasons, cfg, ModelWeights(), args.per_week_cap,
                  args.first_week, args.last_week, args.seed)
    if df.empty:
        print("no rows")
        return 1
    summary = summarize(df)
    for stat, b in summary.items():
        print(f"\n== {stat} n={b['n']}")
        for col in ["v3", "v4", "last5", "w8"] + list(ABLATIONS):
            m = b[col]
            print(f"  {col:<20} MAE {m['mae']:8.3f}  RMSE {m['rmse']:8.3f}  bias {m['bias']:+7.3f}  r {m['corr']:.3f}")
        print(f"  dMAE v4-v3 CI {b['delta_mae_v4_vs_v3_ci']}  v4-w8 CI {b['delta_mae_v4_vs_w8_ci']}")
        print(f"  coverage v3 {b['v3_coverage']}  v4 {b['v4_coverage']}")
        print(f"  PIT v3 {b['v3_pit_deciles']}\n  PIT v4 {b['v4_pit_deciles']}")
        print(f"  proxy-line over-rate {b['proxy_over_rate']:.3f}  v3 {b['v3_proxy_line']}  v4 {b['v4_proxy_line']}")
    if args.out:
        d = Path(args.out)
        d.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        tag = "-".join(map(str, args.seasons))
        df.to_csv(d / f"v4_rows_{tag}_{stamp}.csv", index=False)
        (d / f"v4_summary_{tag}_{stamp}.json").write_text(json.dumps(
            {"seasons": args.seasons, "config": cfg.to_dict(), "config_hash": cfg.config_hash(),
             "summary": summary}, indent=1, default=str))
        print(f"\nwrote {d}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
