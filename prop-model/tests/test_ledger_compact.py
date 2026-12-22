"""Ledger compaction keeps exactly what grading, the trackers and backfill read."""
import copy
import json
import subprocess
import sys
import time
from datetime import timedelta
from pathlib import Path

from propmodel import ledger as L, tracker as T
from propmodel.nba import tracker_nba as N
from propmodel.ledger_compact import compact, odds_times
from tests.test_tracker import KEY, KICK, _empty, _game, _iso

ROOT = Path(__file__).resolve().parents[1]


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


def _stores(tmp_path, game):
    ledger, tracker, nba = tmp_path / "ledger.json", tmp_path / "tracker.json", tmp_path / "nba.json.gz"
    L.write_ledger({"version": 1, "games": {KEY: game}}, ledger)
    T.write_tracker({"version": 1, "picks": {}, "byGame": {}, "log": []}, tracker)
    N.write_tracker({"version": 2, "games": {}, "picks": {}, "byGame": {}, "log": []}, nba)
    return ledger, tracker, nba


def _cli(ledger, tracker, nba, *extra):
    # A real process: the old command waited forever on a lock it already held.
    r = subprocess.run([sys.executable, str(ROOT / "prop-model-tracker.py"), "compact-ledger", "--ledger", str(ledger),
                        "--tracker", str(tracker), "--nba-tracker", str(nba), *extra],
                       capture_output=True, text=True, timeout=30)
    return r.returncode, json.loads(r.stdout)


def test_the_command_finishes_and_writes(tmp_path):
    paths = _stores(tmp_path, _hourly_game())
    before = paths[0].read_bytes()
    rc, plan = _cli(*paths, "--dry-run")
    assert rc == 0 and plan["games"] == 1 and plan["dryRun"] is True
    assert paths[0].read_bytes() == before
    rc, out = _cli(*paths)
    assert rc == 0 and out["snapshotsDropped"] == plan["snapshotsDropped"] and out["bytesAfter"] == plan["bytesAfter"]
    assert out["bytesAfter"] == paths[0].stat().st_size < out["bytesBefore"] == len(before)


def test_refuses_to_run_without_the_trackers(tmp_path):
    # with no picks to consult, it would delete the captures they were priced from
    for missing in (1, 2):
        paths = _stores(tmp_path, _hourly_game())
        paths[missing].unlink()
        before = paths[0].read_bytes()
        rc, out = _cli(*paths)
        assert rc == 1 and out["ok"] is False and paths[0].read_bytes() == before


def test_keeps_the_last_quote_of_every_prop_not_only_the_closing_capture():
    """Closing-line value uses a prop's last quote before kickoff. DraftKings
    pulls props early, so that is often not in the game's closing capture."""
    game = _hourly_game()
    game["pre"] = {}
    early = KICK - timedelta(hours=5, minutes=30)
    game["lines"].append(_snap(early, 61.5, player="Jahmyr Gibbs", stat="rushing_yards"))
    unpriced = _snap(KICK - timedelta(hours=4, minutes=30), 60.5, player="Jahmyr Gibbs", stat="rushing_yards")
    unpriced["lines"][0]["under"] = None  # not a usable quote
    game["lines"].append(unpriced)
    ledger = {"games": {KEY: game}}
    compact(ledger, {}, now=KICK + timedelta(days=4))
    assert {s["recordedAt"] for s in ledger["games"][KEY]["lines"]} == {_iso(early), _iso(KICK - timedelta(hours=1))}


def test_a_capture_banked_during_compaction_survives(tmp_path):
    ledger, tracker, nba = _stores(tmp_path, _hourly_game())
    with L.FileLock(ledger):  # hold both back so they start together
        jobs = [subprocess.Popen([sys.executable, str(ROOT / "prop-model-tracker.py"), "compact-ledger", "--ledger",
                                  str(ledger), "--tracker", str(tracker), "--nba-tracker", str(nba)],
                                 stdout=subprocess.DEVNULL)]
        for i in range(4):
            rec = tmp_path / f"{i}.json"
            rec.write_text(json.dumps({"lines": [{"player": "A", "stat": "points", "line": i + 0.5}]}))
            jobs.append(subprocess.Popen([sys.executable, str(ROOT / "prop-model-ledger.py"), "lines", "--team", "BOS",
                                          "--opponent", "NYK", "--event-date", "20270114", "--data", str(rec),
                                          "--ledger", str(ledger)], stdout=subprocess.DEVNULL))
        time.sleep(0.5)
    assert [j.wait(30) for j in jobs] == [0] * 5
    assert len(L.load_game("BOS", "NYK", "20270114", ledger)["lines"]) == 4
    assert L.read_ledger(ledger)["games"][KEY]["compacted"]


def test_keeps_the_quote_a_pick_was_priced_from_when_its_time_is_between_captures():
    # NFL picks priced from the snapshot row carry the snapshot's time, not a capture's
    game = _hourly_game()
    game["pre"] = {}
    ledger = {"games": {KEY: game}}
    compact(ledger, {KEY: {_iso(KICK - timedelta(hours=9, minutes=20))}}, now=KICK + timedelta(days=4))
    assert {s["recordedAt"] for s in ledger["games"][KEY]["lines"]} == {
        _iso(KICK - timedelta(hours=10)), _iso(KICK - timedelta(hours=1))}
