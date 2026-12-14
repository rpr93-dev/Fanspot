#!/usr/bin/env python
"""Fit + score the minutes variants (research, tuning season only).

Protocol (fixed before looking at results):
  train = 2024-25 (all dates) + 2025-26 dates before SPLIT
  score = 2025-26 regular-season dates from SPLIT on, played rows only
          (DK voids a player who does not play, so minutes | played is the target)
Every variant is scored on the identical rows. The frozen nba-v3 coefficients
are refit on train + score (all of 2024-25 and 2025-26) once a variant is picked.

    .venv/bin/python research/nba_minutes/fit.py --ds cache/nba/minutes_ds_tune.pkl [--freeze VARIANT]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT))

from propmodel.nba.minutes import minutes_design  # noqa: E402

SPLIT = pd.Timestamp("2026-01-15")

RECENCY = ["ew3", "last1", "mean3", "mean5", "mean10", "season_avg", "prev_avg", "early_season",
           "starter_last", "starter_share5", "dnp_cd10", "dnp_other10", "first_back", "back_1_3"]
SCHED = ["team_b2b", "opp_b2b", "b2b_x_scale", "big_spread", "big_spread_x_scale", "no_spread"]
REDIST = ["no_report", "vac", "ret", "vac_x_scale", "ret_x_scale", "vac_start_x_bench"]
SIMIL = ["vac_same", "ret_same", "vac_same_x_scale"]
OWN = ["own_questionable", "own_probable", "own_available", "own_doubtful"]

VARIANTS = {
    "M2_recency": RECENCY,
    "M3_recency+sched": RECENCY + SCHED,
    "M4_recency+redist": RECENCY + REDIST,
    "M5_recency+redist+simil": RECENCY + REDIST + SIMIL,
    "M6_recency+own": RECENCY + OWN,
    "M7_all": RECENCY + SCHED + REDIST + SIMIL + OWN,
}


def design(ds: pd.DataFrame, prefix: str = "rep_") -> pd.DataFrame:
    recs = []
    for r in ds.to_dict("records"):
        f = dict(r)
        for k in ("vac", "ret", "vac_same", "ret_same", "vac_start"):
            f[k] = r.get(prefix + k)
        if prefix == "orc_":
            f["has_report"] = True
            f["own_status"] = ""
        recs.append(minutes_design(f))
    return pd.DataFrame(recs, index=ds.index)


def ols(X: pd.DataFrame, y: np.ndarray, ridge: float = 1e-3) -> dict:
    A = np.column_stack([np.ones(len(X)), X.to_numpy(dtype=float)])
    lam = ridge * np.eye(A.shape[1])
    lam[0, 0] = 0
    beta = np.linalg.solve(A.T @ A + lam, A.T @ y)
    return {"const": float(beta[0]), **{c: float(b) for c, b in zip(X.columns, beta[1:])}}


def predict(X: pd.DataFrame, coef: dict) -> np.ndarray:
    m = coef["const"] + sum(coef[c] * X[c].to_numpy(dtype=float) for c in coef if c != "const")
    return np.clip(m, 0.5, 44.0)


def metrics(pred, act, mask=None) -> dict:
    e = np.asarray(pred) - np.asarray(act)
    if mask is not None:
        e = e[np.asarray(mask)]
    return {"n": int(len(e)), "mae": round(float(np.abs(e).mean()), 3), "rmse": round(float(np.sqrt((e ** 2).mean())), 3),
            "bias": round(float(e.mean()), 3)}


def boot_diff(a, b, act, groups, n=1000, seed=1) -> tuple[float, float, float]:
    """MAE(a) - MAE(b) with a date-clustered bootstrap 95% CI."""
    da = np.abs(np.asarray(a) - act) - np.abs(np.asarray(b) - act)
    g = pd.Series(da).groupby(np.asarray(groups)).agg(["sum", "count"])
    s, c = g["sum"].to_numpy(), g["count"].to_numpy()
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, len(s), size=(n, len(s)))
    bs = s[idx].sum(1) / c[idx].sum(1)
    return float(da.mean()), float(np.quantile(bs, 0.025)), float(np.quantile(bs, 0.975))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ds", required=True)
    ap.add_argument("--freeze")
    ap.add_argument("--out")
    a = ap.parse_args()
    ds = pd.read_pickle(a.ds)
    ds = ds[ds["season"].isin([2025, 2026])].reset_index(drop=True)
    X = design(ds)
    Xo = design(ds, "orc_")
    y = ds["minutes"].to_numpy(dtype=float)
    played = ds["played"].to_numpy(dtype=bool)
    train = played & ((ds["season"] == 2025) | (ds["date"] < SPLIT)).to_numpy()
    score = played & (ds["season"] == 2026).to_numpy() & (ds["date"] >= SPLIT).to_numpy()
    act = y[score]
    groups = ds.loc[score, "date"].to_numpy()
    preds = {
        "M0_v2": ds["min_nbav2"].to_numpy(dtype=float),
        "M0_v1": ds["min_nbav1"].to_numpy(dtype=float),
        # two-stage: v2 minutes with the DNP-CD trim undone (= minutes | plays)
        "M1_v2_no_dnp_trim": ds["min_nbav2"].to_numpy(dtype=float) / (1 - 0.5 * ds["dnp_cd10"].fillna(0).to_numpy()),
    }
    coefs = {}
    for name, cols in VARIANTS.items():
        c = ols(X.loc[train, cols], y[train])
        coefs[name] = c
        preds[name] = predict(X[cols], c)
    # oracle: same columns as M7 but teammate-out from the game's own box score (LEAKY upper bound)
    oc = VARIANTS["M7_all"]
    c = ols(Xo.loc[train, oc], y[train])
    preds["ORACLE_M7_actual_absences"] = predict(Xo[oc], c)
    # gradient boosting on the M7 columns (one config, no tuning)
    try:
        import lightgbm as lgb
        mdl = lgb.LGBMRegressor(n_estimators=400, learning_rate=0.03, num_leaves=31, min_child_samples=50,
                                subsample=0.8, subsample_freq=1, colsample_bytree=0.8, verbose=-1, random_state=0)
        mdl.fit(X.loc[train, oc], y[train])
        preds["M8_lgbm_all"] = np.clip(mdl.predict(X[oc]), 0.5, 44.0)
    except ImportError:
        pass
    vac_mask = (X.loc[score, "vac"] >= 10).to_numpy()
    rep_mask = (X.loc[score, "no_report"] == 0).to_numpy()
    spread_mask = (X.loc[score, "big_spread"] > 0).to_numpy()
    res = {}
    for k, p in preds.items():
        ps = p[score]
        d, lo, hi = boot_diff(ps, preds["M0_v2"][score], act, groups)
        res[k] = {**metrics(ps, act), "vs_v2": [round(d, 3), round(lo, 3), round(hi, 3)],
                  "mae_vac10": metrics(ps, act, vac_mask)["mae"], "mae_bigspread": metrics(ps, act, spread_mask)["mae"]}
    print(f"score rows {score.sum()} ({len(np.unique(groups))} dates), with report {rep_mask.mean():.3f}, vac>=10 {vac_mask.sum()}")
    print(pd.DataFrame(res).T.to_string())
    # Stage 1 of the two-stage idea: P(plays) on ALL listed rows (diagnostic:
    # DK voids non-players, so this does not move a settled prop's EV).
    from sklearn.linear_model import LogisticRegression
    pcols = ["dnp_cd10", "dnp_other10", "ew3", "no_report"] + OWN
    alltrain = ((ds["season"] == 2025) | (ds["date"] < SPLIT)).to_numpy()
    allscore = ((ds["season"] == 2026) & (ds["date"] >= SPLIT)).to_numpy()
    yp = played.astype(float)
    clf = LogisticRegression(max_iter=2000, C=10.0).fit(X.loc[alltrain, pcols], yp[alltrain])
    pp = np.clip(clf.predict_proba(X.loc[allscore, pcols])[:, 1], 1e-4, 1 - 1e-4)
    base = np.clip(1 - X.loc[allscore, "dnp_cd10"].to_numpy() - X.loc[allscore, "dnp_other10"].to_numpy(), 0.02, 0.98)
    ll = lambda p, t: float(-(t * np.log(p) + (1 - t) * np.log(1 - p)).mean())  # noqa: E731
    t = yp[allscore]
    print(f"P(plays) on {allscore.sum()} listed rows (played {t.mean():.3f}): logloss baseline(last-10 rate) "
          f"{ll(base, t):.4f}  logistic+report {ll(pp, t):.4f}")
    if len(ds["own_status"].dropna()):
        tab = ds.loc[alltrain & ds["has_report"].to_numpy()].groupby(ds["own_status"].fillna(""))["played"].agg(["mean", "count"])
        print("P(played | own report status), train rows:\n", tab.to_string())
    if a.freeze:
        cols = VARIANTS[a.freeze]
        both = played & ds["season"].isin([2025, 2026]).to_numpy()
        c = ols(X.loc[both, cols], y[both])
        print("FROZEN", a.freeze, json.dumps({k: round(v, 6) for k, v in c.items()}, indent=1))
    if a.out:
        out = ds.loc[score, ["date", "game_id", "pid", "minutes"]].copy()
        for k, p in preds.items():
            out[k] = p[score]
        out.to_pickle(a.out)
        Path(a.out).with_suffix(".coef.json").write_text(json.dumps(coefs, indent=1))


if __name__ == "__main__":
    main()
