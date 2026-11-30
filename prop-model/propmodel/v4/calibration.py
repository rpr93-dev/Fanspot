"""Probability calibration interface for V4 pick probabilities.

No fitted calibration ships with V4: the repository holds no historical
sportsbook lines with outcomes, so a pick-probability map cannot be fitted
honestly here. The default is the identity map. The fitting functions are
implemented and unit-tested on synthetic data so Muse (or a future run on the
tracker's settled picks) can fit one and pass it via ``V4Config.calibration_path``:

    {"method": "isotonic", "x": [...], "y": [...]}      piecewise-linear map
    {"method": "platt", "a": float, "b": float}          logit(p') = a*logit(p) + b

Fit only on picks strictly earlier than the period being evaluated.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from pathlib import Path


def _logit(p: float) -> float:
    p = min(max(p, 1e-6), 1 - 1e-6)
    return math.log(p / (1 - p))


@dataclass
class Calibrator:
    method: str = "identity"
    x: list[float] = field(default_factory=list)
    y: list[float] = field(default_factory=list)
    a: float = 1.0
    b: float = 0.0

    @classmethod
    def identity(cls) -> "Calibrator":
        return cls()

    @classmethod
    def load(cls, path: str | None) -> "Calibrator":
        if not path:
            return cls.identity()
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        method = raw.get("method")
        if method == "isotonic":
            return cls(method="isotonic", x=[float(v) for v in raw["x"]], y=[float(v) for v in raw["y"]])
        if method == "platt":
            return cls(method="platt", a=float(raw["a"]), b=float(raw["b"]))
        raise ValueError(f"unknown calibration method {method!r}")

    def apply(self, p: float) -> float:
        if self.method == "platt":
            z = self.a * _logit(p) + self.b
            return 1.0 / (1.0 + math.exp(-z))
        if self.method == "isotonic" and self.x:
            if p <= self.x[0]:
                return self.y[0]
            if p >= self.x[-1]:
                return self.y[-1]
            for i in range(1, len(self.x)):
                if p <= self.x[i]:
                    x0, x1, y0, y1 = self.x[i - 1], self.x[i], self.y[i - 1], self.y[i]
                    t = 0.0 if x1 == x0 else (p - x0) / (x1 - x0)
                    return y0 + t * (y1 - y0)
        return p


def fit_isotonic(p: list[float], won: list[int]) -> Calibrator:
    """Pool-adjacent-violators fit of P(win) on predicted p (non-decreasing)."""
    pairs = sorted(zip(p, won))
    blocks: list[list[float]] = []  # [sum_y, count, min_x, max_x]
    for x, y in pairs:
        blocks.append([float(y), 1.0, x, x])
        while len(blocks) > 1 and blocks[-2][0] / blocks[-2][1] > blocks[-1][0] / blocks[-1][1]:
            s, c, lo, _ = blocks.pop(-2)
            blocks[-1][0] += s
            blocks[-1][1] += c
            blocks[-1][2] = lo
    xs = [(b[2] + b[3]) / 2 for b in blocks]
    ys = [b[0] / b[1] for b in blocks]
    return Calibrator(method="isotonic", x=xs, y=ys)


def fit_platt(p: list[float], won: list[int], iters: int = 500, lr: float = 0.1) -> Calibrator:
    """Logistic recalibration on logit(p) by plain gradient descent."""
    a, b = 1.0, 0.0
    zs = [_logit(v) for v in p]
    n = max(len(zs), 1)
    for _ in range(iters):
        ga = gb = 0.0
        for z, y in zip(zs, won):
            q = 1.0 / (1.0 + math.exp(-(a * z + b)))
            ga += (q - y) * z
            gb += q - y
        a -= lr * ga / n
        b -= lr * gb / n
    return Calibrator(method="platt", a=a, b=b)
