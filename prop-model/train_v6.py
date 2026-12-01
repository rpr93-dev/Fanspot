#!/usr/bin/env python
"""V6 training / validation / freeze / one-shot confirmation.

    python train_v6.py validate   # train 2016-21, conformal 2022, choose point model on 2023,
                                  # report 2023 + 2024 (validation) incl. V5 on identical rows
    python train_v6.py freeze     # refit on <=2023, conformal on 2024; writes cache/v6/models/*.pkl
                                  # and docs/v6/FREEZE.json (config/feature hash, commit, train/cal ends)
    python train_v6.py confirm    # ONE-SHOT: scores 2025 + 2026 wks 1-5 with the frozen artifacts;
                                  # refuses to run twice (docs/v6/results/confirm.json exists)

No hyperparameter search is performed (handoff §6 starting points only):
configurations evaluated = 2 point models (ElasticNet, LightGBM) per stat.
2026 weeks 6-13 are development data and are never scored here.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import pickle
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from propmodel.v6 import sources as S  # noqa: E402
from propmodel.v6.config import V6Config  # noqa: E402
from propmodel.v6.evaluate import diebold_mariano, paired_cluster_ci, point_metrics  # noqa: E402
from propmodel.v6.features import TARGET_COL, build_table, matrix  # noqa: E402
from propmodel.v6.models import StatModel, add_baselines, crps_quantile, eligible  # noqa: E402

RESULTS = HERE / "docs" / "v6" / "results"
MODELS = HERE / "cache" / "v6" / "models"
V5_STATS_MAIN = ("passing_yards", "rushing_yards", "receiving_yards", "receptions", "passing_attempts")


def commit() -> str:
    """HEAD, suffixed +dirty when the working tree has uncommitted changes."""
    try:
        head = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=HERE).decode().strip()
        dirty = subprocess.check_output(["git", "status", "--porcelain", "--", "."], cwd=HERE).decode().strip()
        return head + ("+dirty" if dirty else "")
    except Exception:  # noqa: BLE001
        return "unknown"


def code_tree_hash() -> str:
    """Content hash of the V6 code that produced the artifacts."""
    import hashlib
    h = hashlib.sha256()
    for f in sorted((HERE / "propmodel" / "v6").glob("*.py")) + [HERE / "train_v6.py"]:
        h.update(f.name.encode()); h.update(f.read_bytes())
    return h.hexdigest()[:16]


def load_table(cfg: V6Config) -> pd.DataFrame:
    p = HERE / "cache" / "v6" / f"feature_table_{cfg.feature_hash()}.parquet"
    if p.exists():
        return pd.read_parquet(p)
    t = build_table(S.load_all(S.DEFAULT_SEASONS, HERE / "cache"), cfg)
    t.to_parquet(p, index=False)
    return t


def stat_frame(table: pd.DataFrame, stat: str, cfg: V6Config, all_rows: bool = False) -> pd.DataFrame:
    """Eligible modelling rows; ``all_rows`` keeps every row with >= min_history
    prior games (used to score V6 on EXACTLY the V5 comparison row set)."""
    m = add_baselines(matrix(table, stat, cfg), stat)
    m = m[~m["_is_target"].astype(bool)]
    m["actual"] = pd.to_numeric(m[TARGET_COL[stat]], errors="coerce")
    m = m[m["actual"].notna()]
    if all_rows:
        return m[m["games_in_window"] >= cfg.min_history_games]
    return eligible(m, stat, cfg.min_history_games)


def split(df, seasons, max_week=None):
    d = df[df["season"].isin(seasons)]
    return d[d["week"] <= max_week] if max_week else d


def score(model: StatModel, df: pd.DataFrame) -> pd.DataFrame:
    pr = model.predict(df)
    out = df[["player_id", "player_display_name", "season", "week", "game_id", "team", "actual",
              "base_last3", "base_last5", "base_weighted8", "base_season_mean"]].copy()
    out["v6_mean"] = pr["mean"]
    qs = list(model.cfg.quantiles)
    for i, a in enumerate(qs):
        out[f"q{int(a * 100):02d}"] = pr["quantiles"][:, i]
    out["v6_p50"] = out["q50"]
    y = out["actual"].to_numpy(float)
    out["crps"] = crps_quantile(y, pr["quantiles"], qs)
    out["cov80"] = (y >= out["q10"]) & (y <= out["q90"])
    out["cov50"] = (y >= out["q25"]) & (y <= out["q75"])
    out["cov90"] = (y >= out["q05"]) & (y <= out["q95"])
    return out


def v5_rows(stat: str, tag: str) -> pd.DataFrame | None:
    for f in sorted(glob.glob(str(HERE / "eval_out" / f"v5_rows_{tag}_*.csv")), reverse=True):
        d = pd.read_csv(f)
        d = d[d["stat"] == stat]
        if len(d):
            col = "v5" if "v5" in d.columns and d["v5"].notna().any() else "v4"  # non-QB: V5 == V4
            return d[["player_id", "season", "week", "actual", col]].rename(columns={col: "v5", "actual": "actual_v5"})
    return None


def summarize(sc: pd.DataFrame, stat: str, tag: str, sc_all: pd.DataFrame | None = None) -> dict:
    y = sc["actual"]
    res = {"n": int(len(sc)), "v6_mean": point_metrics(y, sc["v6_mean"]), "v6_p50": point_metrics(y, sc["v6_p50"]),
           "crps": float(sc["crps"].mean()),
           "coverage": {k: float(sc[k].mean()) for k in ("cov50", "cov80", "cov90")},
           "width80": float((sc["q90"] - sc["q10"]).mean())}
    for b in ("base_last3", "base_last5", "base_weighted8", "base_season_mean"):
        d = sc.dropna(subset=[b])
        res[b] = point_metrics(d["actual"], d[b])
        res[f"dmae_vs_{b}"] = paired_cluster_ci((d["v6_mean"] - d["actual"]).abs(), (d[b] - d["actual"]).abs(), d["game_id"])
    v5 = v5_rows(stat, tag)
    if v5 is not None:
        j = (sc_all if sc_all is not None else sc).merge(v5, on=["player_id", "season", "week"], how="inner")
        res["v5_identical_rows"] = {
            "n_v5_rows": int(len(v5)), "n_matched": int(len(j)),
            "v5": point_metrics(j["actual"], j["v5"]), "v6_mean": point_metrics(j["actual"], j["v6_mean"]),
            "v6_p50": point_metrics(j["actual"], j["v6_p50"]),
            "dmae_v6_minus_v5": paired_cluster_ci((j["v6_mean"] - j["actual"]).abs(), (j["v5"] - j["actual"]).abs(), j["game_id"]),
            "dm": diebold_mariano((j["v6_mean"] - j["actual"]).abs(), (j["v5"] - j["actual"]).abs(), j["game_id"]),
        }
    return res


def cmd_validate(cfg: V6Config) -> dict:
    table = load_table(cfg)
    report = {"stage": "validate", "config_hash": cfg.config_hash(), "feature_hash": cfg.feature_hash(),
              "split": {"train": "2016-2021", "conformal": "2022", "model_choice": "2023", "report": "2023, 2024"},
              "configs_evaluated_per_stat": 2, "stats": {}}
    for stat in cfg.stats:
        df = stat_frame(table, stat, cfg)
        dfa = stat_frame(table, stat, cfg, all_rows=True)
        tr, cal = split(df, range(2016, 2022)), split(df, [2022])
        choice = {}
        for kind in ("elasticnet", "lightgbm"):
            mdl = StatModel(stat, cfg, kind).fit(tr).calibrate(cal)
            sc23 = score(mdl, split(df, [2023]))
            choice[kind] = (point_metrics(sc23["actual"], sc23["v6_mean"])["mae"], mdl)
        best = min(choice, key=lambda k: choice[k][0])
        mdl = choice[best][1]
        report["stats"][stat] = {"chosen_point_model": best,
                                 "mae_2023_by_model": {k: v[0] for k, v in choice.items()},
                                 "n_train": mdl.meta["n_train"], "n_cal": mdl.meta["n_cal"],
                                 "conformal_d": mdl.conformal_d,
                                 "2023": summarize(score(mdl, split(df, [2023])), stat, "2023-2024",
                                                   score(mdl, split(dfa, [2023]))),
                                 "2024": summarize(score(mdl, split(df, [2024])), stat, "2023-2024",
                                                   score(mdl, split(dfa, [2024])))}
        print(f"[validate] {stat}: {best} n_train={mdl.meta['n_train']}", flush=True)
    return report


def cmd_freeze(cfg: V6Config, validation: dict) -> dict:
    table = load_table(cfg)
    MODELS.mkdir(parents=True, exist_ok=True)
    chosen = {}
    for stat in cfg.stats:
        df = stat_frame(table, stat, cfg)
        kind = validation["stats"][stat]["chosen_point_model"]
        mdl = StatModel(stat, cfg, kind).fit(split(df, range(2016, 2024))).calibrate(split(df, [2024]))
        with open(MODELS / f"{stat}.pkl", "wb") as f:
            pickle.dump(mdl, f)
        chosen[stat] = {"point_model": kind, "conformal_d": mdl.conformal_d, "n_train": mdl.meta["n_train"],
                        "n_cal": mdl.meta["n_cal"]}
    freeze = {"config_hash": cfg.config_hash(), "feature_hash": cfg.feature_hash(), "code_commit": commit(),
              "code_tree_hash": code_tree_hash(),
              "train_end": "2023 season", "calibration_end": "2024 season (conformal block)",
              "frozen_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "per_stat": chosen,
              "confirmation_sets": ["2025 (once)", "2026 weeks 1-5 (secondary)"],
              "development_only": "2026 weeks 6-13"}
    (HERE / "docs" / "v6" / "FREEZE.json").write_text(json.dumps(freeze, indent=1))
    return freeze


def cmd_confirm(cfg: V6Config) -> dict:
    out = RESULTS / "confirm.json"
    if out.exists() and not os.environ.get("V6_ALLOW_RECONFIRM"):
        raise SystemExit("confirmation already run once (docs/v6/results/confirm.json) — refusing to re-run")
    freeze = json.loads((HERE / "docs" / "v6" / "FREEZE.json").read_text())
    if freeze["config_hash"] != cfg.config_hash() or freeze["feature_hash"] != cfg.feature_hash():
        raise SystemExit("config/feature hash differs from FREEZE.json — refusing")
    table = load_table(cfg)
    rep = {"stage": "confirm", "freeze": freeze, "stats": {}}
    for stat in cfg.stats:
        with open(MODELS / f"{stat}.pkl", "rb") as f:
            mdl = pickle.load(f)
        df = stat_frame(table, stat, cfg)
        dfa = stat_frame(table, stat, cfg, all_rows=True)
        rep["stats"][stat] = {"2025": summarize(score(mdl, split(df, [2025])), stat, "2025", score(mdl, split(dfa, [2025]))),
                              "2026_w1_5": summarize(score(mdl, split(df, [2026], max_week=5)), stat, "2026",
                                                     score(mdl, split(dfa, [2026], max_week=5)))}
        print(f"[confirm] {stat} done", flush=True)
    return rep


def cmd_ablate(cfg: V6Config, preset: str, stats=None) -> dict:
    """Full vs ablated on VALIDATION seasons (train 2016-21, conformal 2022,
    score 2023-24), identical rows, paired game-clustered CIs. Positive
    delta = the removed block helped. Never touches 2025/2026."""
    from propmodel.v6.config import load_config
    path = Path(preset) if Path(preset).exists() else HERE / "presets" / "v6" / f"{preset}.json"
    abl = load_config(json.loads(path.read_text()))
    validation = json.loads((RESULTS / "validate.json").read_text())
    table = load_table(cfg)
    if abl.feature_hash() != cfg.feature_hash():
        table_abl = load_table(abl)
    else:
        table_abl = table
    rep = {"preset": path.stem, "config_hash": abl.config_hash(), "full_config_hash": cfg.config_hash(), "stats": {}}
    for stat in (stats or cfg.stats):
        kind_full = validation["stats"][stat]["chosen_point_model"]
        kind_abl = abl.point_model if abl.point_model != "auto" else kind_full
        df, dfb = stat_frame(table, stat, cfg), stat_frame(table_abl, stat, abl)
        full = StatModel(stat, cfg, kind_full).fit(split(df, range(2016, 2022))).calibrate(split(df, [2022]))
        ab = StatModel(stat, abl, kind_abl).fit(split(dfb, range(2016, 2022))).calibrate(split(dfb, [2022]))
        a_ = score(full, split(df, [2023, 2024]))
        b_ = score(ab, split(dfb, [2023, 2024]))
        j = a_.merge(b_[["player_id", "game_id", "v6_mean", "crps", "cov80"]], on=["player_id", "game_id"], suffixes=("", "_abl"))
        rep["stats"][stat] = {
            "n": int(len(j)),
            "mae_full": float((j["v6_mean"] - j["actual"]).abs().mean()),
            "mae_ablated": float((j["v6_mean_abl"] - j["actual"]).abs().mean()),
            "dmae_ablated_minus_full": paired_cluster_ci((j["v6_mean_abl"] - j["actual"]).abs(), (j["v6_mean"] - j["actual"]).abs(), j["game_id"]),
            "dcrps_ablated_minus_full": paired_cluster_ci(j["crps_abl"], j["crps"], j["game_id"]),
            "cov80_ablated": float(j["cov80_abl"].mean()),
        }
        print(f"[ablate {path.stem}] {stat} done", flush=True)
    return rep


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["validate", "freeze", "confirm", "ablate"])
    ap.add_argument("--preset", help="ablate: presets/v6/<name>.json (validation seasons only)")
    ap.add_argument("--stats", nargs="*", help="ablate: subset of stats")
    a = ap.parse_args(argv)
    os.environ.setdefault("PROPMODEL_NO_NETWORK", "")
    cfg = V6Config()
    RESULTS.mkdir(parents=True, exist_ok=True)
    if a.command == "ablate":
        rep = cmd_ablate(cfg, a.preset, a.stats)
        (RESULTS / f"ablate_{Path(a.preset).stem}.json").write_text(json.dumps(rep, indent=1, default=str))
    elif a.command == "validate":
        rep = cmd_validate(cfg)
        (RESULTS / "validate.json").write_text(json.dumps(rep, indent=1, default=str))
    elif a.command == "freeze":
        rep = cmd_freeze(cfg, json.loads((RESULTS / "validate.json").read_text()))
    else:
        rep = cmd_confirm(cfg)
        (RESULTS / "confirm.json").write_text(json.dumps(rep, indent=1, default=str))
    print(json.dumps({"ok": True, "stage": a.command}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
