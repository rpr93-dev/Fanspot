"""Opt-in V6 feature blocks (2026-12): defaults unchanged, no leakage.

docs/v6/FEATURES_2026-12.md has the measurements. Every block is off by
default; these tests pin the frozen feature table and hashes with all of them off.
"""

from __future__ import annotations

import hashlib
import pickle
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from propmodel.v6 import sources as S
from propmodel.v6.api import cut_frames
from propmodel.v6.config import EXTRA_FEATURES, INITIAL_FEATURES, V6Config, load_config
from propmodel.v6.features import assert_pregame, build_table, matrix

from test_v6_leakage import _mutate, _wr_out, synth

ALL_ON = dict(carry_vacated_source="injury_report", ftn_features=True, weather_features=True, market_features=True)


def _table_hash(t: pd.DataFrame) -> str:
    t = t.sort_values(["player_id", "game_id"]).reset_index(drop=True)
    return hashlib.sha256(pd.util.hash_pandas_object(t, index=False).values.tobytes()).hexdigest()[:16]


# ── defaults are the frozen ones ───────────────────────────────────────────

def test_default_hashes_and_feature_list_unchanged():
    cfg = V6Config()
    assert cfg.feature_hash() == "a5b057ce9895"          # docs/v6/FREEZE.json
    assert cfg.config_hash() == "b865baa6da33"
    assert cfg.features == INITIAL_FEATURES and len(cfg.features) == 39
    assert cfg.extra_sources() == ()
    assert load_config(None) == cfg and load_config({}) == cfg
    # explicit defaults hash the same as omitted ones
    assert V6Config(carry_vacated_source="none", ftn_features=False, weather_features=False,
                    market_features=False).feature_hash() == "a5b057ce9895"


def test_default_feature_table_is_byte_identical_to_main():
    """Golden hashes of the synthetic-league table computed with the code at
    main 181c278 BEFORE any of this work: default (frozen) and the existing
    vacated_source fix. Any change to the default build path breaks this."""
    t = build_table(synth(), V6Config())
    assert t.shape == (120, 98)
    assert _table_hash(t) == "54f9ea4f7e4d8df5"
    tv = build_table(synth(), V6Config(vacated_source="injury_report"))
    assert tv.shape == (120, 99)
    assert _table_hash(tv) == "a01af8673bdd10d9"


def test_switches_only_add_columns_and_leave_the_39_features_alone():
    fr = synth()
    base = build_table(fr, V6Config()).sort_values(["player_id", "game_id"]).reset_index(drop=True)
    on = build_table(fr, V6Config(**ALL_ON)).sort_values(["player_id", "game_id"]).reset_index(drop=True)
    assert set(base.columns) < set(on.columns)
    pd.testing.assert_frame_equal(base, on[list(base.columns)])
    for stat in ("rushing_yards", "receiving_yards", "passing_yards"):
        cfg = V6Config()
        pd.testing.assert_frame_equal(matrix(base, stat, cfg)[list(INITIAL_FEATURES)],
                                      matrix(on, stat, cfg)[list(INITIAL_FEATURES)])


def test_frozen_artifacts_still_carry_the_default_config():
    md = Path(__file__).resolve().parents[1] / "cache" / "v6" / "models"
    pk = sorted(md.glob("*.pkl"))
    if not pk:
        pytest.skip("no frozen V6 artifacts in cache/v6/models (git-ignored)")
    for p in pk:
        with open(p, "rb") as f:
            m = pickle.load(f)
        assert m.cfg.feature_hash() == "a5b057ce9895", p.name   # new fields fall back to class defaults
        assert tuple(m.cfg.features) == INITIAL_FEATURES
        assert m.cfg.enabled_blocks() == ()


def test_load_all_default_has_no_extra_frames(tmp_path):
    frames = S.load_all([2025], tmp_path)   # network disabled in tests: every source is empty
    assert set(frames) == {"stats", "schedules", "snaps", "injuries", "depth", "team_pbp", "player_pbp"}


# ── switches ───────────────────────────────────────────────────────────────

@pytest.mark.parametrize("kw,block", [({"carry_vacated_source": "injury_report"}, "carry_vacated"),
                                      ({"ftn_features": True}, "ftn"), ({"weather_features": True}, "weather"),
                                      ({"market_features": True}, "market")])
def test_each_switch_appends_its_block_and_changes_the_hashes(kw, block):
    cfg = V6Config(**kw)
    assert cfg.features == INITIAL_FEATURES + EXTRA_FEATURES[block]
    assert cfg.feature_hash() != "a5b057ce9895" and cfg.config_hash() != "b865baa6da33"
    assert load_config(kw) == cfg
    # a subset of the block may be modelled
    sub = load_config({**kw, "features": list(INITIAL_FEATURES) + [EXTRA_FEATURES[block][0]]})
    assert sub.features == INITIAL_FEATURES + (EXTRA_FEATURES[block][0],)


def test_load_config_refuses_block_features_without_their_switch():
    with pytest.raises(ValueError):
        load_config({"features": list(INITIAL_FEATURES) + ["wind_mph"]})
    with pytest.raises(ValueError):
        load_config({"carry_vacated_source": "game_rows"})


# ── carry-share vacated ────────────────────────────────────────────────────

def _rb_out(frames, weeks, status="Out", player="AAA-RB"):
    f = {k: v.copy() for k, v in frames.items()}
    gids = set(f["stats"][f["stats"].week.isin(weeks)]["game_id"])
    f["stats"] = f["stats"][~(f["stats"].week.isin(weeks) & (f["stats"].player_id == player))]
    f["snaps"] = f["snaps"][~(f["snaps"].game_id.isin(gids) & (f["snaps"].gsis_id == player))]
    f["injuries"] = pd.concat([f["injuries"], pd.DataFrame([
        {"season": 2025, "week": w, "gsis_id": player, "report_status": status,
         "practice_status": "Did Not Participate In Practice"} for w in weeks])], ignore_index=True)
    return f


def _row(frames, player, week, cfg, stat="rushing_yards"):
    m = matrix(build_table(frames, cfg), stat, cfg)
    return m[(m.player_id == player) & (m.week == week)].iloc[0]


def test_teammate_rb_ruled_out_frees_his_carry_share_without_leaking():
    base = synth()
    fr = _rb_out(base, [8])
    cfg = V6Config(carry_vacated_source="injury_report")
    qb = lambda frames, wk=8: _row(frames, "AAA-QB", wk, cfg)  # noqa: E731
    r = qb(fr)
    assert r["carry_vacated_freed"] > 0.8                                    # the RB owned ~88 % of carries
    assert r["carry_share_vacated_adj"] > r["carry_share_ewm8"] * 3
    assert qb(fr, 7)["carry_vacated_freed"] == 0                            # he played week 7
    assert _row(fr, "BBB-QB", 8, cfg)["carry_vacated_freed"] == 0           # other team untouched
    # the target-share fix is a separate switch and stays legacy here
    assert r["target_share_vacated_adj"] == pytest.approx(r["target_share_ewm8"], nan_ok=True)
    F = list(cfg.features)
    v = lambda row: np.array([row[f] for f in F], dtype=float)  # noqa: E731
    np.testing.assert_array_equal(v(r), v(qb(_mutate(fr, 8, "carries", 40, player="AAA-QB"))))   # target game
    np.testing.assert_array_equal(v(r), v(qb(_mutate(fr, 9, "carries", 40, player="AAA-RB"))))   # later game
    assert qb(_mutate(fr, 7, "carries", 1, player="AAA-RB"))["carry_vacated_freed"] < r["carry_vacated_freed"]
    # Questionable frees nothing; a long absence is already in the teammates' own shares
    assert qb(_rb_out(base, [8], status="Questionable"))["carry_vacated_freed"] == 0
    assert qb(_rb_out(base, [3, 4, 5, 6, 7, 8]))["carry_vacated_freed"] == 0
    # a report that is not public at the prediction time is not used
    gid = fr["stats"].query("week == 8 and team == 'AAA'").game_id.iloc[0]
    tgt = pd.DataFrame([{"player_id": "AAA-QB", "game_id": gid, "team": "AAA", "season": 2025, "week": 8,
                         "as_of_utc": pd.Timestamp("2025-10-20T12:00:00Z")}])
    fr2 = {k: (v_[v_.week != 8] if k == "stats" else v_) for k, v_ in fr.items()}
    e = build_table(fr2, cfg, targets=tgt).query("player_id == 'AAA-QB' and week == 8").iloc[0]
    assert e["carry_vacated_freed"] == 0
    assert assert_pregame(r, F) <= pd.Timestamp(r["as_of_utc"])


def test_carry_switch_does_not_move_the_target_fix():
    fr = _wr_out(synth(), [8])
    a = _row(fr, "AAA-RB", 8, V6Config(vacated_source="injury_report"), "receiving_yards")
    b = _row(fr, "AAA-RB", 8, V6Config(vacated_source="injury_report", carry_vacated_source="injury_report"),
             "receiving_yards")
    assert a["target_share_vacated_adj"] == pytest.approx(b["target_share_vacated_adj"])


# ── FTN ────────────────────────────────────────────────────────────────────

def _with_ftn(frames, seed=1):
    rng = np.random.default_rng(seed)
    rows = []
    for _, g in frames["schedules"].iterrows():
        for team in (g["home_team"], g["away_team"]):
            db = float(rng.integers(30, 45))
            rows.append({"game_id": g["game_id"], "team": team, "ftn_plays": 62.0, "ftn_dropbacks": db,
                         "pa": float(rng.integers(4, 12)), "screen": 3.0, "rpo": 2.0, "motion": 30.0,
                         "blitz_faced": float(rng.integers(5, 15)), "def_dropbacks": db,
                         "def_blitz": float(rng.integers(5, 15))})
    return {**frames, "ftn_team": pd.DataFrame(rows)}


def test_ftn_rates_use_strictly_earlier_games_only():
    cfg = V6Config(ftn_features=True)
    fr = _with_ftn(synth())
    r = _row(fr, "AAA-WR", 8, cfg, "receiving_yards")
    assert r["ftn_missing"] == 0 and 0 < r["team_play_action_rate_ewm8"] < 1 and 0 < r["opp_def_blitz_rate_ewm8"] < 1
    assert assert_pregame(r, cfg.features) <= pd.Timestamp(r["as_of_utc"])
    F = list(EXTRA_FEATURES["ftn"])
    gid8 = set(fr["schedules"].query("week == 8")["game_id"])
    gid9 = set(fr["schedules"].query("week == 9")["game_id"])
    gid7 = set(fr["schedules"].query("week == 7")["game_id"])

    def bump(gids):
        f = dict(fr)
        t = f["ftn_team"].copy()
        t.loc[t.game_id.isin(gids), ["pa", "def_blitz", "blitz_faced"]] = 30.0
        f["ftn_team"] = t
        return _row(f, "AAA-WR", 8, cfg, "receiving_yards")[F].astype(float).to_numpy()
    base = r[F].astype(float).to_numpy()
    np.testing.assert_array_equal(base, bump(gid8))
    np.testing.assert_array_equal(base, bump(gid9))
    assert not np.allclose(base, bump(gid7))
    # no FTN at all -> NaN rates and the missing flag
    m = _row(synth(), "AAA-WR", 8, cfg, "receiving_yards")
    assert m["ftn_missing"] == 1 and np.isnan(m["team_play_action_rate_ewm8"])


def test_cut_frames_admits_ftn_only_48h_after_kickoff():
    fr = _with_ftn(synth())
    g7 = fr["schedules"].query("week == 7").iloc[0]
    kick = pd.Timestamp(f"{g7['gameday']}T17:00:00Z")          # 13:00 ET in October
    early = cut_frames(fr, kick + pd.Timedelta(hours=24))
    late = cut_frames(fr, kick + pd.Timedelta(hours=49))
    assert g7["game_id"] not in set(early["ftn_team"]["game_id"])
    assert g7["game_id"] in set(late["ftn_team"]["game_id"])
    assert "ftn_team" not in cut_frames(synth(), kick)        # default frames untouched


# ── weather / market ───────────────────────────────────────────────────────

def _with_env(frames):
    s = frames["schedules"].copy()
    s["roof"] = np.where(s["home_team"] == "CCC", "dome", "outdoors")
    s["temp"], s["wind"] = 40.0, 18.0
    s["spread_line"], s["total_line"] = 3.0, 44.0     # home favoured by 3
    w = pd.DataFrame({"game_id": s["game_id"], "wind_text": 18.0, "temp_text": 40.0, "precip": 1.0})
    return {**frames, "schedules": s, "game_weather": w}


def test_market_and_weather_features():
    cfg = V6Config(weather_features=True, market_features=True)
    fr = _with_env(synth())
    t = build_table(fr, cfg)
    home = t[(t.is_home == 1) & (t.player_id.str.endswith("WR"))].iloc[0]
    away = t[(t.game_id == home.game_id) & (t.is_home == 0) & (t.player_id.str.endswith("WR"))].iloc[0]
    assert home["team_implied_total"] == pytest.approx(23.5) and away["team_implied_total"] == pytest.approx(20.5)
    assert home["team_spread"] == 3.0 and away["team_spread"] == -3.0 and home["game_total"] == 44.0
    dome = t[t.game_id.str.endswith("_CCC")].iloc[0]
    assert dome["is_indoor"] == 1 and dome["wind_mph"] == 0 and dome["precip"] == 0
    out = t[~t.game_id.str.endswith("_CCC")].iloc[0]
    assert out["wind_mph"] == 18 and out["wind_16_25"] == 1 and out["wind_25_plus"] == 0 and out["precip"] == 1
    assert assert_pregame(home, cfg.features) <= pd.Timestamp(home["as_of_utc"])


def test_game_env_is_not_admitted_before_its_policy_time():
    """Historical rows carry the closing line / kickoff weather, stamped
    kickoff-2h. A backtest row predicting earlier must not see them."""
    cfg = V6Config(weather_features=True, market_features=True)
    fr = _with_env(synth())
    gid = fr["stats"].query("week == 8 and team == 'AAA'").game_id.iloc[0]
    tgt = pd.DataFrame([{"player_id": "AAA-WR", "game_id": gid, "team": "AAA", "season": 2025, "week": 8,
                         "as_of_utc": pd.Timestamp("2025-10-24T12:00:00Z")}])
    t = build_table(fr, cfg, targets=tgt)    # game already in stats: a backtest row with an early as_of
    r = t[(t.player_id == "AAA-WR") & (t.game_id == gid)].iloc[0]
    assert np.isnan(r["team_implied_total"]) and np.isnan(r["wind_mph"])
    assert assert_pregame(r, cfg.features) <= pd.Timestamp(r["as_of_utc"])


def test_all_blocks_pass_assert_pregame_on_every_row():
    cfg = V6Config(vacated_source="injury_report", **ALL_ON)
    t = build_table(_with_env(_with_ftn(_rb_out(synth(), [8]))), cfg)
    for _, row in t.iterrows():
        assert assert_pregame(row, cfg.features) <= pd.Timestamp(row["as_of_utc"])
