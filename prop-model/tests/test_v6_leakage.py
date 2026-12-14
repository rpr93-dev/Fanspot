"""V6 leakage tests (handoff §9, items 1-7). Synthetic league, real builder."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from propmodel.v6.api import cut_frames
from propmodel.v6.config import INITIAL_FEATURES, V6Config
from propmodel.v6.features import LeakageError, assert_pregame, build_table, matrix

TEAMS = ["AAA", "BBB", "CCC", "DDD"]
F = list(INITIAL_FEATURES)


def synth(n_weeks: int = 10, seed: int = 0) -> dict:
    """4 teams, Sunday 1pm games (week 6 adds a Thursday game and a Sunday-night game)."""
    rng = np.random.default_rng(seed)
    sched, stats, snaps, inj, depth, tp, pp = [], [], [], [], [], [], []
    for wk in range(1, n_weeks + 1):
        sunday = pd.Timestamp("2025-09-07") + pd.Timedelta(days=7 * (wk - 1))
        pairs = [("AAA", "BBB"), ("CCC", "DDD")] if wk % 2 else [("AAA", "CCC"), ("BBB", "DDD")]
        for gi, (h, a) in enumerate(pairs):
            day, time = sunday, "13:00"
            if wk == 6 and gi == 0:
                day, time = sunday - pd.Timedelta(days=3), "20:15"   # Thursday night
            if wk == 6 and gi == 1:
                time = "20:20"                                        # Sunday night
            gid = f"2025_{wk:02d}_{a}_{h}"
            sched.append({"game_id": gid, "season": 2025, "week": wk, "game_type": "REG",
                          "gameday": day.strftime("%Y-%m-%d"), "gametime": time, "home_team": h, "away_team": a,
                          "home_rest": 7, "away_rest": 7, "location": "Home"})
            for team, opp in ((h, a), (a, h)):
                tp.append({"game_id": gid, "team": team, "plays": 60 + rng.integers(-5, 5), "neutral_plays": 30,
                           "neutral_pass": 17, "pass_oe_neutral_mean": rng.normal(), "sec_per_play": 28.0,
                           "rz_carries": 4, "gl_carries": 1, "season": 2025})
                for pos, k in (("QB", 0), ("RB", 1), ("WR", 2)):
                    pid = f"{team}-{pos}"
                    att = int(30 + rng.integers(-5, 5)) if pos == "QB" else 0
                    car = int(15 + rng.integers(-3, 3)) if pos == "RB" else (2 if pos == "QB" else 0)
                    tgt = int(8 + rng.integers(-2, 2)) if pos == "WR" else (3 if pos == "RB" else 0)
                    rec = int(tgt * 0.6)
                    stats.append({"player_id": pid, "player_display_name": pid, "position": pos, "season": 2025,
                                  "week": wk, "game_id": gid, "team": team, "attempts": att,
                                  "completions": int(att * 0.65), "passing_yards": float(att * 7),
                                  "carries": car, "rushing_yards": float(car * 4.2), "targets": tgt,
                                  "receptions": rec, "receiving_yards": float(rec * 11), "receiving_air_yards": float(tgt * 9)})
                    snaps.append({"game_id": gid, "gsis_id": pid, "offense_pct": 0.9 - 0.1 * k, "offense_snaps": 60})
                    depth.append({"season": 2025, "week": float(wk), "dt": pd.NaT, "team": team, "gsis_id": pid,
                                  "pos": pos, "rank": 1.0, "schema": "weekly"})
                    if pos == "WR" and wk == 6:
                        inj.append({"season": 2025, "week": wk, "gsis_id": pid, "report_status": "Questionable",
                                    "practice_status": "Limited Participation in Practice"})
                    pp.append({"game_id": gid, "team": team, "player_id": pid, "rz_carries": 2 if pos == "RB" else 0,
                               "gl_carries": 1 if pos == "RB" else 0, "season": 2025})
    return {"schedules": pd.DataFrame(sched), "stats": pd.DataFrame(stats), "snaps": pd.DataFrame(snaps),
            "injuries": pd.DataFrame(inj), "depth": pd.DataFrame(depth), "team_pbp": pd.DataFrame(tp),
            "player_pbp": pd.DataFrame(pp)}


def target_row(frames, player="AAA-WR", week=8, stat="receiving_yards", cfg=None):
    cfg = cfg or V6Config()
    t = build_table(frames, cfg)
    m = matrix(t, stat, cfg)
    r = m[(m.player_id == player) & (m.week == week)]
    return r.iloc[0]


def feats(row):
    return np.array([row[f] for f in F], dtype=float)


def _mutate(frames, week, col, value, player="AAA-WR", key="stats"):
    f = {k: v.copy() for k, v in frames.items()}
    d = f[key]
    if key == "stats":
        d.loc[(d.week == week) & (d.player_id == player), col] = value
    else:
        gids = set(f["stats"][(f["stats"].week == week)]["game_id"])
        d.loc[d.game_id.isin(gids) & (d.gsis_id == player), col] = value
    return f


def test_target_game_stats_cannot_change_its_features():
    fr = synth()
    a = feats(target_row(fr))
    b = feats(target_row(_mutate(fr, 8, "targets", 40)))
    c = feats(target_row(_mutate(fr, 8, "receiving_yards", 999.0)))
    np.testing.assert_array_equal(a, b)
    np.testing.assert_array_equal(a, c)


def test_future_game_stats_cannot_change_earlier_features():
    fr = synth()
    a = feats(target_row(fr))
    b = feats(target_row(_mutate(fr, 9, "targets", 1)))
    np.testing.assert_array_equal(a, b)


def test_earlier_game_stats_do_change_features():
    fr = synth()
    a = feats(target_row(fr))
    b = feats(target_row(_mutate(fr, 7, "targets", 30)))
    assert not np.allclose(a, b, equal_nan=True)


def test_intra_week_thursday_in_sunday_night_out():
    fr = synth()
    thu = fr["schedules"].query("week == 6").iloc[0]["game_id"]
    snf = fr["schedules"].query("week == 6").iloc[1]["game_id"]
    as_of = pd.Timestamp("2025-10-12T19:00:00Z")   # Sunday afternoon ET of week 6
    cut = cut_frames(fr, as_of)
    assert thu in set(cut["stats"]["game_id"])
    assert snf not in set(cut["stats"]["game_id"])


def test_assert_pregame_raises_on_late_stamp_and_missing_stamp():
    row = target_row(synth()).to_dict()
    assert assert_pregame(row, F) <= pd.Timestamp(row["as_of_utc"])
    late = dict(row, _avail_injury=pd.Timestamp(row["as_of_utc"]) + pd.Timedelta(minutes=1))
    with pytest.raises(LeakageError):
        assert_pregame(late, F)
    missing = dict(row, _avail_depth=None)
    with pytest.raises(LeakageError):
        assert_pregame(missing, F)


def test_target_game_snap_rows_never_enter():
    fr = synth()
    a = feats(target_row(fr))
    b = feats(target_row(_mutate(fr, 8, "offense_pct", 0.01, key="snaps")))
    np.testing.assert_array_equal(a, b)
    c = feats(target_row(_mutate(fr, 7, "offense_pct", 0.01, key="snaps")))
    assert not np.allclose(a, c, equal_nan=True)


def test_injury_report_after_as_of_is_not_admitted():
    fr = synth()
    t = build_table(fr, V6Config())
    r = t[(t.player_id == "AAA-WR") & (t.week == 6)].iloc[0]
    assert r["injury_missing"] == 0 and r["injury_status"] == 1
    early = fr["stats"][fr["stats"].week == 6][["player_id", "game_id", "team"]].query("player_id == 'AAA-WR'").copy()
    early["season"], early["week"] = 2025, 6
    early["as_of_utc"] = pd.Timestamp("2025-10-01T12:00:00Z")   # long before the report
    fr2 = {k: (v[v.week != 6] if k == "stats" else v) for k, v in fr.items()}
    t2 = build_table(fr2, V6Config(), targets=early)
    r2 = t2[(t2.player_id == "AAA-WR") & (t2.week == 6)].iloc[0]
    assert r2["injury_missing"] == 1 and r2["injury_status"] == 0


def _wr_out(frames, weeks, status="Out"):
    """AAA-WR sits out ``weeks``: on the report, and (like a real inactive) no stats/snap row."""
    f = {k: v.copy() for k, v in frames.items()}
    gids = set(f["stats"][f["stats"].week.isin(weeks)]["game_id"])
    f["stats"] = f["stats"][~(f["stats"].week.isin(weeks) & (f["stats"].player_id == "AAA-WR"))]
    f["snaps"] = f["snaps"][~(f["snaps"].game_id.isin(gids) & (f["snaps"].gsis_id == "AAA-WR"))]
    f["injuries"] = pd.concat([f["injuries"], pd.DataFrame([
        {"season": 2025, "week": w, "gsis_id": "AAA-WR", "report_status": status,
         "practice_status": "Did Not Participate In Practice"} for w in weeks])], ignore_index=True)
    return f


def test_teammate_ruled_out_frees_his_target_share_without_leaking():
    """vacated_source="injury_report": an Out teammate has no row in the game, so his
    share comes from the report + his last game played. The legacy default (what
    the frozen models were trained on) never fires for exactly that reason."""
    base = synth()
    fr = _wr_out(base, [8])
    cfg = V6Config(vacated_source="injury_report")
    assert cfg.feature_hash() != V6Config().feature_hash() and V6Config().feature_hash() == "a5b057ce9895"
    legacy = target_row(fr, player="AAA-RB")
    assert legacy["target_share_vacated_adj"] == pytest.approx(legacy["target_share_ewm8"])
    rb = lambda frames, wk=8: target_row(frames, player="AAA-RB", week=wk, cfg=cfg)  # noqa: E731
    r = rb(fr)
    assert r["target_share_vacated_adj"] > r["target_share_ewm8"] * 1.5      # the WR owned ~70 % of targets
    r7 = rb(fr, 7)
    assert r7["target_share_vacated_adj"] == pytest.approx(r7["target_share_ewm8"])   # he played week 7
    other = target_row(fr, player="BBB-RB", week=8, cfg=cfg)
    assert other["target_share_vacated_adj"] == pytest.approx(other["target_share_ewm8"])  # other team untouched
    # no leakage: the target game's and later games' stats cannot move the feature
    np.testing.assert_array_equal(feats(r), feats(rb(_mutate(fr, 8, "targets", 40, player="AAA-RB"))))
    np.testing.assert_array_equal(feats(r), feats(rb(_mutate(fr, 9, "targets", 40))))
    # ...but the absent player's earlier games do
    assert rb(_mutate(fr, 7, "targets", 1))["_vacated"] < r["_vacated"]
    # Questionable frees nothing; a long absence is already in the teammates' own shares
    q = rb(_wr_out(base, [8], status="Questionable"))
    assert q["target_share_vacated_adj"] == pytest.approx(q["target_share_ewm8"])
    long_out = rb(_wr_out(base, [3, 4, 5, 6, 7, 8]))
    assert long_out["target_share_vacated_adj"] == pytest.approx(long_out["target_share_ewm8"])
    # a report that is not public at the prediction time is not used
    tgt = pd.DataFrame([{"player_id": "AAA-RB", "game_id": fr["stats"].query("week == 8 and team == 'AAA'").game_id.iloc[0],
                         "team": "AAA", "season": 2025, "week": 8, "as_of_utc": pd.Timestamp("2025-10-20T12:00:00Z")}])
    fr2 = {k: (v[v.week != 8] if k == "stats" else v) for k, v in fr.items()}
    early = build_table(fr2, cfg, targets=tgt)
    e = early[(early.player_id == "AAA-RB") & (early.week == 8)].iloc[0]
    assert e["target_share_vacated_adj"] == pytest.approx(e["target_share_ewm8"])
