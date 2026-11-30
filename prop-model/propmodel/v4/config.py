"""V4 configuration: every major change is an individually switchable knob.

Muse (the independent backtester) toggles these through ``--v4-config JSON``
(keys = field names below; unknown keys are rejected so a typo cannot silently
run the default). ``V4Config.to_dict()`` + ``config_hash()`` are stamped on
every V4 output row so a result can always be traced to its configuration.

Provenance of the numeric defaults is documented inline:

- *fitted (dev 2023-2024)* — estimated by ``eval_v4.py --fit`` on nflverse
  2023-2024 walk-forward rows only; 2025 was then used as a check.
- *design prior* — chosen from the method's logic, NOT fitted and NOT
  validated against sportsbook outcomes. Muse should ablate these.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field, fields, replace

MODEL_VERSION = "v4"

# Pseudo-opportunities of league-average efficiency added to a player's own
# per-opportunity rate (empirical-Bayes / conjugate shrinkage). Larger = more
# regression to the position mean. fitted (dev 2023-2024) by method of
# moments: k = within-player noise variance / between-player talent variance
# per opportunity (see eval_v4.fit_shrinkage), rounded.
DEFAULT_EFF_PRIOR_OPPS: dict[str, float] = {
    # "stat" applies to every position; "stat:POS" overrides it for one position.
    "passing_yards": 80.0,          # yards/attempt      (fit k=78, 85 QB-seasons)
    "rushing_yards": 35.0,          # yards/carry        (fit k=34, 126 RB-seasons)
    "receiving_yards": 32.0,        # yards/target       (fit WR 33, TE 32)
    "receiving_yards:RB": 20.0,     #                    (fit RB 19)
    "receptions": 72.0,             # catch rate         (fit WR 72)
    "receptions:TE": 170.0,         #                    (fit TE 170)
    "receptions:RB": 105.0,         #                    (fit RB 106)
    "completions": 300.0,           # completion rate    (fit 300)
    "passing_tds": 640.0,           # TD per attempt     (fit 639)
    "interceptions": 840.0,         # INT per attempt    (fit 837)
    "tds": 340.0,                   # TD per touch       (fit WR 343; TE assumed = WR)
    "tds:QB": 770.0,                #                    (fit 766)
    "tds:RB": 270.0,                #                    (fit 267)
}

# Scale on the predictive variance (sd multiplier), per stat. 1.0 = the
# compound-variance formula as derived. fitted (dev 2023-2024) so the central
# 50% interval covers ~50% of outcomes (PIT calibration); see eval_v4 --fit.
DEFAULT_SD_SCALE: dict[str, float] = {
    "passing_yards": 1.15,    # fitted: KS 0.035, central-50 0.52 / central-80 0.83
    "rushing_yards": 1.30,    # fitted: KS 0.019, 0.52 / 0.83
    "receiving_yards": 1.15,  # fitted: KS 0.026, 0.51 / 0.75
    "receptions": 1.15,       # fitted: flattest PIT of {1.0, 1.15, 1.3}
    "completions": 1.0,       # not refit (PIT already ~uniform at 1.0)
    "passing_attempts": 1.0,
    "passing_tds": 1.0,
    "interceptions": 1.0,
    "tds": 1.0,
}

# Gamma weight in the yardage gamma/normal blend (1 = pure gamma, 0 = censored
# normal). fitted (dev 2023-2024) on proxy-line log-loss + PIT KS among
# {gamma, normal, 50/50}: passing yards are ~symmetric given the projection;
# rushing/receiving carry a dud/skew component.
DEFAULT_YARDS_GAMMA_WEIGHT: dict[str, float] = {
    "passing_yards": 0.0,
    "rushing_yards": 0.5,
    "receiving_yards": 0.5,
}

# Game-script (Vegas implied team total) weight on VOLUME, per stat. design
# prior: V3 found passing volume responds weakly to implied total (fitted
# slope ~0.12, weight 0.25) but applied 0.9 to receiving — internally
# inconsistent, because receiving volume IS the team's passing volume. V4
# uses one pass-volume weight for QB and pass-catchers. Not validated (no
# historical Vegas lines in the repo cache).
DEFAULT_SCRIPT_WEIGHT: dict[str, float] = {
    "passing_yards": 0.25, "receiving_yards": 0.25, "receptions": 0.25,
    "completions": 0.25, "passing_attempts": 0.25,
    "rushing_yards": 0.5,
    "passing_tds": 0.7, "tds": 0.7, "interceptions": 0.0,
}

# Rules that make a pick NOT playable (each individually switchable). See
# V4-MUSE-BACKTEST.md §Rules for the rationale of every rule.
DEFAULT_RULES: dict[str, bool] = {
    "missing_odds": True,                 # no recorded price for the picked side
    "thin_history": True,                 # < min_games_playable games, or prior-fallback projection
    "stale_data": True,                   # frame ends > 8 days before cutoff
    "role_uncertain": True,               # contradictory pregame role / relief-only sample
    "availability_doubtful": True,        # questionable/doubtful pregame status
    "extreme_market_disagreement": True,  # |p_model - p_market| > max_prob_edge
    "market_stat_mismatch": True,         # model stat != market stat (QB tds vs passing_tds)
    "below_ev_threshold": True,           # EV < min_ev
}


@dataclass(frozen=True)
class V4Config:
    # ── history windows ────────────────────────────────────────────────────
    history_games: int = 16          # design prior: efficiency needs more games than volume
    volume_games: int = 8            # most recent games used for opportunity volume
    volume_halflife: float = 4.0     # design prior; ablate (2, 4, 8)
    efficiency_halflife: float = 10.0
    min_games: int = 3               # below this V4 abstains (or uses prior fallback)

    # ── feature groups (each switchable) ───────────────────────────────────
    use_decomposition: bool = True   # volume x efficiency; False = recency-weighted per-game mean
    # Per-stat opt-out of the decomposition (e.g. ["passing_yards"]): the 2025
    # check season favoured the per-game mean for passing yards (V4-MUSE-BACKTEST.md §5).
    no_decomposition_stats: tuple = ()
    use_efficiency_shrinkage: bool = True
    use_opponent: bool = True
    opponent_weight: float = 0.5     # design prior: half-strength per-opportunity defense factor
    opp_prior_opps: float = 250.0    # pseudo-opportunities shrinking a defense's rate to league
    opp_factor_bounds: tuple[float, float] = (0.85, 1.15)
    use_game_script: bool = True
    script_factor_bounds: tuple[float, float] = (0.85, 1.15)
    use_role: bool = True            # pregame role / promoted-backup starter volume
    winsorize: bool = False          # V3 winsorized; capping a right-skewed stat biases it low

    eff_prior_opps: dict = field(default_factory=lambda: dict(DEFAULT_EFF_PRIOR_OPPS))
    sd_scale: dict = field(default_factory=lambda: dict(DEFAULT_SD_SCALE))
    yards_gamma_weight: dict = field(default_factory=lambda: dict(DEFAULT_YARDS_GAMMA_WEIGHT))
    script_weight: dict = field(default_factory=lambda: dict(DEFAULT_SCRIPT_WEIGHT))
    questionable_var_mult: float = 1.3   # widen volume variance for questionable players

    # ── selection / playability ────────────────────────────────────────────
    min_ev: float = 0.03             # design prior: 3% expected return per unit staked
    max_prob_edge: float = 0.15      # model-vs-no-vig-market probability gap that flags an error
    min_games_playable: int = 5
    market_blend_weight: float = 0.0  # 0 = independent model; >0 = market-informed probability
    rules: dict = field(default_factory=lambda: dict(DEFAULT_RULES))

    # ── headline picks (never forced: zero is a valid answer) ──────────────
    headline_min_ev: float = 0.06
    headline_min_prob: float = 0.56
    headline_max: int = 5
    headline_max_per_game: int = 2

    # ── confidence buckets (on calibrated P(win | no push)) ────────────────
    confidence_high: float = 0.60
    confidence_medium: float = 0.55
    calibration_path: str | None = None  # optional fitted calibration map (none shipped)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["opp_factor_bounds"] = list(self.opp_factor_bounds)
        d["script_factor_bounds"] = list(self.script_factor_bounds)
        d["no_decomposition_stats"] = list(self.no_decomposition_stats)
        return d

    def config_hash(self) -> str:
        blob = json.dumps(self.to_dict(), sort_keys=True, default=str)
        return hashlib.sha256(blob.encode()).hexdigest()[:12]

    def rule_on(self, name: str) -> bool:
        return bool(self.rules.get(name, False))


_DICT_FIELDS = {"eff_prior_opps", "sd_scale", "script_weight", "rules", "yards_gamma_weight"}
_TUPLE_FIELDS = {"opp_factor_bounds", "script_factor_bounds"}


def load_config(raw: dict | None) -> V4Config:
    """Build a config from a JSON object. Dict fields MERGE into the defaults
    (so ``{"rules": {"stale_data": false}}`` flips one rule); unknown keys
    raise ``ValueError``."""
    cfg = V4Config()
    if not raw:
        return cfg
    names = {f.name for f in fields(V4Config)}
    unknown = sorted(set(raw) - names)
    if unknown:
        raise ValueError(f"unknown V4 config keys: {', '.join(unknown)}")
    updates: dict = {}
    for k, v in raw.items():
        if k in _DICT_FIELDS:
            if not isinstance(v, dict):
                raise ValueError(f"V4 config '{k}' must be an object")
            base = dict(getattr(cfg, k))
            if k == "rules":
                bad = sorted(set(v) - set(DEFAULT_RULES))
                if bad:
                    raise ValueError(f"unknown V4 rules: {', '.join(bad)}")
            base.update(v)
            updates[k] = base
        elif k in _TUPLE_FIELDS:
            updates[k] = (float(v[0]), float(v[1]))
        elif k == "no_decomposition_stats":
            updates[k] = tuple(str(x) for x in v)
        else:
            updates[k] = v
    return replace(cfg, **updates)
