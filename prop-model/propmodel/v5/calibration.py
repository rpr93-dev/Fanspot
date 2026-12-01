"""Sportsbook-relative probability calibration for V5 (Phase 2).

This calibrates P(pick wins | no push) against SETTLED outcomes at real
lines. It is a different problem from prediction-interval calibration (V4
tuned interval coverage on outcomes alone); improving one does not imply the
other. Muse's V4 table (predicted 70–75 % -> realized 46.8 %, n=126) is the
symptom this addresses.

Input rows (one per settled pick, pushes EXCLUDED because the target is the
win probability conditional on no push)::

    {"kickoff": ISO, "stat": str, "p": float, "won": 0|1, "p_market": float?}

``p`` is the model's raw P(win | no push) for the side it picked; ``p_market``
the no-vig market probability of that side (optional; required by the
``market`` method).

Methods (all fitted by penalized maximum likelihood with numpy only):

- ``platt``        logit p' = a + b logit p                       (Platt 1999)
- ``beta``         logit p' = a + b ln p + c (-ln(1-p))           (Kull et al. 2017)
- ``isotonic``     monotone step map (PAV)                        (Zadrozny & Elkan 2002)
- ``shrink``       p' = 0.5 + lam (p - 0.5), lam in [0, 1.5]
- ``hierarchical`` per-stat Platt with a Gaussian prior centred on the pooled
                   Platt fit (ridge toward pooled; strength ``tau`` pseudo-rows)
- ``market``       logit p' = a + b logit p + c logit p_market    (market-informed)

Chronology: :func:`walk_forward` fits on rows whose kickoff is strictly
before each evaluation week and applies to that week only; the returned
out-of-sample probabilities are the only ones that may be reported as
"calibrated performance". :func:`fit` + :func:`save` produce a deployable map
stamped with ``trained_through`` (the latest kickoff in the training rows).
"""

from __future__ import annotations

import hashlib
import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

import numpy as np

SCHEMA = "fanspot-calibration/1"
METHODS = ("platt", "beta", "isotonic", "shrink", "hierarchical", "market")
MIN_TRAIN = 150  # below this, calibration falls back to identity (reported as such)


def _logit(p):
    p = np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)
    return np.log(p / (1 - p))


def _sigmoid(z):
    return 1.0 / (1.0 + np.exp(-np.asarray(z, dtype=float)))


def fit_logistic(X: np.ndarray, y: np.ndarray, ridge: float = 1e-3,
                 prior: np.ndarray | None = None, penalize_intercept: bool = False,
                 iters: int = 100) -> np.ndarray:
    """Newton/IRLS for L2-penalized logistic regression.

    Penalty ``ridge * ||beta - prior||^2`` (intercept excluded unless asked)."""
    X = np.asarray(X, dtype=float)
    y = np.asarray(y, dtype=float)
    n, k = X.shape
    beta = np.zeros(k) if prior is None else np.array(prior, dtype=float)
    mu0 = np.zeros(k) if prior is None else np.array(prior, dtype=float)
    pen = np.full(k, ridge)
    if not penalize_intercept:
        pen[0] = 1e-9
    for _ in range(iters):
        p = _sigmoid(X @ beta)
        w = np.clip(p * (1 - p), 1e-9, None)
        grad = X.T @ (p - y) + 2 * pen * (beta - mu0)
        H = (X * w[:, None]).T @ X + np.diag(2 * pen)
        step = np.linalg.solve(H, grad)
        beta = beta - step
        if np.max(np.abs(step)) < 1e-9:
            break
    return beta


def _features(method: str, p, p_market=None) -> np.ndarray:
    p = np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)
    one = np.ones_like(p)
    if method in ("platt", "hierarchical"):
        return np.column_stack([one, _logit(p)])
    if method == "beta":
        return np.column_stack([one, np.log(p), -np.log(1 - p)])
    if method == "market":
        pm = np.clip(np.asarray(p_market, dtype=float), 1e-6, 1 - 1e-6)
        return np.column_stack([one, _logit(p), _logit(pm)])
    raise ValueError(method)


def _pav(x, y):
    order = np.argsort(x)
    xs, ys = np.asarray(x)[order], np.asarray(y, dtype=float)[order]
    blocks = []  # [sum_y, n, x_lo, x_hi]
    for xi, yi in zip(xs, ys):
        blocks.append([yi, 1.0, xi, xi])
        while len(blocks) > 1 and blocks[-2][0] / blocks[-2][1] > blocks[-1][0] / blocks[-1][1]:
            s, c, lo, _ = blocks.pop(-2)
            blocks[-1][0] += s
            blocks[-1][1] += c
            blocks[-1][2] = lo
    return [(b[2] + b[3]) / 2 for b in blocks], [b[0] / b[1] for b in blocks]


def fit(rows: list[dict], method: str, tau: float = 50.0, ridge: float = 1e-3) -> dict:
    """Fit one calibration map. Returns the serializable model dict."""
    if method not in METHODS:
        raise ValueError(f"method must be one of {METHODS}")
    rows = [r for r in rows if r.get("won") in (0, 1) and r.get("p") is not None]
    if method == "market":
        rows = [r for r in rows if r.get("p_market") is not None]
    trained_through = max((r["kickoff"] for r in rows), default=None)
    base = {"schema": SCHEMA, "method": method, "n_train": len(rows), "trained_through": trained_through,
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    if len(rows) < MIN_TRAIN:
        base.update({"method": "identity", "requested_method": method,
                     "note": f"only {len(rows)} training rows (< {MIN_TRAIN}); identity map"})
        return _stamp(base)
    p = np.array([r["p"] for r in rows], dtype=float)
    y = np.array([r["won"] for r in rows], dtype=float)
    if method == "isotonic":
        xs, ys = _pav(p, y)
        base["params"] = {"x": [float(v) for v in xs], "y": [float(v) for v in ys]}
    elif method == "shrink":
        grid = np.linspace(0.0, 1.5, 301)
        ll = [np.sum(y * np.log(np.clip(0.5 + g * (p - 0.5), 1e-6, 1 - 1e-6))
                     + (1 - y) * np.log(np.clip(0.5 - g * (p - 0.5), 1e-6, 1 - 1e-6))) for g in grid]
        base["params"] = {"lam": float(grid[int(np.argmax(ll))])}
    elif method == "hierarchical":
        pooled = fit_logistic(_features("platt", p), y, ridge=ridge)
        by_stat = {}
        for stat in sorted({r.get("stat") for r in rows}):
            idx = [i for i, r in enumerate(rows) if r.get("stat") == stat]
            Xi = _features("platt", p[idx])
            # Gaussian prior centred on the pooled fit, strength tau pseudo-rows
            # (scaled by the per-row Fisher weight ~ 1/4 at p ~ 0.5).
            b = fit_logistic(Xi, y[idx], ridge=tau / 8.0, prior=pooled, penalize_intercept=True)
            by_stat[stat] = {"a": float(b[0]), "b": float(b[1]), "n": len(idx)}
        base["params"] = {"pooled": {"a": float(pooled[0]), "b": float(pooled[1])}, "by_stat": by_stat, "tau": tau}
    else:
        pm = [r.get("p_market") for r in rows] if method == "market" else None
        b = fit_logistic(_features(method, p, pm), y, ridge=ridge)
        base["params"] = {"coef": [float(v) for v in b]}
    return _stamp(base)


def _stamp(model: dict) -> dict:
    body = {k: v for k, v in model.items() if k not in ("created_at", "version")}
    model["version"] = hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()[:12]
    return model


def apply(model: dict | None, p: float, stat: str | None = None, p_market: float | None = None) -> float:
    """Calibrated P(win | no push). Identity when no model / unsupported input."""
    if not model or model.get("method") in (None, "identity"):
        return float(p)
    m = model["method"]
    prm = model.get("params") or {}
    p = min(max(float(p), 1e-6), 1 - 1e-6)
    if m == "isotonic":
        xs, ys = prm["x"], prm["y"]
        return float(np.interp(p, xs, ys))
    if m == "shrink":
        return float(min(max(0.5 + prm["lam"] * (p - 0.5), 1e-6), 1 - 1e-6))
    if m == "hierarchical":
        c = prm["by_stat"].get(stat) or prm["pooled"]
        return float(_sigmoid(c["a"] + c["b"] * _logit(p)))
    if m == "market":
        if p_market is None:
            return float(p)
        X = _features("market", [p], [p_market])
    else:
        X = _features(m, [p])
    return float(_sigmoid(X @ np.array(prm["coef"]))[0])


def save(model: dict, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(model, indent=1), encoding="utf-8")
    return path


def load(path: str | Path | None) -> dict | None:
    if not path:
        return None
    m = json.loads(Path(path).read_text(encoding="utf-8"))
    if m.get("schema") != SCHEMA:
        raise ValueError(f"{path}: not a {SCHEMA} calibration file")
    return m


# ── evaluation ─────────────────────────────────────────────────────────────

def metrics(p: Iterable[float], won: Iterable[int], bins: int = 10) -> dict:
    p = np.clip(np.asarray(list(p), dtype=float), 1e-6, 1 - 1e-6)
    y = np.asarray(list(won), dtype=float)
    if len(p) == 0:
        return {"n": 0}
    edges = np.linspace(0, 1, bins + 1)
    rel = []
    ece = 0.0
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p < hi if hi < 1 else p <= hi)
        if m.sum():
            rel.append({"lo": round(float(lo), 2), "hi": round(float(hi), 2), "n": int(m.sum()),
                        "mean_pred": float(p[m].mean()), "realized": float(y[m].mean())})
            ece += m.sum() / len(p) * abs(p[m].mean() - y[m].mean())
    try:
        coef = fit_logistic(np.column_stack([np.ones_like(p), _logit(p)]), y, ridge=1e-6)
        intercept, slope = float(coef[0]), float(coef[1])
    except np.linalg.LinAlgError:
        intercept = slope = float("nan")
    return {
        "n": int(len(p)),
        "brier": float(np.mean((p - y) ** 2)),
        "log_loss": float(-np.mean(y * np.log(p) + (1 - y) * np.log(1 - p))),
        "ece": float(ece),
        "calibration_slope": slope,
        "calibration_intercept": intercept,
        "mean_pred": float(p.mean()),
        "win_rate": float(y.mean()),
        "reliability": rel,
    }


def walk_forward(rows: list[dict], method: str, week_key=lambda r: r["kickoff"][:10],
                 min_train: int = MIN_TRAIN, **kw) -> list[dict]:
    """Out-of-sample calibrated probabilities, week by week.

    ``week_key`` groups evaluation rows (default: kickoff date; pass the
    tracker's ``weekStart`` for NFL weeks). Each group is calibrated by a map
    fitted ONLY on rows whose kickoff is strictly before the group's earliest
    kickoff. Rows before ``min_train`` training rows exist keep identity and
    are marked ``calibrated: False``.
    """
    rows = sorted([r for r in rows if r.get("won") in (0, 1)], key=lambda r: r["kickoff"])
    groups: dict = {}
    for r in rows:
        groups.setdefault(week_key(r), []).append(r)
    out = []
    for key in sorted(groups, key=lambda k: min(r["kickoff"] for r in groups[k])):
        g = groups[key]
        start = min(r["kickoff"] for r in g)
        train = [r for r in rows if r["kickoff"] < start]
        model = fit(train, method, **kw) if len(train) >= min_train else None
        for r in g:
            pc = apply(model, r["p"], r.get("stat"), r.get("p_market"))
            out.append({**r, "p_cal": pc, "calibrated": bool(model and model.get("method") != "identity"),
                        "calibration_version": model.get("version") if model else None,
                        "trained_through": model.get("trained_through") if model else None})
    return out
