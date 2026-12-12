"""NFL prop model V7 = V6 distribution + market-anchored calibration + EV gate.

Honest summary: V7 is the market price corrected for the 2026 under bias — in
practice an under-lean (~99 % unders on the board); it does NOT beat a plain
"bet every under" baseline (tracked as ``unders``) and its gain over V6 is not
significant. See docs/nba/V2.md for the promotion bar.

Why
---
On the real DraftKings board (2,514 player-markets, 2026 weeks 6-13, prices
captured before kickoff, ``backtest-board-weeks6-13.csv``) V6's raw P(over) is
over-confident and over-leaning: the realised over rate is 0.42-0.50 in every
model-probability bucket from 0.2 to 0.9, overs lost (-8.9 % / -12.2 % ROI in
the two halves) while unders won. A logistic recalibration on
``[1, logit(p_v6), logit(p_market_devig)]`` fitted on one half and scored on
the other turned ROI from -6.0 % to +1.2 % (fit 6-9 -> test 10-13) and from
-3.3 % to +1.4 % (fit 10-13 -> test 6-9) at EV >= 0. The frozen map below is
the pooled fit (ridge toward the market, see ``docs/nba/V2.md`` §NFL).

V7 changes ONLY probabilities/selection: projections, quantiles and intervals
are V6's frozen artifacts. Picks on games that kicked off inside the fit window
are in-sample and are tracked as ``integrity = "in_sample_calibration"`` (the
tracker's verified view excludes them); only later games are out-of-sample.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone

from .v6.odds import american_payout, devig

MODEL_VERSION = "v7"
CAL_VERSION = "v7-cal-2026w6-13"
# p_cal = sigmoid(A + B*logit(p_v6_over) + C*logit(p_market_over))
CAL_COEF = (-0.152, 0.035, 0.647)
MIN_EV = 0.0
CAL_FIT_END = datetime(2026, 11, 30, 6, 0, tzinfo=timezone.utc)  # last fitted kickoff + margin
INTEGRITY_IN_SAMPLE = "in_sample_calibration"


def _logit(p: float) -> float:
    p = min(max(float(p), 1e-3), 1 - 1e-3)
    return math.log(p / (1 - p))


def calibrated_over(p_model_over: float, p_market_over: float) -> float:
    a, b, c = CAL_COEF
    return 1.0 / (1.0 + math.exp(-(a + b * _logit(p_model_over) + c * _logit(p_market_over))))


def select(p_model_over: float, push: float, over_odds, under_odds) -> dict | None:
    if american_payout(over_odds) is None or american_payout(under_odds) is None:
        return None
    p_mkt = devig(over_odds, under_odds, "power")[0]
    p = calibrated_over(p_model_over, p_mkt)

    def ev(pp, odds):
        win = pp * (1.0 - push)
        return win * american_payout(odds) - (1.0 - win - push)

    ev_o, ev_u = ev(p, over_odds), ev(1 - p, under_odds)
    side = "over" if ev_o > ev_u else "under"
    best = ev_o if side == "over" else ev_u
    reasons = [] if best >= MIN_EV else ["below_ev_threshold"]
    return {"side": side, "ev": best, "p_cal_over": p, "p_model_over": p_model_over,
            "p_market_over": p_mkt, "playable": not reasons, "reasons": reasons}
