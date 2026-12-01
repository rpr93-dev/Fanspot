"""V5 pick selection: integrity gates vs statistical gates, market blends,
calibrated vs raw probabilities (both kept), and validated headlines.

Integrity gates (always on — a pick failing one is not a valid simulated bet):
``missing_odds`` (both DraftKings prices required: EV and de-vig need them),
``stale_data``, ``market_stat_mismatch``. Post-kickoff predictions and
invalid player/market mappings are rejected upstream (tracker lock policy,
strict name matching).

Statistical gates (each off by default, individually switchable through
``stat_rules``): ``below_ev_threshold``, ``extreme_market_disagreement``,
``role_uncertain``, ``thin_history``, ``availability_doubtful``,
``below_calibrated_edge``.
"""

from __future__ import annotations

from ..v4.distributions import line_probabilities, mean_of, sd_of
from ..v4.selection import american_payout, expected_value, select_headlines
from . import calibration as C
from .config import V5Config
from .market import blend_probability, devig, point_blend_mean, shift_distribution

STAT_FLAG_RULES = ("role_uncertain", "thin_history", "availability_doubtful")


def select_pick_v5(dist: dict, line: float, over_odds=None, under_odds=None, cfg: V5Config | None = None,
                   row_flags=None, market_stat_mismatch: bool = False, calibration: dict | None = None,
                   stat: str | None = None) -> dict:
    cfg = cfg or V5Config()
    flags = list(row_flags or [])
    line = float(line)
    market = devig(over_odds, under_odds, cfg.devig_method)
    w = float(cfg.market_blend_weight or 0.0)
    used = dist
    if cfg.market_blend_method == "point" and w > 0:
        used = shift_distribution(dist, point_blend_mean(mean_of(dist), line, w))
    pr = line_probabilities(used, line)
    live = max(pr["over"] + pr["under"], 1e-12)
    p_model_over = pr["over"] / live
    p_over = p_model_over
    if cfg.market_blend_method in ("prob_linear", "logit_pool") and market is not None:
        p_over = blend_probability(p_model_over, market[0], w, cfg.market_blend_method)

    # Side: higher EV at the recorded price (uncalibrated probabilities; the
    # calibration map is monotone in p_win so it never flips a >0.5 side).
    ev_o = expected_value(p_over * (1 - pr["push"]), pr["push"], over_odds)
    ev_u = expected_value((1 - p_over) * (1 - pr["push"]), pr["push"], under_odds)
    if ev_o is None and ev_u is None:
        side = "over" if p_over >= 0.5 else "under"
    else:
        side = "over" if (ev_o if ev_o is not None else -9) >= (ev_u if ev_u is not None else -9) else "under"
    odds = over_odds if side == "over" else under_odds
    p_raw = p_over if side == "over" else 1 - p_over
    p_mkt = None if market is None else (market[0] if side == "over" else market[1])
    calibrated = bool(calibration and calibration.get("method") not in (None, "identity"))
    p_cal = C.apply(calibration, p_raw, stat, p_mkt) if calibrated else None
    p_used = p_cal if calibrated else p_raw
    ev_raw = expected_value(p_raw * (1 - pr["push"]), pr["push"], odds)
    ev_cal = expected_value(p_cal * (1 - pr["push"]), pr["push"], odds) if calibrated else None
    pay = american_payout(odds)
    break_even = None if pay is None else 1.0 / (1.0 + pay)

    integrity = []
    if over_odds is None or under_odds is None or american_payout(over_odds) is None or american_payout(under_odds) is None:
        integrity.append("missing_odds")
    if "stale_data" in flags:
        integrity.append("stale_data")
    if market_stat_mismatch:
        integrity.append("market_stat_mismatch")

    stat_reasons = []
    ev_used = ev_cal if calibrated else ev_raw
    if cfg.stat_rule_on("below_ev_threshold") and (ev_used is None or ev_used < cfg.min_ev):
        stat_reasons.append("below_ev_threshold")
    if cfg.stat_rule_on("extreme_market_disagreement") and p_mkt is not None and abs(p_used - p_mkt) > cfg.max_prob_edge:
        stat_reasons.append("extreme_market_disagreement")
    for r in STAT_FLAG_RULES:
        if r in flags and cfg.stat_rule_on(r):
            stat_reasons.append(r)
    if cfg.stat_rule_on("below_calibrated_edge"):
        if not calibrated:
            stat_reasons.append("uncalibrated")
        elif break_even is None or p_cal - break_even < cfg.min_calibrated_edge:
            stat_reasons.append("below_calibrated_edge")

    playable = not integrity and not stat_reasons
    if not calibrated:
        conf = "uncalibrated"
    elif playable and p_cal >= cfg.confidence_high:
        conf = "high"
    elif playable and p_cal >= cfg.confidence_medium:
        conf = "medium"
    else:
        conf = "low"
    mu, sd = mean_of(used), max(sd_of(used), 1e-9)
    r4 = lambda x: None if x is None else round(float(x), 4)  # noqa: E731
    return {
        "side": side, "line": line, "odds": None if odds is None else float(odds),
        "p_push": r4(pr["push"]), "p_model_over": r4(p_model_over),
        "p_market_over": r4(None if market is None else market[0]),
        "p_used_over": r4(p_over), "devig_method": cfg.devig_method,
        "market_blend": {"method": cfg.market_blend_method, "weight": w},
        "p_win_raw": r4(p_raw), "p_win_cal": r4(p_cal), "calibrated": calibrated,
        "calibration_version": calibration.get("version") if calibration else None,
        "calibration_trained_through": calibration.get("trained_through") if calibration else None,
        "ev_raw": r4(ev_raw), "ev_cal": r4(ev_cal), "break_even": r4(break_even),
        "edge": round(mu - line, 2), "edge_z": round((mu - line) / sd, 3),
        "prob_edge": r4(None if p_mkt is None else p_used - p_mkt),
        "integrity_reasons": integrity, "stat_reasons": stat_reasons,
        "reasons": integrity + stat_reasons, "playable": playable, "confidence": conf,
    }


def headlines_v5(cands: list[dict], cfg: V5Config, calibrated: bool) -> tuple[list, str]:
    """(ids, status). Status ``unavailable_uncalibrated`` when probabilities
    are not calibrated (V4's raw probabilities were shown to be overconfident,
    so ranking by them is not a validated signal)."""
    if cfg.headline_requires_calibration and not calibrated:
        return [], "unavailable_uncalibrated"
    ids = select_headlines(cands, cfg)
    return ids, ("ok" if ids else "none_qualify")
