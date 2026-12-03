"""American-odds helpers owned by V6.

These were previously imported from ``propmodel/v4/selection.py`` and
``propmodel/v5/market.py``. V4/V5 are gone; V6 is the standard and must not
depend on them, so the pure functions live here unchanged (same formulas,
same edge cases).
"""

from __future__ import annotations

import math


def american_payout(odds: float | int | None) -> float | None:
    """Profit per 1 unit staked on a win at American odds (None if invalid)."""
    if odds is None:
        return None
    try:
        a = float(odds)
    except (TypeError, ValueError):
        return None
    if a >= 100:
        return a / 100.0
    if a <= -100:
        return 100.0 / abs(a)
    return None  # -99..+99 is not a valid American price


def implied_prob(odds) -> float | None:
    pay = american_payout(odds)
    return None if pay is None else 1.0 / (1.0 + pay)


def devig(over_odds, under_odds, method: str = "multiplicative") -> tuple[float, float] | None:
    """Remove the two-way hold. ``power`` is V6's default (see V6Config)."""
    qo, qu = implied_prob(over_odds), implied_prob(under_odds)
    if qo is None or qu is None:
        return None
    s = qo + qu
    if method == "multiplicative":
        return qo / s, qu / s
    if method == "additive":
        m = s - 1.0
        po = min(max(qo - m / 2, 1e-6), 1 - 1e-6)
        return po, 1.0 - po
    if method == "power":
        lo, hi = 1.0, 10.0 if s > 1 else 1.0
        if s <= 1:
            return qo / s, qu / s
        for _ in range(100):
            k = (lo + hi) / 2
            if qo ** k + qu ** k > 1:
                lo = k
            else:
                hi = k
        k = (lo + hi) / 2
        po = qo ** k
        return po / (po + qu ** k), qu ** k / (po + qu ** k)
    if method == "shin":
        if s <= 1:
            return qo / s, qu / s

        def probs(z):
            return [(math.sqrt(z * z + 4 * (1 - z) * q * q / s) - z) / (2 * (1 - z)) for q in (qo, qu)]
        lo, hi = 0.0, 0.5
        for _ in range(100):
            z = (lo + hi) / 2
            if sum(probs(z)) > 1:
                lo = z
            else:
                hi = z
        po, pu = probs((lo + hi) / 2)
        return po / (po + pu), pu / (po + pu)
    raise ValueError(f"unknown devig method {method!r}")
