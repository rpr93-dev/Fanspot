"""V6 market/selection, distribution, reproducibility, tracker and model tests
(handoff §9, items 8-20 + tracker §12)."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest

from propmodel import tracker as T
from propmodel.v4.selection import implied_prob
from propmodel.v5.market import devig, point_blend_mean
from propmodel.v6.config import INITIAL_FEATURES, V6Config, load_config
from propmodel.v6.features import build_table, matrix
from propmodel.v6.models import StatModel, conformal_d, crps_quantile, eligible, line_probabilities
from propmodel.v6.selection import ev, select
from tests.test_v6_leakage import synth

PRICES = [(o, u) for o in (-250, -180, -140, -120, -115, -110, -105, 100, 110, 130, 160, 220)
          for u in (-250, -180, -140, -120, -115, -110, -105, 100, 110, 130, 160, 220)
          if implied_prob(o) + implied_prob(u) > 1.0][:200]


# ── market / selection ─────────────────────────────────────────────────────

@pytest.mark.parametrize("push", [0.0, 0.07])
def test_ev_identity_at_no_vig_probabilities(push):
    assert len(PRICES) >= 60
    for o, u in PRICES:
        qo, qu = implied_prob(o), implied_prob(u)
        S = qo + qu
        po, pu = qo / S, qu / S
        eo, eu = ev(po, push, o), ev(pu, push, u)
        assert eo == pytest.approx(eu, abs=1e-12)
        assert eo == pytest.approx((1 - push) / S + push - 1, abs=1e-12)


@pytest.mark.parametrize("m", ["multiplicative", "power", "additive", "shin"])
def test_devig_even_and_sums_to_one(m):
    assert devig(-110, -110, m) == pytest.approx((0.5, 0.5))
    for o, u in PRICES:
        assert sum(devig(o, u, m)) == pytest.approx(1.0, abs=1e-9)


def test_additive_vs_shin_two_way():
    """Research claim (Clarke, Kovalchik & Ingram 2017): equivalent for two-way
    markets. Measured gap on realistic prop prices is reported, asserted < 5e-3."""
    gaps = [abs(devig(o, u, "additive")[0] - devig(o, u, "shin")[0]) for o, u in PRICES]
    assert max(gaps) < 5e-3


def test_point_blend_endpoints_exact():
    assert point_blend_mean(61.4, 55.5, 0.0) == 61.4
    assert point_blend_mean(61.4, 55.5, 1.0) == 55.5


def test_tie_returns_documented_side_and_is_stable():
    qo, qu = implied_prob(-110), implied_prob(-110)
    p = qo / (qo + qu)
    a = select(p, 0.0, 50.5, -110, -110, 52.0, 50.0, tie_side="under")
    b = select(p + 1e-12, 0.0, 50.5, -110, -110, 52.0, 50.0, tie_side="under")
    assert a["side"] == b["side"] == "under"
    assert select(p, 0.0, 50.5, -110, -110, 52.0, 50.0, tie_side="over")["side"] == "over"


def test_no_pick_without_both_prices_and_edges_reported():
    s = select(0.6, 0.0, 50.5, -110, None, 60.0, 55.0)
    assert s["side"] is None and not s["playable"] and s["reasons"] == ["missing_odds"]
    s2 = select(0.6, 0.0, 50.5, -110, -110, 60.0, 55.0)
    assert s2["side"] == "over" and s2["edge_mean"] == 9.5 and s2["edge_median"] == 4.5


# ── distribution ───────────────────────────────────────────────────────────

TAUS = list(V6Config().quantiles)


def test_quantiles_monotone_after_sort_property():
    rng = np.random.default_rng(1)
    for _ in range(200):
        q = np.sort(np.clip(rng.normal(50, 30, (5, len(TAUS))), 0, None), axis=1)
        assert np.all(np.diff(q, axis=1) >= 0)


@pytest.mark.parametrize("dist", ["normal", "gamma"])
def test_conformal_coverage_on_held_out_block(dist):
    rng = np.random.default_rng(7)
    n = 6000
    y = rng.normal(60, 20, n) if dist == "normal" else rng.gamma(2.0, 25.0, n)
    # Deliberately mis-specified (too narrow) base interval.
    lo = np.full(n, np.quantile(y, 0.25))
    hi = np.full(n, np.quantile(y, 0.75))
    d = conformal_d(lo[:3000], hi[:3000], y[:3000], 0.20)
    cov = np.mean((y[3000:] >= lo[3000:] - d) & (y[3000:] <= hi[3000:] + d))
    assert abs(cov - 0.80) <= 0.03


@pytest.mark.parametrize("line", [3.0, 3.5, 54.0, 54.5])
def test_push_aware_probabilities(line):
    q = [1, 2, 3, 4, 6, 8, 9] if line < 10 else [20, 30, 42, 55, 68, 82, 90]
    p = line_probabilities(q, TAUS, line)
    assert p["over"] + p["under"] == pytest.approx(1.0, abs=1e-9)
    if line != int(line):
        assert p["push"] == 0.0
    else:
        assert p["push"] > 0


def test_crps_zero_at_perfect_point_quantiles():
    y = np.array([10.0])
    assert crps_quantile(y, np.full((1, len(TAUS)), 10.0), TAUS)[0] == pytest.approx(0.0)


# ── reproducibility / config ───────────────────────────────────────────────

def test_feature_table_and_hash_reproducible():
    cfg = V6Config()
    a = build_table(synth(), cfg)
    b = build_table(synth(), cfg)
    pd.testing.assert_frame_equal(a[list(INITIAL_FEATURES[:20])], b[list(INITIAL_FEATURES[:20])])
    assert cfg.feature_hash() == V6Config().feature_hash()


def test_config_hash_changes_with_features_or_hyperparameters():
    base = V6Config()
    assert load_config({"features": list(INITIAL_FEATURES[:-1])}).config_hash() != base.config_hash()
    assert load_config({"lightgbm": {"num_leaves": 31}}).config_hash() != base.config_hash()
    assert load_config({"features": list(INITIAL_FEATURES[:-1])}).feature_hash() != base.feature_hash()
    with pytest.raises(ValueError):
        load_config({"features": ["not_a_feature"]})
    with pytest.raises(ValueError):
        load_config({"injury_policy": "whenever"})


def test_stat_model_fits_predicts_monotone_and_identical_twice():
    cfg = replace(V6Config(), lightgbm={**V6Config().lightgbm, "n_estimators": 30, "min_child_samples": 5})
    t = build_table(synth(n_weeks=12), cfg)
    m = matrix(t, "receiving_yards", cfg)
    m = m[m.position == "WR"].copy()
    m["actual"] = m["receiving_yards"]
    m = m[m["games_in_window"] >= 3]
    tr, te = m[m.week <= 10], m[m.week > 10]
    p1 = StatModel("receiving_yards", cfg, "elasticnet").fit(tr).calibrate(tr).predict(te)
    p2 = StatModel("receiving_yards", cfg, "elasticnet").fit(tr).calibrate(tr).predict(te)
    np.testing.assert_array_equal(p1["mean"], p2["mean"])
    assert np.all(np.diff(p1["quantiles"], axis=1) >= 0)


# ── tracker (§12) ──────────────────────────────────────────────────────────

def test_v6_pit_policy_is_verified_and_v6_rows_lock_separately():
    kick = datetime(2026, 12, 6, 18, 0, tzinfo=timezone.utc)
    row = {"player": "Justin Jefferson", "stat": "receiving_yards", "team": "MIN", "projection": 82.0,
           "line": 74.5, "over": -115, "under": -105, "book": "DraftKings",
           "point": {"mean": 82.0, "median": 77.0},
           "quantiles": {"0.05": 25, "0.10": 34, "0.25": 55, "0.50": 77, "0.75": 103, "0.90": 128, "0.95": 145}}
    game = {"team": "CHI", "opponent": "MIN", "kickoff": kick.isoformat(), "lines": [], "live": [],
            "pre": {"recordedAt": (kick - timedelta(hours=20)).isoformat(), "rows": [],
                    "meta": {"cutoffPolicy": "v6-pit", "v6Rows": [row]}}}
    data = {"version": 1, "picks": {}, "byGame": {}, "log": []}
    T.lock_game(data, "20261206|CHI|MIN", game, now=kick - timedelta(hours=2))
    picks = list(data["picks"].values())
    assert len(picks) == 1 and picks[0]["modelVersion"] == "v6" and picks[0]["integrity"] == "verified"
    assert picks[0]["side"] in ("over", "under") and picks[0]["headline"] is False
    assert T.INTEGRITY_VERIFIED == "verified" and "schedule-v2" in T.VERIFIED_POLICIES
