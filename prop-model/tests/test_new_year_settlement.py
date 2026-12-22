"""January 1 must not un-settle the season (2026-12-21 audit, finding 1).

The weekly cache is keyed by season list, so a rollover leaves two files that
both hold the current season. Every player then appeared twice, was dropped as
"ambiguous", and settled picks fell back to awaiting_verification.
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone

import pandas as pd
import pytest

from propmodel import data_pipeline as D, tracker as T
from propmodel.schedule import set_schedule
from tests.test_tracker import KEY, KICK, _empty, _final, _game, _iso

GOFF, GIBBS = "Jared Goff", "Jahmyr Gibbs"


@pytest.fixture(autouse=True)
def _no_schedule():
    set_schedule(None)
    yield
    set_schedule(None)


def _week(goff=251.0, gibbs=80.0, extra=()):
    rows = [("00-1", GOFF, "DET", goff, 5.0), ("00-2", GIBBS, "DET", 0.0, gibbs), *extra]
    return pd.DataFrame([{
        "player_id": i, "player_name": n, "player_display_name": n, "position": "QB", "recent_team": t,
        "opponent_team": "GB", "season": 2026, "week": 12, "gameday": "2026-11-29", "games": 1,
        "passing_yards": p, "rushing_yards": r, "receiving_yards": 0.0, "receptions": 0.0} for i, n, t, p, r in rows])


def _cache(tmp_path, *frames):
    tmp_path.mkdir(exist_ok=True)
    for old in tmp_path.glob("*.pkl"):
        old.unlink()
    for i, f in enumerate(frames):
        f.to_pickle(tmp_path / f"{i}.pkl")
    return tmp_path


def _official(cache):
    out = T.official_actuals(cache, _iso(KICK), ["DET", "GB"])
    out.pop("__participants__", None)
    return out


@pytest.mark.parametrize("today,last", [
    (date(2026, 12, 31), 2026), (date(2027, 1, 1), 2026), (date(2027, 2, 28), 2026), (date(2027, 3, 1), 2027),
    (date(2026, 9, 10), 2026)])
def test_default_seasons_follow_the_nfl_season_not_the_calendar(monkeypatch, today, last):
    class Clock(date):
        @classmethod
        def today(cls):
            return today
    monkeypatch.setattr(D, "date", Clock)
    assert D.default_seasons() == [last - 3, last - 2, last - 1, last]


def test_same_player_week_in_two_cache_files_is_one_player(tmp_path):
    one = _official(_cache(tmp_path, _week()))
    assert one[("jared goff", "passing_yards")] == 251.0
    assert _official(_cache(tmp_path, _week(), _week())) == one


def test_genuine_conflicts_stay_ambiguous(tmp_path):
    # two different players sharing a name
    twins = _week(extra=[("00-9", GOFF, "GB", 10.0, 0.0)])
    got = _official(_cache(tmp_path, twins, twins))
    assert ("jared goff", "passing_yards") not in got and got[("jahmyr gibbs", "rushing_yards")] == 80.0
    # the files disagree about one stat: only that stat is unusable
    got = _official(_cache(tmp_path, _week(), _week(goff=260.0)))
    assert ("jared goff", "passing_yards") not in got and got[("jared goff", "rushing_yards")] == 5.0


def _settled(tmp_path, game=None):
    """File-backed stores with every pick settled from nflverse."""
    ledger, tracker = tmp_path / "ledger.json", tmp_path / "tracker.json"
    ledger.write_text(json.dumps({"version": 1, "games": {KEY: game or _game()}}))
    T.run_lock(ledger, tracker, now=KICK - timedelta(hours=1))
    cache = _cache(tmp_path / "cache", _week())
    T.run_settle(ledger, tracker, cache_dir=cache, now=KICK + timedelta(hours=20))
    before = T.read_tracker(tracker)["picks"]
    assert before and {p["status"] for p in before.values()} <= {"won", "lost"}
    assert {p["settlement"]["source"] for p in before.values()} == {"nflverse"}
    return ledger, tracker, cache, before


JAN1 = datetime(2027, 1, 1, 12, 40, tzinfo=timezone.utc)


@pytest.mark.parametrize("frames", [(), (_week(), _week(goff=260.0, gibbs=81.0)),
                                    (_week(extra=[("00-9", GOFF, "GB", 1.0, 1.0), ("00-8", GIBBS, "GB", 1.0, 1.0)]),)])
def test_missing_or_ambiguous_source_never_unsettles(tmp_path, frames):
    ledger, tracker, cache, before = _settled(tmp_path)
    _cache(cache, *frames)
    T.run_settle(ledger, tracker, cache_dir=cache, now=JAN1)
    assert T.read_tracker(tracker)["picks"] == before


def test_losing_nflverse_does_not_regrade_from_the_espn_box_score(tmp_path):
    game = _final(_game(), {GOFF: {"passing_yards": 240.0}, GIBBS: {"rushing_yards": 60.0}})
    ledger, tracker, cache, before = _settled(tmp_path, game)
    _cache(cache)
    T.run_settle(ledger, tracker, cache_dir=cache, now=JAN1)
    assert T.read_tracker(tracker)["picks"] == before


def test_a_real_stat_correction_still_regrades(tmp_path):
    ledger, tracker, cache, before = _settled(tmp_path)
    _cache(cache, _week(goff=240.0), _week(goff=240.0))
    T.run_settle(ledger, tracker, cache_dir=cache, now=JAN1)
    pid = T.pick_id("v3", KEY, GOFF, "passing_yards")  # over 245.5
    p = T.read_tracker(tracker)["picks"][pid]
    assert (before[pid]["status"], p["status"], p["actual"]) == ("won", "lost", 240.0)
    assert p["corrections"][-1]["from"] == 251.0 and p["corrections"][-1]["previousStatus"] == "won"


def test_canceled_game_still_voids_a_settled_pick():
    data, g = _empty(), _final(_game(), {GOFF: {"passing_yards": 251.0}, GIBBS: {"rushing_yards": 80.0}})
    T.lock_game(data, KEY, g, now=KICK - timedelta(hours=1))
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=5))
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=6), game_status="canceled")
    assert {p["status"] for p in data["picks"].values()} == {"void"}
    T.settle_game(data, KEY, None, now=JAN1)  # the status is only sent once
    assert {p["status"] for p in data["picks"].values()} == {"void"}
