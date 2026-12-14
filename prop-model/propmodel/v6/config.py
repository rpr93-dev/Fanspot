"""V6 configuration and hashes."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field, fields, replace

MODEL_VERSION = "v6"
FEATURE_BUILDER_VERSION = "v6-features-2"  # 2: prior-season league rates (leak fix)
CUTOFF_POLICY = "v6-pit"

STATS = ("passing_yards", "rushing_yards", "receiving_yards", "receptions",
         "passing_attempts", "targets", "carries")

INITIAL_FEATURES = (
    "vol_attempts_ewm8", "vol_targets_ewm8", "vol_carries_ewm8",
    "vol_sd8", "ess_volume", "games_in_window",
    "role_starter_prior", "role_returning_from_absence", "role_uncertain",
    "snap_share_ewm4", "snap_share_sd4", "snap_share_delta4", "snap_missing",
    "route_participation_ewm4", "route_source_is_proxy",
    "depth_rank", "depth_rank_missing", "is_listed_starter",
    "injury_status", "practice_participation", "injury_missing",
    "target_share_ewm8", "air_yards_share_ewm8", "target_share_vacated_adj",
    "carry_share_ewm8", "rz_carry_share_ewm8", "gl_carry_share_ewm8",
    "team_plays_ewm8", "team_pass_rate_neutral_ewm8", "team_pass_oe_ewm8",
    "team_seconds_per_play_ewm8",
    "eff_rate_ewm16", "eff_shrink_weight", "opp_rate_allowed_eb", "opp_games",
    "rest_days", "rest_diff", "is_home", "tz_diff",
)

QUANTILES = (0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95)


@dataclass(frozen=True)
class V6Config:
    features: tuple = INITIAL_FEATURES
    stats: tuple = STATS
    point_model: str = "auto"          # "elasticnet" | "lightgbm" | "auto" (per-stat choice frozen in artifacts)
    elasticnet: dict = field(default_factory=lambda: {"alpha": 0.01, "l1_ratio": 0.3, "max_iter": 5000,
                                                       "random_state": 0})
    lightgbm: dict = field(default_factory=lambda: {
        "n_estimators": 600, "learning_rate": 0.03, "num_leaves": 15, "max_depth": 4,
        "min_child_samples": 40, "subsample": 0.8, "subsample_freq": 1, "colsample_bytree": 0.7,
        "reg_lambda": 1.0, "random_state": 0, "verbose": -1, "n_jobs": 1})
    quantiles: tuple = QUANTILES
    conformal_alpha: float = 0.20      # 80 % interval from (q10, q90)
    injury_policy: str = "kickoff_minus_2h"   # or "friday_1600_et"
    depth_weekly_lag_hours: float = 24.0      # pre-2025 weekly charts assumed public kickoff-24h (approximation)
    devig_method: str = "power"
    ev_tie_side: str = "under"         # documented tie-break (see selection.py)
    min_history_games: int = 3
    # "game_rows" = legacy (frozen artifacts); "injury_report" = fixed teammate-out
    # share (features._vacated). Switching needs validate + freeze — see REPORT_V6.md.
    vacated_source: str = "game_rows"

    def to_dict(self) -> dict:
        d = asdict(self)
        d["features"] = list(self.features)
        d["stats"] = list(self.stats)
        d["quantiles"] = list(self.quantiles)
        if d.get("vacated_source") == "game_rows":
            d.pop("vacated_source")   # default omitted: hashes of the frozen config are unchanged
        return d

    def config_hash(self) -> str:
        return hashlib.sha256(json.dumps({"v": MODEL_VERSION, **self.to_dict()}, sort_keys=True,
                                         default=str).encode()).hexdigest()[:12]

    def feature_hash(self) -> str:
        blob = {"builder": FEATURE_BUILDER_VERSION, "features": list(self.features),
                "injury_policy": self.injury_policy, "depth_lag": self.depth_weekly_lag_hours}
        if self.vacated_source != "game_rows":
            blob["vacated_source"] = self.vacated_source
        return hashlib.sha256(json.dumps(blob, sort_keys=True).encode()).hexdigest()[:12]


def load_config(raw: dict | None) -> V6Config:
    cfg = V6Config()
    if not raw:
        return cfg
    names = {f.name for f in fields(V6Config)}
    bad = sorted(set(raw) - names)
    if bad:
        raise ValueError(f"unknown V6 config keys: {', '.join(bad)}")
    upd = {}
    for k, v in raw.items():
        if k in ("features", "stats", "quantiles"):
            upd[k] = tuple(v)
        elif k in ("elasticnet", "lightgbm"):
            upd[k] = {**getattr(cfg, k), **v}
        else:
            upd[k] = v
    if "features" in upd:
        unknown = sorted(set(upd["features"]) - set(INITIAL_FEATURES))
        if unknown:
            raise ValueError(f"unknown V6 features: {', '.join(unknown)}")
    if upd.get("injury_policy", cfg.injury_policy) not in ("kickoff_minus_2h", "friday_1600_et"):
        raise ValueError("injury_policy must be kickoff_minus_2h or friday_1600_et")
    if upd.get("vacated_source", cfg.vacated_source) not in ("game_rows", "injury_report"):
        raise ValueError("vacated_source must be game_rows or injury_report")
    return replace(cfg, **upd)
