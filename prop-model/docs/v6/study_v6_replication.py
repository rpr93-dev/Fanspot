"""Reproducible empirical study behind docs/v6/01-RESEARCH-REPORT.md §4.

Runs on the repository's cached nflverse weekly frame
(``prop-model/cache/5db0d5f7aa7a296515f128f9.pkl``) and answers four questions:

  A. Is opportunity (volume) more predictable than efficiency? Out-of-sample
     one-step R^2 against a season-to-date-mean baseline, for three candidates
     that use the same rows: volume-only, efficiency-only, and the product.
  B. How should passing-yard error be attributed to attempts vs efficiency?
     Two decompositions: the V5 log-ratio variance split, and a unit-consistent
     yard decomposition with counterfactual MAEs.
  C. What shape are the outcome distributions? Skew, zero mass, negative mass,
     median/mean, and residual skew after conditioning on the last-3 mean.
  D. How many usable player-games exist per stat?

Outputs JSON to stdout and to ``study_out.json`` next to the CWD.

Usage
-----
    cd prop-model
    python docs/v6/study_v6_replication.py

Requires pandas + numpy only (no nflverse package: it reads the cache).

Notes
-----
* The identity ``mean(v) * (sum(y)/sum(v)) == mean(y)`` means the "compound"
  candidate and the "direct k-game mean" are the same forecast; the script
  asserts this rather than printing two identical MAE columns.
* The log-ratio decomposition (B_log_ratio) is included only to show why V5's
  68 %/27 % split does not reproduce under matched windows.
* Rows: regular season only, 2023-2026 in the cached frame. 2026 weeks 6-13
  are development data; these results are descriptive, not a holdout.
"""
from __future__ import annotations

import json
import numpy as np
import pandas as pd

FRAME = "cache/5db0d5f7aa7a296515f128f9.pkl"


def load() -> pd.DataFrame:
    df = pd.read_pickle(FRAME)
    df = df[df["season_type"] == "REG"].copy()
    return df


def series(df: pd.DataFrame, pos, stat_col: str, vol_col: str, min_vol: float) -> pd.DataFrame:
    d = df[df.position.isin(pos)].copy()
    d["vol"] = pd.to_numeric(d[vol_col], errors="coerce").fillna(0)
    d["y"] = pd.to_numeric(d[stat_col], errors="coerce").fillna(0)
    d = d[d.vol >= min_vol]
    d = d.sort_values(["player_id", "season", "week"]).drop_duplicates(
        subset=["player_id", "season", "week"], keep="last")
    return d


def one_step(df, pos, stat_col, vol_col, min_vol, k: int = 3):
    """Out-of-sample one-step forecasts on identical rows.

    vol_only : mean(volume over k) * player's expanding mean efficiency
    eff_only : player's expanding mean volume * efficiency over k
    both     : mean(volume over k) * (sum(y over k) / sum(volume over k))
    baseline : player's expanding season-to-date mean of y
    direct_k : mean(y over k)  -- algebraically identical to `both`
    """
    d = series(df, pos, stat_col, vol_col, min_vol)
    rows = []
    for _, g in d.groupby("player_id", sort=False):
        v = g["vol"].to_numpy(float)
        y = g["y"].to_numpy(float)
        seas = g["season"].to_numpy()
        for i in range(k, len(g)):
            same = seas[:i] == seas[i]
            if same.sum() < 3:                      # need a same-season baseline
                continue
            vk, yk = v[i - k:i], y[i - k:i]
            v_all, y_all = v[:i], y[:i]
            e_bar = y_all.sum() / v_all.sum() if v_all.sum() > 0 else 0.0
            v_bar = v_all.mean()
            vh = vk.mean()
            eh = yk.sum() / vk.sum() if vk.sum() > 0 else 0.0
            rows.append((y[i], vh * e_bar, v_bar * eh, vh * eh, y_all.mean(), yk.mean()))
    a = np.asarray(rows)
    y = a[:, 0]
    mse = lambda p: float(np.mean((p - y) ** 2))          # noqa: E731
    mae = lambda p: float(np.mean(np.abs(p - y)))         # noqa: E731
    base = mse(a[:, 4])
    r2 = lambda p: round(1 - mse(p) / base, 4)            # noqa: E731
    out = {
        "n": int(len(y)),
        "r2_vol_only": r2(a[:, 1]), "r2_eff_only": r2(a[:, 2]), "r2_both": r2(a[:, 3]),
        "mae_vol_only": round(mae(a[:, 1]), 2),
        "mae_eff_only": round(mae(a[:, 2]), 2),
        "mae_both": round(mae(a[:, 3]), 2),
        "mae_baseline": round(mae(a[:, 4]), 2),
        "mae_direct_k": round(mae(a[:, 5]), 2),
        "mean_y": round(float(y.mean()), 2),
        "sd_y": round(float(y.std()), 2),
    }
    # The identity, asserted rather than assumed.
    assert abs(out["mae_both"] - out["mae_direct_k"]) < 1e-9, out
    return out


def passing_decomposition(df, k=4, vol_k=None, eff_k=None):
    """Yard decomposition of passing error, with counterfactual MAEs."""
    vol_k = vol_k or k
    eff_k = eff_k or k
    d = series(df, ["QB"], "passing_yards", "attempts", 10)
    rows = []
    for _, g in d.groupby("player_id", sort=False):
        A = g["vol"].to_numpy(float)
        Y = g["y"].to_numpy(float)
        S = g["season"].to_numpy()
        start = max(vol_k, eff_k)
        for i in range(start, len(g)):
            if (S[:i] == S[i]).sum() < 4:
                continue
            ah = A[i - vol_k:i].mean()
            eh = Y[i - eff_k:i].sum() / A[i - eff_k:i].sum()
            rows.append((A[i], Y[i], ah, eh))
    c = np.asarray(rows)
    a_t, y_t, a_h, e_h = c.T
    keep = a_t > 0
    a_t, y_t, a_h, e_h = a_t[keep], y_t[keep], a_h[keep], e_h[keep]
    e_t = y_t / a_t
    p = a_h * e_h
    err = p - y_t
    d_att = (a_h - a_t) * e_t        # volume effect, with realised efficiency
    d_eff = a_t * (e_h - e_t)        # efficiency effect, with realised volume
    inter = err - d_att - d_eff
    V = float(np.var(err))
    out = {
        "n": int(len(err)),
        "mae": round(float(np.abs(err).mean()), 2),
        "bias": round(float(err.mean()), 2),
        "mae_perfect_efficiency": round(float(np.abs(d_att).mean()), 2),
        "mae_perfect_volume": round(float(np.abs(d_eff).mean()), 2),
        "var_share_attempts": round(float(np.var(d_att) / V), 4),
        "var_share_efficiency": round(float(np.var(d_eff) / V), 4),
        "var_share_interaction": round(float(np.var(inter) / V), 4),
        "var_share_covariances": round(float(
            (2 * np.cov(d_att, d_eff)[0, 1]
             + 2 * np.cov(d_att, inter)[0, 1]
             + 2 * np.cov(d_eff, inter)[0, 1]) / V), 4),
    }
    # log-ratio version (the one V5 reported)
    m = (y_t > 0) & (p > 0)
    lr = np.log(p[m] / y_t[m])
    la = np.log(a_h[m] / a_t[m])
    le = np.log(e_h[m] / e_t[m])
    out["log_ratio"] = {
        "n": int(m.sum()),
        "var_attempts": round(float(np.var(la) / np.var(lr)), 3),
        "var_ypa": round(float(np.var(le) / np.var(lr)), 3),
        "two_cov": round(float(2 * np.cov(la, le)[0, 1] / np.var(lr)), 3),
    }
    return out


def shape(df, pos, stat_col, vol_col, min_vol):
    y = series(df, pos, stat_col, vol_col, min_vol)["y"].to_numpy(float)
    return {
        "n": int(len(y)), "mean": round(float(y.mean()), 2),
        "sd": round(float(y.std()), 2), "skew": round(float(pd.Series(y).skew()), 3),
        "zero_share": round(float((y == 0).mean()), 4),
        "neg_share": round(float((y < 0).mean()), 4),
        "median_over_mean": round(float(np.median(y) / y.mean()), 3),
    }


def resid_skew(df, pos, stat_col, vol_col, min_vol, k=3):
    d = series(df, pos, stat_col, vol_col, min_vol)
    out = []
    for _, g in d.groupby("player_id", sort=False):
        y = g["y"].to_numpy(float)
        for i in range(k, len(g)):
            out.append(y[i] - y[i - k:i].mean())
    r = np.asarray(out)
    return {"n": int(len(r)), "resid_skew": round(float(pd.Series(r).skew()), 3),
            "resid_sd": round(float(r.std()), 2)}


def main() -> dict:
    df = load()
    out = {"meta": {"rows": int(len(df)),
                    "season_min": int(df.season.min()),
                    "season_max": int(df.season.max())}}

    out["D_counts"] = {
        "qb_att_ge10": int(len(series(df, ["QB"], "passing_yards", "attempts", 10))),
        "rb_car_ge5": int(len(series(df, ["RB", "FB"], "rushing_yards", "carries", 5))),
        "wrte_tgt_ge3": int(len(series(df, ["WR", "TE"], "receiving_yards", "targets", 3))),
        "any_rec_ge1tgt": int(len(series(df, ["WR", "TE", "RB", "FB"], "receptions", "targets", 1))),
    }

    out["A_volume_vs_efficiency"] = {
        "passing_yards": one_step(df, ["QB"], "passing_yards", "attempts", 10),
        "rushing_yards": one_step(df, ["RB", "FB"], "rushing_yards", "carries", 5),
        "receiving_yards": one_step(df, ["WR", "TE"], "receiving_yards", "targets", 3),
        "receptions": one_step(df, ["WR", "TE", "RB", "FB"], "receptions", "targets", 1),
        "passing_attempts": one_step(df, ["QB"], "attempts", "attempts", 10),
    }

    out["B_matched_windows"] = passing_decomposition(df, k=4)
    out["B_v5_windows"] = passing_decomposition(df, vol_k=8, eff_k=16)

    out["C_shape"] = {
        "passing_yards": shape(df, ["QB"], "passing_yards", "attempts", 10),
        "rushing_yards": shape(df, ["RB", "FB"], "rushing_yards", "carries", 5),
        "receiving_yards": shape(df, ["WR", "TE"], "receiving_yards", "targets", 3),
        "receptions": shape(df, ["WR", "TE"], "receptions", "targets", 1),
        "passing_tds": shape(df, ["QB"], "passing_tds", "attempts", 10),
    }
    out["C_resid_skew"] = {
        "passing_yards": resid_skew(df, ["QB"], "passing_yards", "attempts", 10),
        "rushing_yards": resid_skew(df, ["RB", "FB"], "rushing_yards", "carries", 5),
        "receiving_yards": resid_skew(df, ["WR", "TE"], "receiving_yards", "targets", 3),
    }
    return out


if __name__ == "__main__":
    result = main()
    print(json.dumps(result, indent=1))
    with open("study_out.json", "w", encoding="utf-8") as fh:
        json.dump(result, fh, indent=1)
