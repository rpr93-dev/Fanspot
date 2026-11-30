"""V4 model: distribution math, market math, rules, headlines, config, and
leakage/invariance properties of the projection engine (synthetic data only)."""

from __future__ import annotations

import json
import math

import numpy as np
import pandas as pd
import pytest

from propmodel.data_pipeline import PlayerHistory, QualityFlag, strictly_before
from propmodel.stats import get_stat
from propmodel.v4 import distributions as D
from propmodel.v4.calibration import Calibrator, fit_isotonic, fit_platt
from propmodel.v4.config import V4Config, load_config
from propmodel.v4.league import build_context
from propmodel.v4.model import player_rows, project_v4
from propmodel.v4.selection import (american_payout, expected_value, no_vig, select_headlines,
                                    select_pick)


# ── distributions ───────────────────────────────────────────────────────────

def test_gamma_cdf_matches_exponential_closed_form():
    # shape 1 => exponential: F(x) = 1 - exp(-x/scale)
    for x in (0.5, 2.0, 7.5, 30.0):
        assert D.gamma_cdf(x, 1.0, 5.0) == pytest.approx(1 - math.exp(-x / 5.0), abs=1e-10)


def test_gamma_cdf_matches_erlang_closed_form():
    # shape 3 => Erlang: F = 1 - e^{-z}(1 + z + z^2/2)
    for z in (0.3, 2.0, 4.0, 12.0):
        expect = 1 - math.exp(-z) * (1 + z + z * z / 2)
        assert D.gamma_cdf(z * 2.0, 3.0, 2.0) == pytest.approx(expect, abs=1e-10)


def test_negbin_moments_and_poisson_fallback():
    pmf = D.negbin_pmf(6.0, 12.0, 120)
    m = sum(i * p for i, p in enumerate(pmf))
    v = sum((i - m) ** 2 * p for i, p in enumerate(pmf))
    assert sum(pmf) == pytest.approx(1.0, abs=1e-9)
    assert m == pytest.approx(6.0, abs=1e-6) and v == pytest.approx(12.0, abs=1e-4)
    assert D.negbin_pmf(3.0, 2.0, 40) == pytest.approx(D.poisson_pmf(3.0, 40))


def test_thinned_mean_is_trials_times_rate():
    trials = D.negbin_pmf(8.0, 14.0, 80)
    out = D.thinned_pmf(trials, 0.65)
    assert sum(out) == pytest.approx(1.0, abs=1e-9)
    assert sum(i * p for i, p in enumerate(out)) == pytest.approx(8.0 * 0.65, abs=1e-6)


def test_line_probabilities_half_and_whole_lines():
    dist = D.pmf_dist([0.1, 0.2, 0.3, 0.4])
    half = D.line_probabilities(dist, 1.5)
    assert half["under"] == pytest.approx(0.3) and half["over"] == pytest.approx(0.7) and half["push"] == 0
    whole = D.line_probabilities(dist, 2)
    assert whole["push"] == pytest.approx(0.3)
    assert whole["under"] == pytest.approx(0.3) and whole["over"] == pytest.approx(0.4)
    assert sum(whole.values()) == pytest.approx(1.0)


def test_gamma_discretized_push_on_integer_yard_line():
    dist = D.gamma_from_moments(60.0, 25.0)
    p = D.line_probabilities(dist, 60)
    assert p["push"] > 0 and sum(p.values()) == pytest.approx(1.0, abs=1e-9)
    assert D.line_probabilities(dist, 60.5)["push"] == 0.0


def test_right_skew_puts_median_below_mean():
    """Under a right-skewed distribution a line at the mean is an UNDER lean —
    why the family matters (V4 fits a per-stat gamma/normal blend)."""
    dist = D.gamma_from_moments(40.0, 30.0)
    assert D.line_probabilities(dist, 39.5)["under"] > 0.5


# ── market math ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize("odds,profit", [(-110, 90.909), (-125, 80.0), (120, 120.0), (100, 100.0), (-100, 100.0)])
def test_american_payout(odds, profit):
    assert american_payout(odds) * 100 == pytest.approx(profit, abs=1e-3)


def test_invalid_american_price_is_none():
    assert american_payout(-50) is None and american_payout(None) is None and american_payout("x") is None


def test_no_vig_sums_to_one_and_ev_push():
    q = no_vig(-110, -110)
    assert q == pytest.approx((0.5, 0.5))
    assert expected_value(0.5, 0.0, -110) == pytest.approx(0.5 * (100 / 110) - 0.5)
    # a push returns the stake: EV counts only win/lose mass
    assert expected_value(0.4, 0.2, 100) == pytest.approx(0.4 - 0.4)


def test_pick_side_uses_price_not_projection_vs_line():
    # Symmetric distribution centred exactly on the line, but the under is
    # priced at +150: the under has the higher EV.
    dist = D.pmf_dist([0.25, 0.25, 0.25, 0.25])
    pick = select_pick(dist, 1.5, -200, 150, V4Config())
    assert pick.side == "under"
    assert pick.ev == pytest.approx(0.5 * 1.5 - 0.5)


def test_missing_odds_never_playable_and_flagged():
    dist = D.gamma_from_moments(80, 20)
    pick = select_pick(dist, 60.5, None, None, V4Config())
    assert pick.price_assumed and not pick.playable and "missing_odds" in pick.reasons


def test_extreme_disagreement_rule_and_toggle():
    dist = D.gamma_from_moments(120, 15)  # model ~ certain over 80.5
    cfg = V4Config()
    assert "extreme_market_disagreement" in select_pick(dist, 80.5, -110, -110, cfg).reasons
    off = load_config({"rules": {"extreme_market_disagreement": False}})
    assert "extreme_market_disagreement" not in select_pick(dist, 80.5, -110, -110, off).reasons


def test_row_flags_only_block_when_rule_enabled():
    dist = D.gamma_from_moments(70, 20)
    on = select_pick(dist, 64.5, -110, -110, V4Config(), row_flags=["stale_data"])
    off = select_pick(dist, 64.5, -110, -110, load_config({"rules": {"stale_data": False}}),
                      row_flags=["stale_data"])
    assert "stale_data" in on.reasons and "stale_data" not in off.reasons


def test_market_blend_moves_probability_toward_market():
    dist = D.gamma_from_moments(70, 20)
    a = select_pick(dist, 64.5, -110, -110, V4Config())
    b = select_pick(dist, 64.5, -110, -110, load_config({"market_blend_weight": 0.5}))
    assert abs(b.p_over - 0.5) < abs(a.p_over - 0.5)
    assert b.p_model_over == pytest.approx(a.p_model_over)


def test_headlines_can_be_empty_and_respect_limits():
    cfg = V4Config()
    assert select_headlines([{"id": 1, "playable": True, "ev": 0.01, "p_win": 0.7}], cfg) == []
    cands = [
        {"id": i, "player": f"P{i % 3}", "team": "A", "game": "A|B", "stat": s, "side": "over",
         "ev": 0.1 + i / 100, "p_win": 0.6, "playable": True}
        for i, s in enumerate(["rushing_yards", "receiving_yards", "passing_yards", "tds", "receptions"])
    ]
    heads = select_headlines(cands, cfg)
    assert len(heads) <= cfg.headline_max_per_game
    # never two pass-family overs from one team (QB/WR correlation)
    fams = [c["stat"] for c in cands if c["id"] in heads]
    assert sum(s in ("passing_yards", "receiving_yards", "receptions") for s in fams) <= 1


# ── calibration ─────────────────────────────────────────────────────────────

def test_identity_and_isotonic_and_platt():
    assert Calibrator.identity().apply(0.61) == 0.61
    rng = np.random.default_rng(0)
    p = rng.uniform(0.4, 0.8, 4000)
    won = (rng.uniform(size=4000) < 0.5 + (p - 0.5) * 0.5).astype(int)  # overconfident model
    iso = fit_isotonic(list(p), list(won))
    assert iso.apply(0.75) < 0.70
    pl = fit_platt(list(p), list(won))
    assert pl.apply(0.75) < 0.72 and pl.a < 1.0


# ── config ──────────────────────────────────────────────────────────────────

def test_config_rejects_unknown_keys_and_rules():
    with pytest.raises(ValueError):
        load_config({"use_opponnent": False})
    with pytest.raises(ValueError):
        load_config({"rules": {"baltimore": True}})


def test_config_merge_and_hash_changes():
    base = V4Config()
    c = load_config({"sd_scale": {"passing_yards": 1.2}})
    assert c.sd_scale["passing_yards"] == 1.2 and c.sd_scale["receptions"] == base.sd_scale["receptions"]
    assert c.config_hash() != base.config_hash()
    json.dumps(c.to_dict())  # serializable


# ── projection engine ───────────────────────────────────────────────────────

def _frame(n_weeks=12, seed=1):
    """Synthetic weekly frame: 6 WRs on 6 teams, deterministic usage."""
    rng = np.random.default_rng(seed)
    rows = []
    teams = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"]
    for wk in range(1, n_weeks + 1):
        for i, t in enumerate(teams):
            opp = teams[(i + wk) % len(teams)]
            if opp == t:
                opp = teams[(i + 1) % len(teams)]
            tg = int(rng.poisson(5 + i))
            rec = int(rng.binomial(tg, 0.65))
            rows.append({
                "player_id": f"p{i}", "player_name": f"P{i}", "player_display_name": f"Player {i}",
                "position": "WR", "season": 2025, "week": wk, "recent_team": t, "opponent_team": opp,
                "gameday": pd.Timestamp("2025-09-04") + pd.Timedelta(days=7 * (wk - 1)),
                "targets": tg, "receptions": rec, "receiving_yards": float(rec * rng.uniform(8, 14)),
                "games": 1, "receiving_tds": 0, "rushing_tds": 0, "passing_tds": 0,
            })
    return pd.DataFrame(rows)


def _hist(frame, pid, stat):
    spec = get_stat(stat)
    rows = frame[frame.player_id == pid]
    games = pd.DataFrame({"season": rows.season, "week": rows.week, "game_id": None,
                          "date": rows.gameday, "opponent": rows.opponent_team,
                          "value": rows[spec.columns[0]].astype(float),
                          "targets": rows.targets.astype(float)})
    return PlayerHistory(stat=spec, player_id=pid, player_name=pid, position="WR", team="AAA",
                         n_requested=16, games=games.reset_index(drop=True), missed_games=games.iloc[0:0])


def test_projection_ignores_rows_after_cutoff():
    """Leakage guard: changing a FUTURE game must not change the projection."""
    f = _frame()
    cfg = V4Config()
    prior = f[strictly_before(f, 2025, 10)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    rows = player_rows(f, "p3", 16, before=(2025, 10))
    a = project_v4(_hist(prior, "p3", "receiving_yards"), rows, ctx, cfg, opponent="BBB")
    f2 = f.copy()
    f2.loc[(f2.week >= 10), "receiving_yards"] = 999.0
    prior2 = f2[strictly_before(f2, 2025, 10)]
    ctx2 = build_context(prior2, "receiving_yards", ("WR", "TE", "RB"))
    rows2 = player_rows(f2, "p3", 16, before=(2025, 10))
    b = project_v4(_hist(prior2, "p3", "receiving_yards"), rows2, ctx2, cfg, opponent="BBB")
    assert a.projection.projection == pytest.approx(b.projection.projection)


def test_strictly_before_excludes_later_seasons():
    f = pd.DataFrame({"season": [2023, 2024, 2024, 2023], "week": [12, 3, 12, 9]})
    assert strictly_before(f, 2023, 10).tolist() == [False, False, False, True]


def test_shrinkage_pulls_toward_league_rate_and_can_be_disabled():
    f = _frame()
    prior = f[strictly_before(f, 2025, 12)]
    ctx = build_context(prior, "receptions", ("WR", "TE", "RB"))
    rows = player_rows(f, "p0", 16, before=(2025, 12)).copy()
    rows["receptions"] = rows["targets"]  # a 100% catch-rate small sample
    h = _hist(prior, "p0", "receptions")
    on = project_v4(h, rows, ctx, V4Config(), opponent="BBB")
    off = project_v4(h, rows, ctx, load_config({"use_efficiency_shrinkage": False}), opponent="BBB")
    assert on.v4["efficiency"] < 0.99 and off.v4["efficiency"] == pytest.approx(1.0)


def test_stale_flag_blocks_playability():
    f = _frame()
    prior = f[strictly_before(f, 2025, 12)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    h = _hist(prior, "p4", "receiving_yards")
    h.flags.append(QualityFlag("STALE_DATA_WINDOW", "warn", "old"))
    res = project_v4(h, player_rows(f, "p4", 16, before=(2025, 12)), ctx, V4Config())
    assert "stale_data" in res.v4["blocking_flags"]


def test_thin_history_abstains_without_prior():
    f = _frame(n_weeks=3)
    prior = f[strictly_before(f, 2025, 3)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    res = project_v4(_hist(prior, "p1", "receiving_yards"), player_rows(f, "p1", 16, before=(2025, 3)),
                     ctx, V4Config())
    assert res.projection.projection is None and "INSUFFICIENT_HISTORY_V4" in res.projection.refused_reason


def test_output_fields_compatible_with_v3_schema():
    f = _frame()
    prior = f[strictly_before(f, 2025, 12)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    res = project_v4(_hist(prior, "p2", "receiving_yards"), player_rows(f, "p2", 16, before=(2025, 12)),
                     ctx, V4Config())
    d = res.projection.to_dict()
    for k in ("projection", "low", "high", "p10", "p25", "p50", "p75", "p90", "pred_sd", "confidence"):
        assert k in d
    assert d["low"] <= d["p50"] <= d["high"]
    assert res.v4["dist"]["kind"] == "mix" and res.v4["model_version"] == "v4"


def test_per_stat_decomposition_opt_out():
    c = load_config({"no_decomposition_stats": ["passing_yards"]})
    assert c.no_decomposition_stats == ("passing_yards",)
    f = _frame()
    prior = f[strictly_before(f, 2025, 12)]
    ctx = build_context(prior, "receiving_yards", ("WR", "TE", "RB"))
    h = _hist(prior, "p2", "receiving_yards")
    rows = player_rows(f, "p2", 16, before=(2025, 12))
    c2 = load_config({"no_decomposition_stats": ["receiving_yards"]})
    assert project_v4(h, rows, ctx, c2).v4["source"] == "per_game_mean"
    assert project_v4(h, rows, ctx, V4Config()).v4["source"] == "history"
