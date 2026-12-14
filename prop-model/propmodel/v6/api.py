"""V6 public entry point: ``project_v6`` (handoff §7.1) and the CLI batch path.

Pipeline for an upcoming game:
1. cut every source frame to what existed at ``as_of_utc`` (same rule as V5's
   choke point: a game's data is usable from kickoff + 4 h; depth snapshots
   by their ``dt``; injury reports by the configured policy time);
2. build the target rows with the SAME feature builder used for training;
3. ``assert_pregame`` on every admitted feature group;
4. frozen per-stat models -> mean, conformal quantiles -> push-aware
   probabilities at the line -> EV selection (documented tie-break).
"""

from __future__ import annotations

import pickle
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd

from . import sources as S
from .config import CUTOFF_POLICY, MODEL_VERSION, V6Config
from .features import FTN_AVAILABLE_AFTER, STATS_AVAILABLE_AFTER, assert_pregame, build_table, matrix, schedule_frame
from .models import add_baselines, eligible, line_probabilities
from .selection import select

HERE = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class V6Target:
    player_id: str
    stat: str
    team: str
    opponent: str
    kickoff_utc: datetime
    as_of_utc: datetime
    line: float | None = None
    over_odds: int | None = None
    under_odds: int | None = None


def cut_frames(frames: dict, as_of: pd.Timestamp) -> dict:
    """Keep only data that existed at ``as_of`` (UTC)."""
    as_of = pd.Timestamp(as_of)
    as_of = as_of.tz_localize("UTC") if as_of.tzinfo is None else as_of.tz_convert("UTC")
    sch = schedule_frame(frames["schedules"])
    usable = set(sch.loc[sch["kickoff_utc"] + STATS_AVAILABLE_AFTER <= as_of, "game_id"])
    out = dict(frames)
    for k in ("stats", "snaps", "team_pbp", "player_pbp"):
        f = frames.get(k)
        if f is not None and len(f) and "game_id" in f.columns:
            out[k] = f[f["game_id"].isin(usable)]
    ftn = frames.get("ftn_team")   # opt-in (ftn_features): charting public kickoff + 48 h
    if ftn is not None and len(ftn):
        ok = set(sch.loc[sch["kickoff_utc"] + FTN_AVAILABLE_AFTER <= as_of, "game_id"])
        out["ftn_team"] = ftn[ftn["game_id"].isin(ok)]
    d = frames.get("depth")
    if d is not None and len(d):
        ts = d["schema"] == "timestamped"
        out["depth"] = d[~ts | (pd.to_datetime(d["dt"], utc=True) <= as_of)]
    return out


def load_models(stats, models_dir: Path | None = None) -> dict:
    md = Path(models_dir) if models_dir else HERE / "cache" / "v6" / "models"
    out = {}
    for s in stats:
        p = md / f"{s}.pkl"
        if p.exists():
            with open(p, "rb") as f:
                out[s] = pickle.load(f)
    return out


def _find_game(sched: pd.DataFrame, team: str, opponent: str, kickoff: pd.Timestamp):
    s = schedule_frame(sched)
    m = (((s["home_team"] == team) & (s["away_team"] == opponent)) | ((s["home_team"] == opponent) & (s["away_team"] == team)))
    c = s[m]
    if c.empty:
        return None
    c = c.assign(_d=(c["kickoff_utc"] - kickoff).abs()).sort_values("_d")
    return c.iloc[0] if c.iloc[0]["_d"] <= pd.Timedelta(days=2) else None


def project_batch(targets: list[V6Target], cfg: V6Config | None = None, frames: dict | None = None,
                  models: dict | None = None) -> list[dict]:
    cfg = cfg or V6Config()
    if not targets:
        return []
    as_of = pd.Timestamp(targets[0].as_of_utc)
    as_of = as_of.tz_localize("UTC") if as_of.tzinfo is None else as_of.tz_convert("UTC")
    if frames is None:
        y = as_of.year if as_of.month >= 3 else as_of.year - 1
        frames = S.load_all(list(range(y - 2, y + 1)), HERE / "cache", extras=cfg.extra_sources())
    models = models if models is not None else load_models(cfg.stats)
    cut = cut_frames(frames, as_of)
    rows, meta = [], []
    for t in targets:
        g = _find_game(frames["schedules"], t.team, t.opponent, pd.Timestamp(t.kickoff_utc))
        if g is None:
            meta.append((t, "GAME_NOT_FOUND"))
            continue
        rows.append({"player_id": t.player_id, "game_id": g["game_id"], "team": t.team, "season": int(g["season"]),
                     "week": int(g["week"]), "as_of_utc": as_of})
        meta.append((t, None))
    tdf = pd.DataFrame(rows)
    table = build_table(cut, cfg, targets=tdf) if len(tdf) else pd.DataFrame()
    out = []
    for t, err in meta:
        base = {"player_id": t.player_id, "stat": t.stat, "team": t.team, "opponent": t.opponent,
                "kickoff_utc": pd.Timestamp(t.kickoff_utc).isoformat(), "as_of_utc": as_of.isoformat(),
                "model_version": MODEL_VERSION, "config_hash": cfg.config_hash(), "feature_hash": cfg.feature_hash(),
                "cutoff_policy": CUTOFF_POLICY}
        if err:
            out.append({**base, "refused_reason": err})
            continue
        if t.stat not in models:
            out.append({**base, "refused_reason": f"NO_FROZEN_MODEL: {t.stat} (run train_v6.py freeze)"})
            continue
        m = add_baselines(matrix(table, t.stat, cfg), t.stat)
        r = m[(m["player_id"] == t.player_id) & m["_is_target"].astype(bool)]
        if r.empty:
            out.append({**base, "refused_reason": "PLAYER_NOT_IN_FEATURE_TABLE"})
            continue
        r = r.iloc[[0]]
        if float(r["games_in_window"].fillna(0).iloc[0]) < cfg.min_history_games:
            out.append({**base, "refused_reason": f"INSUFFICIENT_HISTORY: < {cfg.min_history_games} prior games"})
            continue
        if eligible(r, t.stat, cfg.min_history_games).empty:
            # The frozen heads were trained only on eligible() rows (position +
            # pregame volume floor, models.ELIGIBLE_MIN). Scoring anyone else is
            # extrapolation: QB rushing props (median ~3 carries vs the 8-carry
            # floor) came out ~20 yd above the line, P(over) 0.84 vs 0.43 realised.
            out.append({**base, "refused_reason": f"OUTSIDE_TRAINING_POPULATION: {t.stat}"})
            continue
        latest = assert_pregame(r.iloc[0], cfg.features)
        mdl = models[t.stat]
        pr = mdl.predict(r)
        q = pr["quantiles"][0]
        qs = list(cfg.quantiles)
        mean, median = float(pr["mean"][0]), float(q[qs.index(0.5)])
        res = {**base,
               "point": {"mean": round(mean, 3), "median": round(median, 3), "p50_from_quantiles": round(median, 3),
                         "pred_sd": round(float((q[qs.index(0.9)] - q[qs.index(0.1)]) / 2.563), 3)},
               "quantiles": {f"{a:.2f}": round(float(v), 3) for a, v in zip(qs, q)},
               "conformal": {"coverage_target": 1 - cfg.conformal_alpha, "d": mdl.conformal_d,
                             "calibration_block": "2024 season"},
               "integrity": {"leakage_checked": True, "max_feature_available_at": latest.isoformat(),
                             "route_source": "proxy_snap",
                             "missing": [f for f in cfg.features if pd.isna(r.iloc[0][f])]},
               "baselines": {k.replace("base_", ""): (None if pd.isna(r.iloc[0][k]) else round(float(r.iloc[0][k]), 3))
                             for k in ("base_last3", "base_last5", "base_weighted8", "base_season_mean")}}
        res["baselines"]["line"] = t.line
        if t.line is not None:
            pl = line_probabilities(q, qs, t.line)
            sel = select(pl["over"], pl["push"], t.line, t.over_odds, t.under_odds, mean, median,
                         tie_side=cfg.ev_tie_side, devig_method=cfg.devig_method)
            res["market"] = {"line": t.line, "over_odds": t.over_odds, "under_odds": t.under_odds,
                             "devig_method": cfg.devig_method, "p_market_over": sel["p_market_over"],
                             "p_model_over": round(pl["over"], 6), "p_push": round(pl["push"], 6),
                             "p_over_final": round(pl["over"], 6),
                             "p_cal": None, "calibration_version": None}
            res["selection"] = {k: sel.get(k) for k in ("side", "odds", "ev", "ev_cal", "break_even", "edge_mean",
                                                       "edge_median", "playable", "reasons")}
            # V7 (the standard pick): same distribution, market-anchored calibration + EV gate.
            from .. import v7
            s7 = v7.select(pl["over"], pl["push"], t.over_odds, t.under_odds)
            if s7 is not None:
                res["selection_v7"] = {"side": s7["side"], "odds": t.over_odds if s7["side"] == "over" else t.under_odds,
                                       "ev": round(s7["ev"], 6), "p_cal_over": round(s7["p_cal_over"], 6),
                                       "playable": s7["playable"], "reasons": s7["reasons"],
                                       "calibration_version": v7.CAL_VERSION}
        out.append(res)
    return out


def project_v6(target: V6Target, *, config: V6Config | None = None, frames: dict | None = None) -> dict:
    return project_batch([target], config, frames)[0]
