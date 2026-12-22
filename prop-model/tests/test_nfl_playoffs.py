"""NFL playoff games in the jobs and in the forward evaluation.

/api/schedule-week serves the playoff rounds as weeks 19-22, so the jobs see
them from week 17 on, first as TBD @ TBD at midnight Eastern. V6 has only
regular-season games, so no snapshot or tracker pick is made for them. Their
line captures are still taken, for the registered QBR experiment.
"""
from __future__ import annotations

import datetime as dt
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

import daily_warm as DW
import line_refresh as LR
from propmodel import ledger as L, tracker as T
from tests.test_tracker import _empty, _game

ROOT = Path(__file__).resolve().parents[1]
UTC = dt.timezone.utc


# Last regular-season and first playoff kickoffs (nflverse schedule; 2026 from ESPN)
@pytest.mark.parametrize("last,first", [
    ("2023-01-09T01:20Z", "2023-01-14T21:30Z"), ("2024-01-08T01:20Z", "2024-01-13T21:30Z"),
    ("2025-01-06T01:20Z", "2025-01-11T21:30Z"), ("2026-01-05T01:20Z", "2026-01-10T21:30Z"),
    ("2027-01-11T01:20Z", "2027-01-16T05:00Z")])
def test_playoffs_start_after_the_last_regular_weekend(last, first):
    assert not L.is_nfl_playoffs(L.parse_iso(last))
    assert L.is_nfl_playoffs(L.parse_iso(first))


@pytest.mark.parametrize("when,playoffs", [("2026-09-10T00:20Z", False), ("2026-12-27T18:00Z", False),
                                           ("2027-02-14T23:30Z", True), ("2027-03-01T18:00Z", False)])
def test_other_dates(when, playoffs):
    assert L.is_nfl_playoffs(L.parse_iso(when)) is playoffs


def test_no_nfl_playoff_snapshot_is_stored(tmp_path):
    ledger = tmp_path / "ledger.json"
    rows = [{"player": "A", "stat": "passing_yards", "projection": 240.0}]
    post = lambda day, **meta: L.record_pre("BUF", "KC", day, {"rows": rows, **meta}, ledger)  # noqa: E731
    with pytest.raises(L.PlayoffsNotTracked):
        post("20270116", sport="NFL", kickoff="2027-01-16T21:30Z")
    with pytest.raises(L.PlayoffsNotTracked):
        post("20270117", sport="NFL")  # no kickoff known: the game day decides
    assert not ledger.exists()
    post("20270110", sport="NFL", kickoff="2027-01-10T18:00Z")
    post("20270116", sport="NBA", kickoff="2027-01-17T00:30Z")
    assert len(L.read_ledger(ledger)["games"]) == 2


def test_the_ledger_command_reports_it_without_a_traceback(tmp_path):
    rec = tmp_path / "r.json"
    rec.write_text(json.dumps({"rows": [], "sport": "NFL"}))
    r = subprocess.run([sys.executable, str(ROOT / "prop-model-ledger.py"), "pre", "--team", "BUF", "--opponent", "KC",
                        "--event-date", "20270116", "--data", str(rec), "--ledger", str(tmp_path / "l.json")],
                       capture_output=True, text=True)
    assert r.returncode == 0 and json.loads(r.stdout)["error"] == "NFL_PLAYOFFS_NOT_TRACKED"


@pytest.mark.parametrize("origin", ["live", "backfill"])
def test_no_playoff_tracker_picks(origin):
    kick = dt.datetime(2027, 1, 16, 21, 30, tzinfo=UTC)
    data, game = _empty(), json.loads(json.dumps(_game()))
    shift = kick - L.parse_iso(game["kickoff"])
    moved = json.loads(re.sub(r"2026-1\d-\d\dT[\d:]+\+00:00", lambda m: (L.parse_iso(m[0]) + shift).isoformat(),
                              json.dumps(game)))
    out = T.lock_game(data, "20270116|DET|GB", moved, now=kick - dt.timedelta(hours=1), origin=origin)
    assert out["skipped"] == "nfl_playoffs_not_tracked" and not data["picks"]
    # the same record in the regular season does lock
    assert T.lock_game(_empty(), "20261129|DET|GB", game, now=kick - shift - dt.timedelta(hours=1))["created"] > 0


# ── jobs ────────────────────────────────────────────────────────────────────
NOW = dt.datetime(2027, 1, 16, 3, 0, tzinfo=UTC)


def _event(eid, date, away, home):
    return {"id": eid, "date": date, "status": {"type": {"name": "STATUS_SCHEDULED", "state": "pre"}},
            "competitions": [{"timeValid": away != "TBD", "competitors": [
                {"homeAway": "away", "team": {"abbreviation": away}},
                {"homeAway": "home", "team": {"abbreviation": home}}]}]}


@pytest.fixture
def web(monkeypatch):
    """The web app's /api/schedule-week during a playoff round, and a log of every other request."""
    asked, posts = [], []
    state = {"week": 19}

    def get(base, path, timeout=None):
        asked.append(path)
        if "schedule-week" not in path:
            return {"projections": []}
        m = re.search(r"week=(\d+)", path)
        week = int(m[1]) if m else state["week"]
        if week > 22:
            raise RuntimeError("HTTP Error 400")
        games = {19: [_event("a", "2027-01-16T21:30Z", "BUF", "KC"), _event("b", "2027-01-17T05:00Z", "TBD", "TBD"),
                      _event("c", "2027-01-18T05:00Z", "TBD", "SEA")]}
        return {"week": week, "events": games.get(week, [_event(f"t{week}", "2027-01-19T05:00Z", "TBD", "TBD")])}

    def post(base, path, body, timeout=None):
        posts.append((path, body))
        return {"ok": True, "results": {}, "scrapedAt": None}
    for mod in (LR, DW):
        monkeypatch.setattr(mod, "get", get)
        monkeypatch.setattr(mod, "post", post)
        monkeypatch.setattr(mod, "get_json", lambda url, timeout=None: {"events": []})
    monkeypatch.setattr(LR.time, "sleep", lambda s: None)

    class Clock(dt.datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW
    monkeypatch.setattr(DW.dt, "datetime", Clock)
    monkeypatch.setattr("sys.argv", ["job", "--base", "http://x", "--hours", "168"])
    return state, asked, posts


JOBS = pytest.mark.parametrize("job", [lambda: LR.main(["--base", "http://x"], now=NOW), DW.main], ids=["refresh", "warm"])


@JOBS
def test_jobs_ignore_undecided_games(web, capsys, job):
    _, asked, posts = web
    job()
    out = capsys.readouterr().out
    assert "TBD" not in out + json.dumps(asked) + json.dumps(posts)


@JOBS
def test_jobs_do_not_ask_past_the_super_bowl(web, capsys, job):
    state, asked, _ = web
    state["week"] = 21
    job()
    assert [re.search(r"week=(\d+)", p)[1] for p in asked if "&week=" in p] == ["22"]
    assert "failed:" not in capsys.readouterr().out


# ── line captures (what the QBR experiment picks from) ──────────────────────
def test_decided_playoff_games_are_still_captured(web, tmp_path):
    _, _, posts = web
    LR.main(["--base", "http://x"], now=NOW)
    assert [b["team"] for p, b in posts if p == "/api/dk-props"] == ["BUF"]
    path = tmp_path / "l.json"
    L.record_lines("BUF", "KC", "20270116", {"kickoff": "2027-01-16T21:30Z", "lines": [
        {"player": "A", "stat": "rushing_yards", "line": 40.5, "over": -110, "under": -110}]}, path)
    (game,) = L.read_ledger(path)["games"].values()
    assert len(game["lines"]) == 1
