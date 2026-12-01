"""Market benchmarks and market-informed blends (V5, Phase 3).

Everything here takes ONLY pregame inputs: a model distribution and the
DraftKings line + American prices recorded before kickoff. Closing or future
prices must never be passed for an earlier prediction.

De-vig methods (the margin is removed from the two implied probabilities
``q_o, q_u`` with ``q_o + q_u = 1 + m``):

- ``multiplicative`` (proportional): ``p_i = q_i / sum(q)``.
- ``additive``: subtract half the margin from each side, ``p_i = q_i - m/2``.
- ``power``: find ``k`` with ``q_o**k + q_u**k = 1``; ``p_i = q_i**k``.
  Removes more margin from the longshot (favourite-longshot bias).
- ``shin``: Shin (1993) insider-trading model, two-outcome closed form
  ``p_i = (sqrt(z^2 + 4(1-z) q_i^2 / S) - z) / (2(1-z))`` with ``z`` solved so
  the probabilities sum to 1.

No method makes the result a true probability; they are benchmarks.

Blends (``weight`` = market share, 0 = independent model, 1 = market only):

- ``point``: shift the model's predictive distribution so its mean becomes
  ``(1-w)*model_mean + w*line``. The line is a MEDIAN-type quantity for a
  priced-near-even market, not an expected mean, so this is the crudest
  variant (kept as a benchmark).
- ``prob_linear``: ``p = (1-w) p_model + w p_market`` (linear opinion pool).
- ``logit_pool``: ``logit p = (1-w) logit p_model + w logit p_market``
  (logarithmic opinion pool; respects extremes, the usual recommendation for
  combining calibrated forecasters).
"""

from __future__ import annotations

import math

from ..v4.selection import implied_prob


def _logit(p: float) -> float:
    p = min(max(p, 1e-6), 1 - 1e-6)
    return math.log(p / (1 - p))


def _sigmoid(z: float) -> float:
    return 1.0 / (1.0 + math.exp(-z))


def devig(over_odds, under_odds, method: str = "multiplicative") -> tuple[float, float] | None:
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


def market_point_benchmark(line: float) -> float:
    """The DK line used as a point projection (median-type, not a mean)."""
    return float(line)


def blend_probability(p_model_over: float, p_market_over: float | None, weight: float,
                      method: str = "logit_pool") -> float:
    """Blend P(over | no push). Returns the model probability when the market
    is unavailable or weight == 0."""
    if p_market_over is None or weight <= 0:
        return p_model_over
    w = min(max(weight, 0.0), 1.0)
    if method == "prob_linear":
        return (1 - w) * p_model_over + w * p_market_over
    if method == "logit_pool":
        return _sigmoid((1 - w) * _logit(p_model_over) + w * _logit(p_market_over))
    raise ValueError(f"unknown probability blend {method!r}")


def shift_distribution(dist: dict, new_mean: float) -> dict:
    """Location-shift a V4 distribution to ``new_mean`` (point-blend variant).

    gamma/mix: re-derived from the new mean with the SAME sd; pmf: integer
    shift approximated by re-building a NB with the same variance."""
    from ..v4 import distributions as D
    if dist["kind"] == "gamma":
        sd = math.sqrt(dist["shape"]) * dist["scale"]
        return D.gamma_from_moments(new_mean, sd)
    if dist["kind"] == "mix":
        return D.mix_from_moments(new_mean, dist["sd"], dist["w"])
    var = D.sd_of(dist) ** 2
    k_max = int(math.ceil(new_mean + 12 * math.sqrt(max(var, 1e-6)) + 6))
    return D.pmf_dist(D.negbin_pmf(max(new_mean, 0.01), max(var, new_mean), k_max))


def point_blend_mean(model_mean: float, line: float, weight: float) -> float:
    w = min(max(weight, 0.0), 1.0)
    return (1 - w) * model_mean + w * float(line)
