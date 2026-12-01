"""Residual / market-relative models (V5, Phase 3.3).

Question: do the independent features carry information BEYOND the
pregame DraftKings market? Two complementary targets, both relative to the
market so the market is the baseline the features must beat:

- ``logistic``: P(over | no push) with ``logit p = a + c*logit p_market + sum b_j x_j``.
  ``c`` near 1 and ``b`` near 0 => the features add nothing.
- ``linear``:   ``(actual - line) / scale = a + sum b_j x_j`` (ridge). The
  intercept captures a systematic line bias (lines are medians, not means).

Features are standardized on the TRAINING rows only (stored with the model)
and L2-penalized, so weak signals shrink to zero — the honest default when
samples are a few thousand picks. Gradient boosting was not implemented:
with ~2.5k decisive rows and no dependency budget the variance/overfit risk
is high and it would not answer the "is there incremental signal" question
more reliably than a penalized linear model (see REPORT_V5.md).

Default feature set (all computable before kickoff from the V5 row + line):
``model_edge_z`` (model mean - line)/sd, ``model_logit_over`` (logit of the
model P(over)), ``rel_line_gap`` (mean-line)/line, ``vol_change``
(expected volume / recent volume - 1), ``eff_shrink`` (weight on own
efficiency), ``opponent_factor - 1``, ``script_factor - 1``,
``role_uncertain`` (0/1), ``thin_history`` (0/1), ``n_games``.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone

import numpy as np

from .calibration import _logit, _sigmoid, fit_logistic

SCHEMA = "fanspot-residual/1"
DEFAULT_FEATURES = ("model_edge_z", "model_logit_over", "rel_line_gap", "vol_change", "eff_shrink",
                    "opponent_dev", "script_dev", "role_uncertain", "thin_history", "n_games")


def _matrix(rows, features, mu=None, sd=None):
    X = np.array([[float(r.get(f) or 0.0) for f in features] for r in rows], dtype=float)
    if mu is None:
        mu = X.mean(axis=0) if len(X) else np.zeros(len(features))
        sd = X.std(axis=0) if len(X) else np.ones(len(features))
        sd = np.where(sd > 1e-9, sd, 1.0)
    return (X - mu) / sd, mu, sd


def fit(rows: list[dict], kind: str = "logistic", features=DEFAULT_FEATURES, ridge: float = 5.0) -> dict:
    """Fit on rows with ``kickoff`` + target (``over_won`` 0/1 for logistic,
    ``actual`` and ``line`` for linear) + ``p_market_over`` (logistic)."""
    features = tuple(features)
    if kind == "logistic":
        rows = [r for r in rows if r.get("over_won") in (0, 1) and r.get("p_market_over") is not None]
    else:
        rows = [r for r in rows if r.get("actual") is not None and r.get("line")]
    Z, mu, sd = _matrix(rows, features)
    model = {"schema": SCHEMA, "kind": kind, "features": list(features), "ridge": ridge,
             "n_train": len(rows), "trained_through": max((r["kickoff"] for r in rows), default=None),
             "mu": mu.tolist(), "sd": sd.tolist(),
             "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    if len(rows) < 100:
        model.update({"kind": "none", "note": f"only {len(rows)} rows; not fitted"})
    elif kind == "logistic":
        lm = _logit([r["p_market_over"] for r in rows])
        X = np.column_stack([np.ones(len(rows)), lm, Z])
        y = np.array([r["over_won"] for r in rows], dtype=float)
        # Prior: intercept 0, market slope 1, features 0 — i.e. "the market".
        prior = np.concatenate([[0.0, 1.0], np.zeros(len(features))])
        b = fit_logistic(X, y, ridge=ridge, prior=prior)
        model["coef"] = b.tolist()
    else:
        scale = np.array([max(abs(float(r["line"])), 1.0) for r in rows])
        y = (np.array([float(r["actual"]) for r in rows]) - np.array([float(r["line"]) for r in rows])) / scale
        X = np.column_stack([np.ones(len(rows)), Z])
        pen = np.diag([1e-9] + [ridge] * len(features))
        b = np.linalg.solve(X.T @ X + pen, X.T @ y)
        model["coef"] = b.tolist()
    body = {k: v for k, v in model.items() if k != "created_at"}
    model["version"] = hashlib.sha256(json.dumps(body, sort_keys=True, default=str).encode()).hexdigest()[:12]
    return model


def predict(model: dict, row: dict) -> float | None:
    """logistic: P(over | no push); linear: predicted (actual - line) in stat units."""
    if not model or model.get("kind") in (None, "none"):
        return None
    Z, _, _ = _matrix([row], model["features"], np.array(model["mu"]), np.array(model["sd"]))
    b = np.array(model["coef"])
    if model["kind"] == "logistic":
        if row.get("p_market_over") is None:
            return None
        x = np.concatenate([[1.0, float(_logit([row["p_market_over"]])[0])], Z[0]])
        return float(_sigmoid(x @ b))
    x = np.concatenate([[1.0], Z[0]])
    return float(x @ b) * max(abs(float(row["line"])), 1.0)


def walk_forward(rows: list[dict], kind: str = "logistic", week_key=lambda r: r["kickoff"][:10],
                 min_train: int = 300, **kw) -> list[dict]:
    rows = sorted(rows, key=lambda r: r["kickoff"])
    groups: dict = {}
    for r in rows:
        groups.setdefault(week_key(r), []).append(r)
    out = []
    for key in sorted(groups, key=lambda k: min(r["kickoff"] for r in groups[k])):
        g = groups[key]
        start = min(r["kickoff"] for r in g)
        train = [r for r in rows if r["kickoff"] < start]
        model = fit(train, kind, **kw) if len(train) >= min_train else None
        for r in g:
            out.append({**r, "pred": predict(model, r) if model else None,
                        "model_version": model.get("version") if model else None})
    return out
