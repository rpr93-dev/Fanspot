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

# Opt-in feature blocks (research 2026-12, docs/v6/FEATURES_2026-12.md). Each is
# built only when its V6Config switch is on; with every switch off the feature
# table, config hash and feature hash are exactly the frozen ones.
EXTRA_FEATURES = {
    # switch: carry_vacated_source="injury_report" (carry counterpart of vacated_source)
    "carry_vacated": ("carry_share_vacated_adj", "carry_vacated_freed"),
    # switch: ftn_features=True (FTN charting, 2022+; NaN before)
    "ftn": ("team_play_action_rate_ewm8", "team_rpo_rate_ewm8", "team_motion_rate_ewm8",
            "team_screen_rate_ewm8", "team_blitz_faced_rate_ewm8", "opp_def_blitz_rate_ewm8", "ftn_missing"),
    # switch: weather_features=True (schedule roof/temp/wind + pbp weather text)
    "weather": ("wind_mph", "temp_f", "is_indoor", "wind_16_25", "wind_25_plus", "precip"),
    # switch: market_features=True (schedule spread_line / total_line)
    "market": ("team_implied_total", "team_spread", "game_total"),
}
EXTRA_FEATURE_NAMES = tuple(f for fs in EXTRA_FEATURES.values() for f in fs)
# Opt-in fields and their defaults: omitted from the hashes when at the default.
OPT_IN_DEFAULTS = {"vacated_source": "game_rows", "carry_vacated_source": "none", "ftn_features": False,
                   "weather_features": False, "market_features": False}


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
    # Opt-in research blocks (all off = the frozen feature table). Switching any
    # on appends its EXTRA_FEATURES to ``features`` unless some are already
    # listed (to model a subset), and needs validate + freeze like vacated_source.
    carry_vacated_source: str = "none"     # "none" | "injury_report" (features._vacated on carry share)
    ftn_features: bool = False             # FTN charting rates (features._ftn)
    weather_features: bool = False         # kickoff weather (features._game_env)
    market_features: bool = False          # closing spread / total (features._game_env)

    def __post_init__(self):
        feats = tuple(self.features)
        for block in self.enabled_blocks():
            if not set(EXTRA_FEATURES[block]) & set(feats):
                feats = feats + EXTRA_FEATURES[block]
        if feats != tuple(self.features):
            object.__setattr__(self, "features", feats)

    def enabled_blocks(self) -> tuple:
        on = []
        if self.carry_vacated_source != "none":
            on.append("carry_vacated")
        if self.ftn_features:
            on.append("ftn")
        if self.weather_features:
            on.append("weather")
        if self.market_features:
            on.append("market")
        return tuple(on)

    def extra_sources(self) -> tuple:
        """Extra source frames ``sources.load_all`` must provide (none by default)."""
        return tuple(b for b in self.enabled_blocks() if b in ("ftn", "weather"))

    def to_dict(self) -> dict:
        d = asdict(self)
        d["features"] = list(self.features)
        d["stats"] = list(self.stats)
        d["quantiles"] = list(self.quantiles)
        for k, default in OPT_IN_DEFAULTS.items():
            if d.get(k) == default:
                d.pop(k)   # defaults omitted: hashes of the frozen config are unchanged
        return d

    def config_hash(self) -> str:
        return hashlib.sha256(json.dumps({"v": MODEL_VERSION, **self.to_dict()}, sort_keys=True,
                                         default=str).encode()).hexdigest()[:12]

    def feature_hash(self) -> str:
        blob = {"builder": FEATURE_BUILDER_VERSION, "features": list(self.features),
                "injury_policy": self.injury_policy, "depth_lag": self.depth_weekly_lag_hours}
        for k, default in OPT_IN_DEFAULTS.items():
            if getattr(self, k, default) != default:
                blob[k] = getattr(self, k)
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
    if upd.get("injury_policy", cfg.injury_policy) not in ("kickoff_minus_2h", "friday_1600_et"):
        raise ValueError("injury_policy must be kickoff_minus_2h or friday_1600_et")
    if upd.get("vacated_source", cfg.vacated_source) not in ("game_rows", "injury_report"):
        raise ValueError("vacated_source must be game_rows or injury_report")
    if upd.get("carry_vacated_source", cfg.carry_vacated_source) not in ("none", "injury_report"):
        raise ValueError("carry_vacated_source must be none or injury_report")
    out = replace(cfg, **upd)
    if "features" in upd:
        unknown = sorted(set(upd["features"]) - set(INITIAL_FEATURES) - set(EXTRA_FEATURE_NAMES))
        if unknown:
            raise ValueError(f"unknown V6 features: {', '.join(unknown)}")
        on = {f for b in out.enabled_blocks() for f in EXTRA_FEATURES[b]}
        off = sorted(set(upd["features"]) & set(EXTRA_FEATURE_NAMES) - on)
        if off:
            raise ValueError(f"features need their opt-in switch: {', '.join(off)}")
    return out
