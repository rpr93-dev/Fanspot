"""V5 configuration (superset of V4Config; V4 behaviour is the starting point).

Defaults and their provenance:

- Projection engine = V4 (rushing and every other stat reproduce V4 exactly
  unless a V5 knob is switched on); V4's rushing implementation is therefore
  preserved as the default candidate (``presets/v5/rushing_v4.json`` pins it).
- ``adaptive_efficiency`` is OFF by default: the walk-forward check in
  REPORT_V5.md did not show a reliable gain, so it ships as an experiment.
- Statistical selection gates are OFF by default and uncertainty widens the
  distribution instead of blocking (Muse: V4's gate removed 58 % of decisive
  picks and lowered the win rate 50.8 % -> 49.7 %). NOTE: this default was
  informed by Muse's weeks 6-13 results — those weeks are development data
  for V5 and must not be reported as independent validation of it.
- Integrity gates (missing/invalid odds, stale data, market-stat mismatch,
  post-kickoff, invalid mapping) are always enforced; they are not in the
  statistical rule set and cannot be switched off from a config file.
- Headline picks require a fitted calibration map; without one V5 reports
  "headline unavailable" instead of forcing picks.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field, fields, replace

from ..v4.config import V4Config, load_config as _load_v4  # noqa: F401

MODEL_VERSION = "v5"

INTEGRITY_RULES = ("missing_odds", "stale_data", "market_stat_mismatch")
STATISTICAL_RULES = ("below_ev_threshold", "extreme_market_disagreement", "role_uncertain",
                     "thin_history", "availability_doubtful", "below_calibrated_edge")

DEFAULT_STAT_RULES = {r: False for r in STATISTICAL_RULES}


@dataclass(frozen=True)
class V5Config(V4Config):
    # Projection experiments
    adaptive_efficiency: str = "off"        # "off" | "changepoint"
    changepoint_recent: int = 4             # games in the "recent" window
    changepoint_z: float = 2.5              # |z| above which efficiency adapts
    adaptive_halflife: float = 3.0          # efficiency half-life after a detected shift
    team_change_reset: bool = True          # with adaptive: drop pre-trade games when enough remain

    # QB role mixture (Phase 4.2). Pregame signal: the QB was NOT his team's
    # attempts leader in its most recent game (benched / injured / backup
    # elevated). On 2023-24 walk-forward rows (n=36) such QBs threw < 15
    # passes 42 % of the time and realized 72 % of projected attempts (2025:
    # 60 %, 2026 wks 3-12: 63 %; regular starters 0.99-1.01). V5 models it as
    # a mixture: with prob ``qb_relief_prob`` relief volume
    # (``qb_relief_ratio`` x projected volume), else the V4 projection.
    # Fitted on dev only; small sample — Muse should ablate it.
    qb_role_mixture: bool = True
    qb_relief_prob: float = 0.40
    qb_relief_ratio: float = 0.15

    # Market-informed variants (0 = independent model)
    market_blend_method: str = "none"       # "none" | "point" | "prob_linear" | "logit_pool"
    devig_method: str = "multiplicative"    # "multiplicative" | "additive" | "power" | "shin"

    # Selection
    stat_rules: dict = field(default_factory=lambda: dict(DEFAULT_STAT_RULES))
    role_uncertain_mode: str = "widen"      # "widen" (variance only) | "block" (also a gate)
    min_calibrated_edge: float = 0.0        # calibrated p_win - break-even (used by below_calibrated_edge)
    residual_path: str | None = None        # optional fitted residual model (propmodel/v5/residual.py)
    headline_requires_calibration: bool = True

    def to_dict(self) -> dict:
        d = asdict(self)
        d["opp_factor_bounds"] = list(self.opp_factor_bounds)
        d["script_factor_bounds"] = list(self.script_factor_bounds)
        d["no_decomposition_stats"] = list(self.no_decomposition_stats)
        return d

    def config_hash(self) -> str:
        return hashlib.sha256(json.dumps({"v": MODEL_VERSION, **self.to_dict()}, sort_keys=True,
                                         default=str).encode()).hexdigest()[:12]

    def stat_rule_on(self, name: str) -> bool:
        if name == "role_uncertain" and self.role_uncertain_mode == "block":
            return True
        return bool(self.stat_rules.get(name, False))


_DICT_FIELDS = {"eff_prior_opps", "sd_scale", "script_weight", "rules", "yards_gamma_weight", "stat_rules"}


def load_config(raw: dict | None) -> V5Config:
    cfg = V5Config()
    if not raw:
        return cfg
    names = {f.name for f in fields(V5Config)}
    unknown = sorted(set(raw) - names)
    if unknown:
        raise ValueError(f"unknown V5 config keys: {', '.join(unknown)}")
    upd: dict = {}
    for k, v in raw.items():
        if k in _DICT_FIELDS:
            if not isinstance(v, dict):
                raise ValueError(f"V5 config '{k}' must be an object")
            if k == "stat_rules":
                bad = sorted(set(v) - set(STATISTICAL_RULES))
                if bad:
                    raise ValueError(f"unknown/non-statistical V5 rules: {', '.join(bad)} "
                                     f"(integrity rules {INTEGRITY_RULES} are always on)")
            if k == "rules":
                raise ValueError("V5 uses 'stat_rules' (statistical gates); integrity rules are not configurable")
            base = dict(getattr(cfg, k))
            base.update(v)
            upd[k] = base
        elif k in ("opp_factor_bounds", "script_factor_bounds"):
            upd[k] = (float(v[0]), float(v[1]))
        elif k == "no_decomposition_stats":
            upd[k] = tuple(str(x) for x in v)
        else:
            upd[k] = v
    for key, allowed in (("adaptive_efficiency", ("off", "changepoint")),
                         ("market_blend_method", ("none", "point", "prob_linear", "logit_pool")),
                         ("devig_method", ("multiplicative", "additive", "power", "shin")),
                         ("role_uncertain_mode", ("widen", "block"))):
        if key in upd and upd[key] not in allowed:
            raise ValueError(f"{key} must be one of {allowed}")
    return replace(cfg, **upd)
