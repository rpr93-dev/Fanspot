"""V6 Stages 2–3: baselines, direct point models, quantile heads + split conformal.

One model per stat (loss scales differ by two orders of magnitude). Imputation
lives inside the pipeline, so medians are learned on the training fold only.
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd

from .config import V6Config
from .features import STAT_PLAN, TARGET_COL

ELIGIBLE_MIN = {"attempts": 20.0, "carries": 8.0, "targets": 3.0}


# ── eligibility + baselines ────────────────────────────────────────────────

def eligible(m: pd.DataFrame, stat: str, min_games: int = 3) -> pd.DataFrame:
    """Rows a prop would plausibly be posted for — PREGAME usage only."""
    _, den, positions = STAT_PLAN[stat]
    vol = {"attempts": "vol_attempts_ewm8", "carries": "vol_carries_ewm8", "targets": "vol_targets_ewm8"}[den]
    ok = m["position"].isin(positions) & (m["games_in_window"] >= min_games) & (m[vol] >= ELIGIBLE_MIN[den])
    return m[ok]


def add_baselines(table: pd.DataFrame, stat: str) -> pd.DataFrame:
    """last3 / last5 / weighted8 (half-life 8) / season mean of the stat itself,
    strictly prior games (B1–B4)."""
    col = TARGET_COL[stat]
    t = table.sort_values(["player_id", "kickoff_utc"]).copy()
    g = t.groupby("player_id")[col]
    prev = g.shift(1)
    t["base_last3"] = prev.groupby(t["player_id"]).rolling(3, min_periods=1).mean().reset_index(level=0, drop=True)
    t["base_last5"] = prev.groupby(t["player_id"]).rolling(5, min_periods=1).mean().reset_index(level=0, drop=True)
    w = 0.5 ** (np.arange(8)[::-1] / 8.0)

    def w8(x):
        x = np.asarray(x, float)
        ww = w[8 - len(x):]
        m = ~np.isnan(x)
        return float(np.sum(x[m] * ww[m]) / np.sum(ww[m])) if m.any() else np.nan
    t["base_weighted8"] = prev.groupby(t["player_id"]).rolling(8, min_periods=1).apply(w8, raw=True).reset_index(level=0, drop=True)
    t["base_season_mean"] = prev.groupby([t["player_id"], t["season"]]).expanding().mean().reset_index(level=[0, 1], drop=True)
    return t


def conformal_d(q_lo, q_hi, y, alpha: float) -> float:
    """Split-conformal margin (CQR): E_i = max(q_lo - y, y - q_hi);
    d = the ceil((n+1)(1-alpha))/n empirical quantile of E. Marginal coverage
    >= 1 - alpha under exchangeability (Romano et al. 2019)."""
    E = np.maximum(np.asarray(q_lo, float) - np.asarray(y, float), np.asarray(y, float) - np.asarray(q_hi, float))
    n = len(E)
    level = min(1.0, math.ceil((n + 1) * (1 - alpha)) / n)
    return float(np.quantile(E, level, method="higher"))


# ── point models ───────────────────────────────────────────────────────────

def make_point(kind: str, cfg: V6Config):
    if kind == "elasticnet":
        from sklearn.impute import SimpleImputer
        from sklearn.linear_model import ElasticNet
        from sklearn.pipeline import make_pipeline
        from sklearn.preprocessing import StandardScaler
        return make_pipeline(SimpleImputer(strategy="median", keep_empty_features=True), StandardScaler(),
                             ElasticNet(**cfg.elasticnet))
    if kind == "lightgbm":
        from lightgbm import LGBMRegressor
        return LGBMRegressor(objective="regression", **cfg.lightgbm)
    raise ValueError(kind)


def make_quantile(alpha: float, cfg: V6Config):
    from lightgbm import LGBMRegressor
    return LGBMRegressor(objective="quantile", alpha=alpha, **cfg.lightgbm)


def X(df: pd.DataFrame, cfg: V6Config) -> pd.DataFrame:
    return df[list(cfg.features)].astype(float)


class StatModel:
    """Fitted per-stat bundle: point model, quantile heads, conformal d."""

    def __init__(self, stat: str, cfg: V6Config, point_kind: str):
        self.stat, self.cfg, self.point_kind = stat, cfg, point_kind
        self.point = None
        self.qheads: dict[float, object] = {}
        self.conformal_d: float = 0.0
        self.meta: dict = {}

    def fit(self, train: pd.DataFrame) -> "StatModel":
        y = train["actual"].to_numpy(float)
        Xt = X(train, self.cfg)
        self.point = make_point(self.point_kind, self.cfg).fit(Xt, y)
        for a in self.cfg.quantiles:
            self.qheads[a] = make_quantile(a, self.cfg).fit(Xt, y)
        self.meta["n_train"] = int(len(train))
        return self

    def raw_quantiles(self, df: pd.DataFrame) -> np.ndarray:
        Xt = X(df, self.cfg)
        q = np.column_stack([self.qheads[a].predict(Xt) for a in self.cfg.quantiles])
        q = np.sort(q, axis=1)            # monotone repair (non-crossing)
        return np.clip(q, 0.0, None)

    def calibrate(self, cal: pd.DataFrame) -> "StatModel":
        """Split-conformal (CQR, Romano et al. 2019) for the central
        (1 - conformal_alpha) interval built from (q_lo, q_hi).

        Guarantee: MARGINAL coverage under exchangeability of calibration and
        test rows. Weekly NFL data is not exchangeable over time; coverage is
        therefore measured on a later block, not assumed."""
        lo_i, hi_i = self._interval_idx()
        q = self.raw_quantiles(cal)
        y = cal["actual"].to_numpy(float)
        self.conformal_d = conformal_d(q[:, lo_i], q[:, hi_i], y, self.cfg.conformal_alpha)
        self.meta["n_cal"] = int(len(y))
        return self

    def _interval_idx(self):
        qs = list(self.cfg.quantiles)
        a = self.cfg.conformal_alpha / 2
        return qs.index(round(a, 2)), qs.index(round(1 - a, 2))

    def predict(self, df: pd.DataFrame) -> dict:
        mean = self.point.predict(X(df, self.cfg))
        q = self.raw_quantiles(df)
        lo_i, hi_i = self._interval_idx()
        adj = q.copy()
        # Conformal shift applied to the interval quantiles and the tails beyond them;
        # re-sorted so the CDF stays monotone.
        for i, a in enumerate(self.cfg.quantiles):
            if a <= self.cfg.quantiles[lo_i]:
                adj[:, i] = q[:, i] - self.conformal_d
            elif a >= self.cfg.quantiles[hi_i]:
                adj[:, i] = q[:, i] + self.conformal_d
        adj = np.clip(np.sort(adj, axis=1), 0.0, None)
        return {"mean": np.clip(mean, 0.0, None), "quantiles": adj, "raw_quantiles": q}


# ── distribution / probabilities ───────────────────────────────────────────

def cdf_from_quantiles(qv: np.ndarray, taus, y: float) -> float:
    """Piecewise-linear CDF through (q_k, tau_k); linear tails to tau=0 at
    max(0, q_min - 2*(q_2 - q_1)) and tau=1 at q_max + 2*(q_K - q_{K-1})."""
    t = np.asarray(taus, float)
    q = np.asarray(qv, float)
    lo = max(0.0, q[0] - 2 * max(q[1] - q[0], 1e-6))
    hi = q[-1] + 2 * max(q[-1] - q[-2], 1e-6)
    xs = np.concatenate([[lo], q, [hi]])
    ts = np.concatenate([[0.0], t, [1.0]])
    # strictly increasing x for interpolation
    xs = np.maximum.accumulate(xs + np.arange(len(xs)) * 1e-9)
    if y <= xs[0]:
        return 0.0
    if y >= xs[-1]:
        return 1.0
    return float(np.interp(y, xs, ts))


def line_probabilities(qv, taus, line: float) -> dict:
    """Push-aware (handoff §5.8): eps = 0.5 for whole-number lines, else 0."""
    L = float(line)
    eps = 0.5 if abs(L - round(L)) < 1e-9 else 0.0
    f_hi = cdf_from_quantiles(qv, taus, L + eps)
    f_lo = cdf_from_quantiles(qv, taus, L - eps)
    push = max(0.0, f_hi - f_lo) if eps > 0 else 0.0
    live = 1.0 - push
    if live <= 1e-12:
        return {"over": 0.0, "under": 0.0, "push": 1.0}
    over = (1.0 - f_hi) / live
    under = f_lo / live if eps > 0 else f_hi / live
    s = over + under
    return {"over": over / s, "under": under / s, "push": push}


def crps_quantile(y: np.ndarray, q: np.ndarray, taus) -> np.ndarray:
    """CRPS ≈ (2/K) Σ_k pinball_{τk}(y, q_k)."""
    taus = np.asarray(taus, float)
    diff = y[:, None] - q
    pin = np.where(diff >= 0, taus * diff, (taus - 1) * diff)
    return 2.0 * pin.mean(axis=1)
