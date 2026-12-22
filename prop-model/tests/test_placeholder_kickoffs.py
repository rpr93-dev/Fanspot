"""ESPN sends midnight Eastern with timeValid=false until a kickoff is set
(audit finding 2). Banked as real, it makes every same-day capture "after
kickoff", and the first kickoff stored used to be final."""
from __future__ import annotations

import datetime as dt

import pytest

import line_refresh as LR
from propmodel import ledger as L

UTC = dt.timezone.utc
NOW = dt.datetime(2026, 12, 30, 12, 0, tzinfo=UTC)
FAKE, REAL = "2027-01-03T05:00Z", "2027-01-03T18:00Z"


def _event(date, time_valid):
    comp = {"competitors": [{"homeAway": "away", "team": {"abbreviation": "DEN"}},
                            {"homeAway": "home", "team": {"abbreviation": "NE"}}]}
    if time_valid is not None:
        comp["timeValid"] = time_valid
    return {"id": "1", "date": date, "status": {"type": {"name": "STATUS_SCHEDULED"}}, "competitions": [comp]}


@pytest.mark.parametrize("time_valid,kept", [(True, 1), (None, 1), (False, 0)])
def test_a_game_without_a_kickoff_time_is_not_captured_yet(time_valid, kept):
    pre = []
    LR._classify([_event(REAL if kept else FAKE, time_valid)], NOW, NOW + dt.timedelta(hours=168), pre, [], set(), "NFL")
    assert len(pre) == kept


def _bank(path, at, kickoff, line=50.5):
    L.record_lines("DEN", "NE", "20270103", {"recordedAt": at, "kickoff": kickoff, "lines": [
        {"player": "A", "stat": "rushing_yards", "line": line, "over": -110, "under": -110}]}, path)
    return L.load_game("DEN", "NE", "20270103", path)


@pytest.mark.parametrize("fake", [FAKE, "2026-10-04T04:00Z"])  # EST and EDT midnights
def test_a_real_kickoff_replaces_a_stored_placeholder(tmp_path, fake):
    path = tmp_path / "l.json"
    _bank(path, "2026-10-01T12:00:00+00:00", fake, 48.5)
    game = _bank(path, "2027-01-03T16:00:00+00:00", REAL, 51.5)
    assert L.parse_iso(game["kickoff"]) == L.parse_iso(REAL)
    assert game["finalLines"]["lines"][0]["line"] == 51.5  # that morning's capture is the closing one again


def test_a_real_kickoff_is_still_never_moved(tmp_path):
    path = tmp_path / "l.json"
    _bank(path, "2027-01-01T12:00:00+00:00", REAL)
    for later in ("2027-01-03T21:25Z", FAKE, None):
        assert L.parse_iso(_bank(path, "2027-01-02T12:00:00+00:00", later)["kickoff"]) == L.parse_iso(REAL)
