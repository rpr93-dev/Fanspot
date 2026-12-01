"""V5: market math, blends, calibration pipeline, residual models, gate split,
headline policy, config validation, V4-equivalence and adaptive efficiency.
Synthetic data only — no fitted coefficient here is presented as real."""

from __future__ import annotations

import json
from dataclasses import replace

import numpy as np
import pandas as pd
import pytest

from propmodel.data_pipeline import strictly_before
from propmodel.v4 import distributions as D
from propmodel.v4.config import V4Config
from propmodel.v4.league import build_context
from propmodel.v4.model import player_rows, project_v4
from propmodel.v5 import calibration as C
from propmodel.v5 import residual as R
from propmodel.v5.config import INTEGRITY_RULES, STATISTICAL_RULES, V5Config, load_config
from propmodel.v5.independent import changepoint_z, project_v5
from propmodel.v5.market import blend_probability, devig, point_blend_mean, shift_distribution
from propmodel.v5.selection import headlines_v5, select_pick_v5
from tests.test_v4 import _frame, _hist  # noqa: F401  (shared synthetic frame)


# ── market ──────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("m", ["multiplicative", "additive", "power", "shin"])
def test_devig_methods_sum_to_one_and_even_market_is_half(m):
    po, pu = devig(-110, -110, m)
    assert po == pytest.approx(0.5) and po + pu == pytest.approx(1.0)
    po, pu = devig(-250, 200, m)
    assert po + pu == pytest.approx(1.0) and po > 0.6


def test_power_and_shin_take_more_margin_from_the_longshot():
    mult = devig(-400, 300, "multiplicative")[1]
    assert devig(-400, 300, "power")[1] < mult
    assert devig(-400, 300, "shin")[1] < mult


def test_blends_endpoints():
    for m in ("prob_linear", "logit_pool"):
        assert blend_probability(0.7, 0.5, 0.0, m) == pytest.approx(0.7)
        assert blend_probability(0.7, 0.5, 1.0, m) == pytest.approx(0.5)
        assert 0.5 < blend_probability(0.7, 0.5, 0.5, m) < 0.7
    assert point_blend_mean(80, 60, 1.0) == 60 and point_blend_mean(80, 60, 0.25) == 75
    sh = shift_distribution(D.mix_from_moments(80, 20, 0.5), 60)
    assert D.mean_of(sh) == pytest.approx(60) and D.sd_of(sh) == pytest.approx(20)


# ── calibration ─────────────────────────────────────────────────────────────

def _overconfident(n=3000, seed=1, start="2026-09-10"):
    rng = np.random.default_rng(seed)
    p = rng.uniform(0.5, 0.8, n)
    true = 0.5 + (p - 0.5) * 0.3           # realized win prob much flatter than predicted
    won = (rng.uniform(size=n) < true).astype(int)
    days = pd.date_range(start, periods=n, freq="h")
    stats = rng.choice(["passing_yards", "rushing_yards"], n)
    pm = np.clip(true + rng.normal(0, 0.02, n), 0.3, 0.7)
    return [{"kickoff": d.isoformat(), "stat": s, "p": float(a), "won": int(w), "p_market": float(m)}
            for d, s, a, w, m in zip(days, stats, p, won, pm)]


@pytest.mark.parametrize("method", ["platt", "beta", "isotonic", "shrink", "hierarchical", "market"])
def test_calibration_reduces_overconfidence(method):
    rows = _overconfident()
    model = C.fit(rows[:2000], method)
    test = rows[2000:]
    raw = C.metrics([r["p"] for r in test], [r["won"] for r in test])
    cal = C.metrics([C.apply(model, r["p"], r["stat"], r["p_market"]) for r in test], [r["won"] for r in test])
    assert cal["log_loss"] < raw["log_loss"] and cal["ece"] < raw["ece"]
    assert model["trained_through"] == rows[1999]["kickoff"] and len(model["version"]) == 12


def test_platt_slope_below_one_on_overconfident_data_and_metrics_slope():
    rows = _overconfident()
    m = C.fit(rows, "platt")
    assert m["params"]["coef"][1] < 0.7
    assert C.metrics([r["p"] for r in rows], [r["won"] for r in rows])["calibration_slope"] < 0.7


def test_identity_below_min_train_is_reported_not_hidden():
    m = C.fit(_overconfident(50), "platt")
    assert m["method"] == "identity" and m["requested_method"] == "platt" and "note" in m


def test_walk_forward_never_sees_same_or_future_outcomes():
    rows = _overconfident(1200)
    a = C.walk_forward(rows, "platt", min_train=200)
    # Flip every outcome in the second half: probabilities issued for the
    # first half must be identical (future outcomes cannot reach them).
    flipped = [dict(r, won=1 - r["won"]) if i >= 600 else r for i, r in enumerate(rows)]
    b = C.walk_forward(flipped, "platt", min_train=200)
    first = {r["kickoff"]: r["p_cal"] for r in a[:600]}
    assert all(first[r["kickoff"]] == pytest.approx(r["p_cal"]) for r in b[:600])
    assert any(not r["calibrated"] for r in a)  # earliest rows had no training data


def test_metrics_known_values_and_save_load(tmp_path):
    m = C.metrics([0.5, 0.5], [1, 0])
    assert m["brier"] == pytest.approx(0.25) and m["log_loss"] == pytest.approx(np.log(2))
    model = C.fit(_overconfident(), "platt")
    path = C.save(model, tmp_path / "cal.json")
    assert C.load(path)["version"] == model["version"]
    with pytest.raises(ValueError):
        (tmp_path / "bad.json").write_text("{}")
        C.load(tmp_path / "bad.json")


# ── residual ───────────────────────────────────────────────────────────────

def _residual_rows(signal: float, n=3000, seed=2):
    rng = np.random.default_rng(seed)
    out = []
    for i in range(n):
        pm = float(rng.uniform(0.4, 0.6))
        x = float(rng.normal())
        p = 1 / (1 + np.exp(-(np.log(pm / (1 - pm)) + signal * x)))
        out.append({"kickoff": f"2026-09-{1 + i % 28:02d}T{i % 24:02d}:00:00", "p_market_over": pm,
                    "over_won": int(rng.uniform() < p), "model_edge_z": x,
                    **{f: 0.0 for f in R.DEFAULT_FEATURES if f != "model_edge_z"}})
    return out


def test_residual_finds_signal_and_shrinks_noise_to_market():
    strong = R.fit(_residual_rows(0.8), features=("model_edge_z",), ridge=1.0)
    none = R.fit(_residual_rows(0.0), features=("model_edge_z",), ridge=1.0)
    assert strong["coef"][2] > 0.5
    assert abs(none["coef"][2]) < 0.1 and abs(none["coef"][1] - 1.0) < 0.35
    pred = R.predict(strong, {"p_market_over": 0.5, "model_edge_z": 1.0})
    assert pred > 0.6


# ── selection / config ─────────────────────────────────────────────────────

def test_integrity_always_on_statistical_off_by_default():
    dist = D.mix_from_moments(120, 15, 0.5)
    m = select_pick_v5(dist, 80.5, -110, -110, V5Config(), row_flags=["role_uncertain", "thin_history"])
    assert m["playable"] and m["stat_reasons"] == [] and m["integrity_reasons"] == []
    m2 = select_pick_v5(dist, 80.5, -110, None, V5Config())
    assert not m2["playable"] and m2["integrity_reasons"] == ["missing_odds"]
    m3 = select_pick_v5(dist, 80.5, -110, -110, V5Config(), row_flags=["stale_data"])
    assert m3["integrity_reasons"] == ["stale_data"]


@pytest.mark.parametrize("rule", STATISTICAL_RULES)
def test_each_statistical_rule_is_independently_switchable(rule):
    cfg = load_config({"stat_rules": {rule: True}, "min_ev": 5.0})
    dist = D.mix_from_moments(120, 15, 0.5)
    m = select_pick_v5(dist, 80.5, -110, -110, cfg,
                       row_flags=["role_uncertain", "thin_history", "availability_doubtful"])
    expected = "uncalibrated" if rule == "below_calibrated_edge" else rule
    assert m["stat_reasons"] == [expected]


def test_config_rejects_integrity_toggles_and_unknown_keys():
    with pytest.raises(ValueError):
        load_config({"stat_rules": {"missing_odds": False}})
    with pytest.raises(ValueError):
        load_config({"rules": {"stale_data": False}})
    with pytest.raises(ValueError):
        load_config({"adaptive_efficiency": "magic"})
    with pytest.raises(ValueError):
        load_config({"not_a_key": 1})
    assert set(INTEGRITY_RULES).isdisjoint(STATISTICAL_RULES)
    assert load_config({"market_blend_weight": 0.5}).config_hash() != V5Config().config_hash()


def test_uncalibrated_probabilities_are_labelled_and_headlines_unavailable():
    dist = D.mix_from_moments(90, 20, 0.5)
    m = select_pick_v5(dist, 80.5, -110, -110, V5Config())
    assert m["p_win_cal"] is None and m["confidence"] == "uncalibrated" and m["p_win_raw"] is not None
    ids, status = headlines_v5([{"id": 1, "playable": True, "ev": 0.2, "p_win": 0.7}], V5Config(), calibrated=False)
    assert ids == [] and status == "unavailable_uncalibrated"


def test_calibrated_path_keeps_raw_and_calibrated_separately():
    model = C.fit(_overconfident(), "platt")
    dist = D.mix_from_moments(95, 15, 0.5)
    m = select_pick_v5(dist, 80.5, -110, -110, V5Config(), calibration=model, stat="rushing_yards")
    assert m["calibrated"] and m["p_win_cal"] < m["p_win_raw"] and m["calibration_version"] == model["version"]


def test_market_blend_weight_one_equals_market_probability():
    dist = D.mix_from_moments(95, 15, 0.5)
    cfg = load_config({"market_blend_method": "logit_pool", "market_blend_weight": 1.0})
    m = select_pick_v5(dist, 80.5, -150, 130, cfg)
    assert m["p_used_over"] == pytest.approx(m["p_market_over"], abs=1e-4)


# ── projection ─────────────────────────────────────────────────────────────

def test_v5_default_projection_equals_v4():
    f = _frame()
    prior = f[strictly_before(f, 2025, 12)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    h = _hist(prior, "p3", "receiving_yards")
    rows = player_rows(f, "p3", 16, before=(2025, 12))
    a = project_v4(h, rows, ctx, V4Config(), opponent="BBB")
    b = project_v5(h, rows, ctx, V5Config(), opponent="BBB")
    assert a.projection.projection == pytest.approx(b.projection.projection)
    assert b.v4["model_version"] == "v5" and b.v4["config_hash"] == V5Config().config_hash()


def test_changepoint_detects_a_real_shift_only():
    n = np.full(12, 30.0)
    flat = n * 7.0
    shifted = np.concatenate([n[:8] * 6.0, n[8:] * 9.0])
    assert abs(changepoint_z(n, flat, 4, 40.0)) < 0.5
    assert changepoint_z(n, shifted, 4, 40.0) > 3


def test_adaptive_efficiency_reacts_faster_after_a_shift():
    f = _frame()
    f.loc[(f.player_id == "p5") & (f.week >= 8), "receiving_yards"] *= 2.5
    prior = f[strictly_before(f, 2025, 13)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    h = _hist(prior, "p5", "receiving_yards")
    rows = player_rows(f, "p5", 16, before=(2025, 13))
    base = project_v5(h, rows, ctx, V5Config())
    adapt = project_v5(h, rows, ctx, replace(V5Config(), adaptive_efficiency="changepoint", changepoint_z=1.5))
    assert adapt.v4["adaptive"].get("shift_detected")
    assert adapt.projection.projection > base.projection.projection


def test_qb_role_mixture_only_when_not_last_starter_and_lowers_mean_widens_sd():
    from propmodel.v4.config import V4Config  # noqa: F401
    f = _frame()
    f["position"] = "QB"
    f["attempts"] = 30
    f["passing_yards"] = 7.0 * 30
    f["completions"] = 20
    prior = f[strictly_before(f, 2025, 12)]
    from propmodel.stats import get_stat
    from propmodel.data_pipeline import PlayerHistory
    rows = player_rows(f, "p2", 16, before=(2025, 12))
    spec = get_stat("passing_yards")
    games = pd.DataFrame({"season": rows.season, "week": rows.week, "game_id": None, "date": rows.gameday,
                          "opponent": rows.opponent_team, "value": rows.passing_yards.astype(float),
                          "attempts": rows.attempts.astype(float)})
    h = PlayerHistory(stat=spec, player_id="p2", player_name="p2", position="QB", team="CCC", n_requested=16,
                      games=games.reset_index(drop=True), missed_games=games.iloc[0:0])
    ctx = build_context(prior, "passing_yards", ("QB",))
    starter = project_v5(h, rows, ctx, V5Config(), team_context={"was_team_last_starter": True})
    benched = project_v5(h, rows, ctx, V5Config(), team_context={"was_team_last_starter": False})
    off = project_v5(h, rows, ctx, replace(V5Config(), qb_role_mixture=False), team_context={"was_team_last_starter": False})
    assert starter.projection.projection == pytest.approx(off.projection.projection)
    assert benched.projection.projection < 0.75 * starter.projection.projection
    assert benched.projection.pred_sd > starter.projection.pred_sd
    assert "qb_not_last_starter" in benched.v4["flags"] and benched.v4["dist"]["kind"] == "pmf"
    assert benched.v4["passing_diagnostics"]["qb_role_mixture"]["relief_prob"] == 0.40
