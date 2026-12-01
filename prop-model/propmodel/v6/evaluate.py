"""V6 evaluation: per-stat metrics (never pooled), paired game-clustered
bootstrap, Diebold–Mariano with cluster-robust variance, Brier (Murphy)
decomposition, incremental log loss vs a benchmark probability."""

from __future__ import annotations

import math

import numpy as np
import pandas as pd


def point_metrics(y, pred) -> dict:
    y, p = np.asarray(y, float), np.asarray(pred, float)
    e = p - y
    return {"n": int(len(y)), "mae": float(np.mean(np.abs(e))), "rmse": float(math.sqrt(np.mean(e ** 2))),
            "bias": float(np.mean(e))}


def paired_cluster_ci(loss_a, loss_b, clusters, n_boot: int = 1000, seed: int = 0) -> dict:
    """Mean(loss_a - loss_b) with a 95 % bootstrap CI resampling whole clusters."""
    d = np.asarray(loss_a, float) - np.asarray(loss_b, float)
    cl = pd.Series(clusters).astype(str).to_numpy()
    uniq, inv = np.unique(cl, return_inverse=True)
    sums = np.bincount(inv, weights=d, minlength=len(uniq))
    cnts = np.bincount(inv, minlength=len(uniq)).astype(float)
    rng = np.random.default_rng(seed)
    stats = []
    for _ in range(n_boot):
        idx = rng.integers(0, len(uniq), len(uniq))
        stats.append(sums[idx].sum() / cnts[idx].sum())
    lo, hi = np.percentile(stats, [2.5, 97.5])
    return {"mean_diff": float(d.mean()), "ci": [float(lo), float(hi)], "n": int(len(d)), "clusters": int(len(uniq))}


def diebold_mariano(loss_a, loss_b, clusters) -> dict:
    """DM statistic on per-row loss differentials, cluster-robust variance
    (sum of within-cluster differentials)."""
    d = np.asarray(loss_a, float) - np.asarray(loss_b, float)
    cl = pd.Series(clusters).astype(str).to_numpy()
    dbar = d.mean()
    g = pd.Series(d - dbar).groupby(cl).sum().to_numpy()
    var = float(np.sum(g ** 2)) / len(d) ** 2
    z = dbar / math.sqrt(var) if var > 0 else float("nan")
    p = math.erfc(abs(z) / math.sqrt(2)) if not math.isnan(z) else float("nan")
    return {"dm_z": float(z), "p_value": float(p)}


def brier_decomposition(p, y, bins: int = 10) -> dict:
    """Brier = REL − RES + UNC (Murphy 1973), equal-width bins."""
    p, y = np.clip(np.asarray(p, float), 0, 1), np.asarray(y, float)
    ybar = y.mean()
    rel = res = 0.0
    edges = np.linspace(0, 1, bins + 1)
    idx = np.clip(np.digitize(p, edges[1:-1]), 0, bins - 1)
    for k in range(bins):
        m = idx == k
        if m.any():
            w = m.mean()
            rel += w * (p[m].mean() - y[m].mean()) ** 2
            res += w * (y[m].mean() - ybar) ** 2
    return {"brier": float(np.mean((p - y) ** 2)), "reliability": float(rel), "resolution": float(res),
            "uncertainty": float(ybar * (1 - ybar))}


def log_loss_rows(p, y) -> np.ndarray:
    p = np.clip(np.asarray(p, float), 1e-6, 1 - 1e-6)
    y = np.asarray(y, float)
    return -(y * np.log(p) + (1 - y) * np.log(1 - p))


def incremental_log_loss(p_model, p_market, y, clusters) -> dict:
    """ΔLL = LL(model) − LL(market); negative = the model adds information."""
    return paired_cluster_ci(log_loss_rows(p_model, y), log_loss_rows(p_market, y), clusters)


def holm(pvals: dict) -> dict:
    """Holm step-down adjusted p-values."""
    items = sorted(pvals.items(), key=lambda kv: kv[1])
    m = len(items)
    out, running = {}, 0.0
    for i, (k, p) in enumerate(items):
        running = max(running, min(1.0, (m - i) * p))
        out[k] = running
    return out
