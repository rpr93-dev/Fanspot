"""V4 predictive distributions (stdlib + numpy only — no scipy on the server).

Every NFL prop stat is integer-valued (yards, receptions, TDs, attempts), so
V4 treats every predictive distribution as a distribution over integers. That
one convention makes over / under / push well defined for every line:

    over  = P(Y > L)
    under = P(Y < L)
    push  = P(Y == L)        (only possible when L is a whole number)

Two serializable shapes (mirrored exactly in ``src/lib/propDist.ts``):

``{"kind": "gamma", "shape": k, "scale": theta}``
    A continuous gamma discretized onto the integers by rounding:
    ``P(Y <= n) = F(n + 0.5)``. Used for yardage. Gamma is non-negative and
    right-skewed, which matches yardage far better than the V3 normal (V3's
    normal put mass below zero for low-volume players and was symmetric
    around a skewed outcome).

``{"kind": "mix", "w": w, "mean": m, "sd": s, "shape": k, "scale": theta}``
    ``w`` x gamma(k, theta) + ``(1 - w)`` x normal(m, s) censored at zero,
    discretized the same way. Used for yardage: on 2023-2024 walk-forward
    rows a pure gamma put P(over) ~5-7 pp too low at typical lines (its skew
    lives in the body), while a pure normal missed rushing/receiving duds;
    the per-stat weight is in ``V4Config.yards_gamma_weight``.

``{"kind": "pmf", "pmf": [p0, p1, ...], "tail": t}``
    An explicit probability mass function on 0..K plus the mass ``tail``
    beyond K. Used for counts (receptions, completions, attempts, TDs, INTs).

Nothing here is fitted; it is pure probability arithmetic and is unit-tested
against closed forms in ``tests/test_v4_distributions.py``.
"""

from __future__ import annotations

import math
from typing import Sequence

# ── special functions ──────────────────────────────────────────────────────

_EPS = 1e-14
_MAX_ITER = 500


def _gamma_series(a: float, x: float) -> float:
    """Regularized lower incomplete gamma P(a, x) by series (x < a + 1)."""
    ap = a
    delta = total = 1.0 / a
    for _ in range(_MAX_ITER):
        ap += 1.0
        delta *= x / ap
        total += delta
        if abs(delta) < abs(total) * _EPS:
            break
    return total * math.exp(-x + a * math.log(x) - math.lgamma(a))


def _gamma_cf(a: float, x: float) -> float:
    """Regularized upper incomplete gamma Q(a, x) by Lentz continued fraction."""
    tiny = 1e-300
    b = x + 1.0 - a
    c = 1.0 / tiny
    d = 1.0 / b
    h = d
    for i in range(1, _MAX_ITER):
        an = -i * (i - a)
        b += 2.0
        d = an * d + b
        if abs(d) < tiny:
            d = tiny
        c = b + an / c
        if abs(c) < tiny:
            c = tiny
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < _EPS:
            break
    return math.exp(-x + a * math.log(x) - math.lgamma(a)) * h


def gamma_cdf(x: float, shape: float, scale: float) -> float:
    """CDF of Gamma(shape, scale) at x."""
    if x <= 0 or shape <= 0 or scale <= 0:
        return 0.0
    z = x / scale
    if z < shape + 1.0:
        return min(1.0, max(0.0, _gamma_series(shape, z)))
    return min(1.0, max(0.0, 1.0 - _gamma_cf(shape, z)))


# ── discrete building blocks ───────────────────────────────────────────────

def poisson_pmf(mean: float, k_max: int) -> list[float]:
    mean = max(mean, 1e-9)
    return [math.exp(k * math.log(mean) - mean - math.lgamma(k + 1)) for k in range(k_max + 1)]


def negbin_pmf(mean: float, var: float, k_max: int) -> list[float]:
    """Negative binomial with the given mean/variance (Poisson when var <= mean)."""
    mean = max(mean, 1e-9)
    if var <= mean * 1.0001:
        return poisson_pmf(mean, k_max)
    r = mean * mean / (var - mean)
    p = r / (r + mean)  # success prob in the "failures before r successes" form
    out = []
    log_p, log_q = math.log(p), math.log1p(-p)
    for k in range(k_max + 1):
        out.append(math.exp(
            math.lgamma(k + r) - math.lgamma(r) - math.lgamma(k + 1) + r * log_p + k * log_q
        ))
    return out


def binomial_pmf(n: int, p: float) -> list[float]:
    p = min(max(p, 0.0), 1.0)
    if p <= 0.0:
        return [1.0] + [0.0] * n
    if p >= 1.0:
        return [0.0] * n + [1.0]
    lp, lq = math.log(p), math.log1p(-p)
    return [
        math.exp(math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1) + k * lp + (n - k) * lq)
        for k in range(n + 1)
    ]


def thinned_pmf(trials_pmf: Sequence[float], success_p: float) -> list[float]:
    """Distribution of successes when trials ~ trials_pmf and each succeeds w.p. p.

    Receptions = targets thinned by catch rate; completions = attempts thinned
    by completion rate. Exact mixture, no normal approximation.
    """
    n_max = len(trials_pmf) - 1
    out = [0.0] * (n_max + 1)
    for n, pn in enumerate(trials_pmf):
        if pn < 1e-12:
            continue
        for k, pk in enumerate(binomial_pmf(n, success_p)):
            out[k] += pn * pk
    return out


# ── serializable distributions ─────────────────────────────────────────────

def gamma_from_moments(mean: float, sd: float) -> dict:
    mean = max(float(mean), 0.05)
    sd = max(float(sd), 0.05)
    shape = (mean / sd) ** 2
    scale = sd * sd / mean
    return {"kind": "gamma", "shape": round(shape, 6), "scale": round(scale, 6)}


def normal_cdf(x: float, mean: float, sd: float) -> float:
    if sd <= 0:
        return 1.0 if x >= mean else 0.0
    return 0.5 * (1.0 + math.erf((x - mean) / (sd * math.sqrt(2.0))))


def mix_from_moments(mean: float, sd: float, gamma_weight: float) -> dict:
    """Gamma/normal blend with shared moments (``gamma_weight`` 1 = pure gamma)."""
    g = gamma_from_moments(mean, sd)
    w = min(max(float(gamma_weight), 0.0), 1.0)
    if w >= 1.0:
        return g
    return {"kind": "mix", "w": round(w, 4), "mean": round(max(float(mean), 0.05), 6),
            "sd": round(max(float(sd), 0.05), 6), "shape": g["shape"], "scale": g["scale"]}


def pmf_dist(pmf: Sequence[float], tail_tol: float = 1e-6) -> dict:
    """Trim a PMF's negligible tail; keep the trimmed mass as ``tail``."""
    probs = [max(0.0, float(p)) for p in pmf]
    total = sum(probs)
    if total <= 0:
        return {"kind": "pmf", "pmf": [1.0], "tail": 0.0}
    probs = [p / total for p in probs]
    # Cut where the remaining upper mass is negligible.
    cum = 0.0
    cut = len(probs)
    for i, p in enumerate(probs):
        cum += p
        if 1.0 - cum < tail_tol:
            cut = i + 1
            break
    kept = probs[:cut]
    tail = max(0.0, 1.0 - sum(kept))
    return {"kind": "pmf", "pmf": [round(p, 8) for p in kept], "tail": round(tail, 8)}


def cdf_int(dist: dict, n: int) -> float:
    """P(Y <= n) for integer n."""
    if n < 0:
        return 0.0
    if dist["kind"] == "gamma":
        return gamma_cdf(n + 0.5, dist["shape"], dist["scale"])
    if dist["kind"] == "mix":
        w = dist["w"]
        return w * gamma_cdf(n + 0.5, dist["shape"], dist["scale"]) +             (1.0 - w) * normal_cdf(n + 0.5, dist["mean"], dist["sd"])
    pmf = dist["pmf"]
    k_max = len(pmf) - 1
    # The trimmed tail mass is placed at K+1 (it is < 1e-6 by construction).
    if n > k_max:
        return 1.0
    return min(1.0, float(sum(pmf[: n + 1])))


def mean_of(dist: dict) -> float:
    if dist["kind"] == "gamma":
        return dist["shape"] * dist["scale"]
    if dist["kind"] == "mix":
        return dist["mean"]
    pmf = dist["pmf"]
    return float(sum(i * p for i, p in enumerate(pmf)) + dist.get("tail", 0.0) * len(pmf))


def sd_of(dist: dict) -> float:
    if dist["kind"] == "gamma":
        return math.sqrt(dist["shape"]) * dist["scale"]
    if dist["kind"] == "mix":
        return dist["sd"]
    pmf = dist["pmf"]
    m = mean_of(dist)
    v = sum((i - m) ** 2 * p for i, p in enumerate(pmf))
    return math.sqrt(max(v, 0.0))


def quantile(dist: dict, q: float) -> float:
    """Smallest integer n with P(Y <= n) >= q."""
    q = min(max(q, 0.0), 1.0)
    lo, hi = 0, 1
    while cdf_int(dist, hi) < q and hi < 10_000:
        hi *= 2
    while lo < hi:
        mid = (lo + hi) // 2
        if cdf_int(dist, mid) >= q:
            hi = mid
        else:
            lo = mid + 1
    return float(lo)


def line_probabilities(dist: dict, line: float) -> dict:
    """{over, under, push} for a posted line (integer-valued outcome)."""
    line = float(line)
    if abs(line - round(line)) < 1e-9:
        L = int(round(line))
        under = cdf_int(dist, L - 1)
        at_or_below = cdf_int(dist, L)
        push = max(0.0, at_or_below - under)
        over = max(0.0, 1.0 - at_or_below)
    else:
        f = math.floor(line)
        under = cdf_int(dist, f)
        over = max(0.0, 1.0 - under)
        push = 0.0
    return {"over": over, "under": under, "push": push}
