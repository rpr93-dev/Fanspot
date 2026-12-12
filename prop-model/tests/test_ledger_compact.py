"""Ledger compaction keeps exactly what grading, the trackers and backfill read."""
import copy
from datetime import timedelta

from propmodel import tracker as T
from propmodel.ledger_compact import compact, odds_times
from tests.test_tracker import KEY, KICK, _empty, _game, _iso


def _snap(ts, line, player="Jared Goff", stat="passing_yards"):
    return {"recordedAt": _iso(ts), "source": "hourly-refresh",
            "lines": [{"player": player, "stat": stat, "line": line, "book": "DraftKings", "over": -110, "under": -110}]}


def _hourly_game():
    # Prediction at KICK-20h with no price on its rows: the price comes from captures.
    snaps = [_snap(KICK - timedelta(hours=h), 240.5 + h) for h in range(40, 0, -1)]
    snaps += [_snap(KICK + timedelta(hours=1), 199.5)]  # in-game pull, never used
    return _game(with_prices=False, lines=snaps)


def _locked_rows(game):
    data = _empty()
    T.lock_game(data, KEY, game, now=KICK + timedelta(days=4), origin="backfill")
    return sorted((p["modelVersion"], p["player"], p["stat"], p["line"], p["oddsAt"], p["side"])
                  for p in data["picks"].values())


def test_compaction_drops_unused_snapshots_but_backfill_is_identical():
    game = _hourly_game()
    before = _locked_rows(copy.deepcopy(game))
    ledger = {"games": {KEY: game}}
    out = compact(ledger, {}, now=KICK + timedelta(days=4))
    kept = ledger["games"][KEY]["lines"]
    assert out["games"] == 1 and len(kept) < 5 and out["snapshotsDropped"] >= 37
    assert all(s["recordedAt"] < _iso(KICK) for s in kept)  # post-kickoff pull dropped
    assert _iso(KICK - timedelta(hours=1)) in {s["recordedAt"] for s in kept}  # closing kept
    assert _locked_rows(ledger["games"][KEY]) == before


def test_compaction_keeps_tracker_odds_times_and_runs_once():
    game = _hourly_game()
    game["pre"] = {}  # no prediction rows: only closing + tracker captures survive
    used = _iso(KICK - timedelta(hours=30))
    ledger = {"games": {KEY: game}}
    compact(ledger, {KEY: {used}}, now=KICK + timedelta(days=4))
    assert {s["recordedAt"] for s in ledger["games"][KEY]["lines"]} == {used, _iso(KICK - timedelta(hours=1))}
    again = compact(ledger, {KEY: set()}, now=KICK + timedelta(days=9))
    assert again["games"] == 0


def test_recent_games_are_left_alone():
    ledger = {"games": {KEY: _hourly_game()}}
    assert compact(ledger, {}, now=KICK + timedelta(days=1))["games"] == 0
    assert len(ledger["games"][KEY]["lines"]) == 41


def test_odds_times_collects_both_trackers():
    nfl = {"picks": {"a": {"gameKey": KEY, "oddsAt": "t1"}}}
    nba = {"games": {"20270101|BOS|NYK": {"oddsAt": "t2"}}}
    assert odds_times(nfl, nba) == {KEY: {"t1"}, "20270101|BOS|NYK": {"t2"}}
