#!/usr/bin/env python
"""Opt-in V6 feature study (2026-12): carry-share vacated, FTN charting,
kickoff weather, closing spread/total. Results: docs/v6/FEATURES_2026-12.md.

Protocol (same as the teammate-out study in docs/EDGE_RESEARCH_2026-12.md):
train 2016-21, conformal 2022, score 2023-24; the per-stat point model is the
one frozen in docs/v6/results/validate.json; identical rows; ΔMAE = variant −
default with a paired game-clustered 95 % bootstrap CI (evaluate.paired_cluster_ci,
1000 resamples). Bias = mean(actual − prediction) (positive = under-projected).
2025 and 2026 are never read for scoring.

Secondary protocol "ftn" (FTN starts in 2022, so the main protocol trains on
zero FTN rows): train 2016-23, score 2024, MAE only (no conformal claim).

    python docs/v6/study_features_2026_12.py tables     # build + cache the feature tables
    python docs/v6/study_features_2026_12.py run        # fit every variant, write results JSON

Run with nice and OMP_NUM_THREADS=4 on the shared server.
"""

from __future__ import annotations

import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(HERE))

from propmodel.v6.config import EXTRA_FEATURES, INITIAL_FEATURES, V6Config  # noqa: E402
from propmodel.v6.evaluate import paired_cluster_ci  # noqa: E402
from train_v6 import load_table, score, split, stat_frame  # noqa: E402
from propmodel.v6.models import StatModel  # noqa: E402

OUT = HERE / "docs" / "v6" / "results" / "features_2026_12"
DEFAULT = V6Config()
ALL_ON = V6Config(vacated_source="injury_report", carry_vacated_source="injury_report", ftn_features=True,
                  weather_features=True, market_features=True)
VALIDATION = json.loads((HERE / "docs" / "v6" / "results" / "validate.json").read_text())
E = EXTRA_FEATURES

# name -> (target vacated fix on?, extra features appended to the 39)
VARIANTS = {
    "V0_vacfix": (True, ()),
    "C1_carry_adj": (False, ("carry_share_vacated_adj",)),
    "C2_carry_adj_freed": (False, E["carry_vacated"]),
    "C2+V0": (True, E["carry_vacated"]),
    "F_ftn": (False, E["ftn"]),
    "W_weather": (False, E["weather"]),
    "W2_wind_only": (False, ("wind_mph", "is_indoor", "wind_16_25", "wind_25_plus")),
    "M_market": (False, E["market"]),
    "M2_implied_total": (False, ("team_implied_total",)),
    "ALL": (True, E["carry_vacated"] + E["ftn"] + E["weather"] + E["market"]),
    # Added AFTER seeing the results above (post-hoc selection on 2023-24): the
    # blocks that can be served live today (no weather forecast feed; FTN ~0).
    "REC_V0+C2+M": (True, E["carry_vacated"] + E["market"]),
}
SECONDARY = ("F_ftn", "ALL")


def tables() -> pd.DataFrame:
    t0 = load_table(DEFAULT)
    ta = load_table(ALL_ON)
    key = ["player_id", "game_id"]
    # the 4 efficiency/opponent features are formed per stat in matrix() from these columns
    cols = [c for c in t0.columns if c in INITIAL_FEATURES or c.startswith(("_effnum_", "_effden_", "_opp_"))]
    j = t0[key + cols].merge(ta[key + cols], on=key, suffixes=("", "_a"))
    assert len(j) == len(t0) == len(ta), (len(j), len(t0), len(ta))
    for f in cols:
        if f == "target_share_vacated_adj":
            continue
        a, b = j[f].to_numpy(float), j[f + "_a"].to_numpy(float)
        assert np.array_equal(a, b, equal_nan=True), f"{f} differs between default and all-on tables"
    ta = ta.merge(t0[key + ["target_share_vacated_adj"]].rename(columns={"target_share_vacated_adj": "_tsva_default"}),
                  on=key, how="left")
    return ta


def frame(ta: pd.DataFrame, stat: str, vacfix: bool, extras: tuple) -> pd.DataFrame:
    t = ta.assign(_tsva_fixed=ta["target_share_vacated_adj"])
    if not vacfix:
        t["target_share_vacated_adj"] = t["_tsva_default"]
    return stat_frame(t, stat, ALL_ON)   # eligibility uses only the default volume features


def affected(df: pd.DataFrame, name: str) -> pd.Series:
    vac = (df["_tsva_fixed"] - df["_tsva_default"]).abs() > 1e-9
    car = df["carry_vacated_freed"] > 0
    if name == "V0_vacfix":
        return vac
    if name.startswith("C"):
        return car if "+V0" not in name else (car | vac)
    if name.startswith("W"):
        return (df["wind_mph"] >= 16) | (df["precip"] == 1)
    if name.startswith("M"):
        return (df["team_implied_total"] <= 18.5) | (df["team_implied_total"] >= 26.5)
    if name in ("ALL", "REC_V0+C2+M"):
        return car | vac
    return pd.Series(True, index=df.index)   # FTN: every row with FTN history


def fit_one(args):
    stat, name, protocol = args
    import warnings
    warnings.filterwarnings("ignore")
    ta = pd.read_parquet(OUT / "table.parquet")
    kind = VALIDATION["stats"][stat]["chosen_point_model"]
    if protocol == "main":
        tr_s, cal_s, sc_s = range(2016, 2022), [2022], [2023, 2024]
    else:
        tr_s, cal_s, sc_s = range(2016, 2024), [2023], [2024]
    if name == "B_default":
        vacfix, extras = False, ()
    else:
        vacfix, extras = VARIANTS[name]
    cfg = V6Config(features=INITIAL_FEATURES + tuple(extras))
    df = frame(ta, stat, vacfix, extras)
    mdl = StatModel(stat, cfg, kind).fit(split(df, tr_s)).calibrate(split(df, cal_s))
    test = split(df, sc_s)
    sc = score(mdl, test)
    keep = ["target_share_vacated_adj", "_tsva_default", "_tsva_fixed", "carry_vacated_freed", "wind_mph", "precip",
            "team_implied_total", "ftn_missing", "position"]
    sc = sc.join(test[keep])
    sc["variant"], sc["stat"], sc["protocol"], sc["kind"] = name, stat, protocol, kind
    return sc


def compare(rows: pd.DataFrame) -> dict:
    out = {}
    key = ["player_id", "game_id"]
    for (protocol, stat), g in rows.groupby(["protocol", "stat"]):
        base = g[g["variant"] == "B_default"]
        for name in g["variant"].unique():
            if name == "B_default":
                continue
            v = g[g["variant"] == name]
            j = base.merge(v[key + ["v6_mean", "crps", "cov80"]], on=key, suffixes=("", "_new"))
            assert len(j) == len(base) == len(v), (stat, name, len(j), len(base), len(v))
            e_old, e_new = (j["v6_mean"] - j["actual"]).abs(), (j["v6_mean_new"] - j["actual"]).abs()
            ci = paired_cluster_ci(e_new, e_old, j["game_id"])
            aff = affected(j, name).fillna(False).to_numpy(bool)
            ja = j[aff]
            rec = {"n": int(len(j)), "kind": g["kind"].iloc[0],
                   "mae_old": float(e_old.mean()), "mae_new": float(e_new.mean()),
                   "dmae": ci["mean_diff"], "ci": ci["ci"], "clusters": ci["clusters"],
                   "dcrps": float((j["crps_new"] - j["crps"]).mean()),
                   "cov80_old": float(j["cov80"].mean()), "cov80_new": float(j["cov80_new"].mean()),
                   "n_affected": int(aff.sum())}
            if aff.sum():
                rec["bias_aff_old"] = float((ja["actual"] - ja["v6_mean"]).mean())
                rec["bias_aff_new"] = float((ja["actual"] - ja["v6_mean_new"]).mean())
                rec["mae_aff_old"] = float((ja["v6_mean"] - ja["actual"]).abs().mean())
                rec["mae_aff_new"] = float((ja["v6_mean_new"] - ja["actual"]).abs().mean())
                if aff.sum() >= 30:
                    c2 = paired_cluster_ci((ja["v6_mean_new"] - ja["actual"]).abs(), (ja["v6_mean"] - ja["actual"]).abs(),
                                           ja["game_id"])
                    rec["dmae_aff_ci"] = c2["ci"]
            out.setdefault(protocol, {}).setdefault(name, {})[stat] = rec
    return out


def diagnostics(rows: pd.DataFrame) -> dict:
    """Targeted checks on the main protocol's scored rows (no refits)."""
    m = rows[rows["protocol"] == "main"]
    key = ["player_id", "game_id"]
    out = {"rb_out": {}, "wind": {}}
    # 1) the open item: rushing/carries when a big carry share is vacated (an RB, not a WR end-around)
    for stat in ("rushing_yards", "carries"):
        b = m[(m["stat"] == stat) & (m["variant"] == "B_default")]
        big = b[b["carry_vacated_freed"] >= 0.20]
        rec = {"n": int(len(big)), "B_default": float((big["actual"] - big["v6_mean"]).mean())}
        for v in ("C1_carry_adj", "C2_carry_adj_freed", "C2+V0", "M_market", "ALL", "REC_V0+C2+M"):
            x = big[key + ["actual"]].merge(m[(m["stat"] == stat) & (m["variant"] == v)][key + ["v6_mean"]], on=key)
            rec[v] = float((x["actual"] - x["v6_mean"]).mean())
        out["rb_out"][stat] = rec
    # 2) Covers' wind claim, on the DEFAULT model's passing yards: actual / projected by wind bin (outdoor)
    b = m[(m["stat"] == "passing_yards") & (m["variant"] == "B_default")].copy()
    w = m[(m["stat"] == "passing_yards") & (m["variant"] == "W_weather")][key + ["v6_mean"]]
    b = b.merge(w.rename(columns={"v6_mean": "w_mean"}), on=key)
    bins = pd.cut(b["wind_mph"], [-0.1, 0.5, 9.5, 15.5, 24.5, 99], labels=["indoor/0", "1-9", "10-15", "16-24", "25+"])
    for lab, g in b.groupby(bins, observed=True):
        out["wind"][str(lab)] = {"n": int(len(g)), "actual_over_default": float(g["actual"].sum() / g["v6_mean"].sum()),
                                 "actual_over_weather": float(g["actual"].sum() / g["w_mean"].sum())}
    p = b[b["precip"] == 1]
    out["wind"]["precip"] = {"n": int(len(p)), "actual_over_default": float(p["actual"].sum() / p["v6_mean"].sum()),
                             "actual_over_weather": float(p["actual"].sum() / p["w_mean"].sum())}
    return out


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd == "diag":
        d = diagnostics(pd.read_parquet(OUT / "scored_rows.parquet"))
        (OUT / "diagnostics.json").write_text(json.dumps(d, indent=1))
        print(json.dumps(d, indent=1))
        return 0
    if cmd == "tables":
        ta = tables()
        ta.to_parquet(OUT / "table.parquet", index=False)
        print("table", ta.shape, "default hash", DEFAULT.feature_hash(), "all-on hash", ALL_ON.feature_hash())
        return 0
    jobs = [(s, n, "main") for s in DEFAULT.stats for n in ("B_default", *VARIANTS)]
    jobs += [(s, n, "ftn") for s in DEFAULT.stats for n in ("B_default", *SECONDARY)]
    with ProcessPoolExecutor(max_workers=int(os.environ.get("STUDY_WORKERS", "4"))) as ex:
        res = []
        for i, sc in enumerate(ex.map(fit_one, jobs)):
            res.append(sc)
            print(f"[{i + 1}/{len(jobs)}] {sc['protocol'].iloc[0]} {sc['stat'].iloc[0]} {sc['variant'].iloc[0]}", flush=True)
    rows = pd.concat(res, ignore_index=True)
    rows.to_parquet(OUT / "scored_rows.parquet", index=False)
    rep = {"protocol": {"main": "train 2016-21, conformal 2022, score 2023-24",
                        "ftn": "train 2016-23, conformal 2023 (in-sample), score 2024; MAE only"},
           "default_feature_hash": DEFAULT.feature_hash(), "all_on_feature_hash": ALL_ON.feature_hash(),
           "point_models": {s: VALIDATION["stats"][s]["chosen_point_model"] for s in DEFAULT.stats},
           "variants": {k: {"vacfix": v[0], "extras": list(v[1])} for k, v in VARIANTS.items()},
           "results": compare(rows)}
    (OUT / "results.json").write_text(json.dumps(rep, indent=1, default=float))
    print(json.dumps({"ok": True}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
