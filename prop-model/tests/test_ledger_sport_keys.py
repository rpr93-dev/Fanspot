"""Two leagues, one ledger key (audit finding 9): on 2026-12-27 both the NFL
and the NHL play CAR @ PIT. NHL and MLB records get the sport in their key;
NFL and NBA keys, and every record already stored, stay as they are."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

import line_refresh as LR
from propmodel import ledger as L

ROOT = Path(__file__).resolve().parents[1]
GAME = ("CAR", "PIT", "20261227")


def _rec(stat, kickoff, line=1.5):
    return {"kickoff": kickoff, "lines": [{"player": "A", "stat": stat, "line": line, "over": -110, "under": -110}]}


NFL, NHL = _rec("rushing_yards", "2026-12-27T18:00Z", 50.5), _rec("saves", "2026-12-28T00:00Z", 24.5)


@pytest.mark.parametrize("first", ["NFL", "NHL"])
def test_the_two_games_do_not_mix(tmp_path, first):
    path = tmp_path / "l.json"
    writes = [lambda: L.record_lines(*GAME, NFL, path), lambda: L.record_lines(*GAME, NHL, path, sport="NHL")]
    for w in writes if first == "NFL" else writes[::-1]:
        w()
    assert set(L.read_ledger(path)["games"]) == {"20261227|CAR|PIT", "20261227|CAR|PIT|NHL"}
    nfl, nhl = L.load_game(*GAME, path), L.load_game(*GAME, path, sport="nhl")
    assert (nfl["kickoff"], nhl["kickoff"]) == ("2026-12-27T18:00:00+00:00", "2026-12-28T00:00:00+00:00")
    assert [s["lines"][0]["stat"] for s in nfl["lines"] + nhl["lines"]] == ["rushing_yards", "saves"]


def test_records_stored_before_this_keep_working(tmp_path):
    path = tmp_path / "l.json"
    L.record_lines(*GAME, NHL, path)  # as stored until now
    assert L.load_game(*GAME, path, sport="NHL")["lines"]
    L.record_lines(*GAME, NHL, path, sport="NHL")
    L.freeze_final_lines(*GAME, path, sport="NHL")
    games = L.read_ledger(path)["games"]
    assert list(games) == ["20261227|CAR|PIT"] and len(games["20261227|CAR|PIT"]["lines"]) == 2


def test_another_leagues_record_is_never_returned(tmp_path):
    path = tmp_path / "l.json"
    L.record_lines(*GAME, NFL, path)
    assert L.load_game(*GAME, path, sport="NHL") is None


def test_nfl_and_nba_keys_are_unchanged():
    assert {L.make_key(*GAME), L.make_key(*GAME, sport="NFL"), L.make_key(*GAME, sport="nba")} == {"20261227|CAR|PIT"}


def test_cli_takes_the_sport(tmp_path):
    rec, path = tmp_path / "r.json", tmp_path / "l.json"
    rec.write_text(json.dumps(NHL))
    base = [sys.executable, str(ROOT / "prop-model-ledger.py")]
    who = ["--team", "CAR", "--opponent", "PIT", "--event-date", "20261227", "--ledger", str(path), "--sport", "NHL"]
    subprocess.run([*base, "lines", *who, "--data", str(rec)], check=True, capture_output=True)
    subprocess.run([*base, "finalize", *who], check=True, capture_output=True)
    assert L.read_ledger(path)["games"]["20261227|CAR|PIT|NHL"]["finalLines"]["frozen"]


def test_refresh_names_the_sport_only_for_nhl_and_mlb():
    assert [LR.ledger_sport({"sport": s}) for s in ("NFL", "NBA", "NHL", "MLB")] == [
        {}, {}, {"sport": "NHL"}, {"sport": "MLB"}]
