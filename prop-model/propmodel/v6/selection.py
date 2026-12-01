"""V6 Stage 6: EV selection at the recorded price, documented tie-break.

EV_i = p_i·(1−π)·payout_i − (1 − p_i·(1−π) − π)      (π = push probability)

Identity (tested): at de-vigged market probabilities p_i = q_i/S both sides
have EV = (1−π)/S + π − 1, so "select by market probability" always ties —
it is not a strategy. Ties (|EV_o − EV_u| ≤ 1e-9) resolve to
``V6Config.ev_tie_side`` (default "under"); a 1e-12 perturbation cannot flip
it. Raw edge (mean − line) is reported, never ranked or gated on; the median
edge is reported beside it because the mean is inflated for skewed stats.
"""

from __future__ import annotations

from ..v4.selection import american_payout
from ..v5.calibration import apply as apply_calibration
from ..v5.market import devig

TIE_TOL = 1e-9


def ev(p: float, push: float, odds) -> float | None:
    pay = american_payout(odds)
    if pay is None:
        return None
    win = p * (1.0 - push)
    return win * pay - (1.0 - win - push)


def select(p_over: float, push: float, line: float, over_odds, under_odds, mean: float, median: float,
           tie_side: str = "under", devig_method: str = "power", calibration: dict | None = None,
           stat: str | None = None) -> dict:
    integrity = []
    if american_payout(over_odds) is None or american_payout(under_odds) is None:
        integrity.append("missing_odds")
    mk = devig(over_odds, under_odds, devig_method) if not integrity else None
    ev_o, ev_u = ev(p_over, push, over_odds), ev(1 - p_over, push, under_odds)
    if integrity:
        side = None
    elif abs(ev_o - ev_u) <= TIE_TOL:
        side = tie_side
    else:
        side = "over" if ev_o > ev_u else "under"
    out = {"side": side, "odds": None if side is None else (over_odds if side == "over" else under_odds),
           "ev": None if side is None else (ev_o if side == "over" else ev_u),
           "edge_mean": round(mean - line, 3), "edge_median": round(median - line, 3),
           "p_market_over": None if mk is None else mk[0], "devig_method": devig_method,
           "playable": not integrity, "reasons": integrity}
    if side is not None:
        p_side = p_over if side == "over" else 1 - p_over
        pay = american_payout(out["odds"])
        out["break_even"] = 1.0 / (1.0 + pay)
        if calibration and calibration.get("method") not in (None, "identity"):
            p_mkt = None if mk is None else (mk[0] if side == "over" else mk[1])
            pc = apply_calibration(calibration, p_side, stat, p_mkt)
            out.update({"p_cal": pc, "ev_cal": ev(pc, push, out["odds"]),
                        "calibration_version": calibration.get("version")})
        else:
            out.update({"p_cal": None, "ev_cal": None, "calibration_version": None})
    return out
