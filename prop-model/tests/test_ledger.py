"""Tests for propmodel/ledger.py — no network, no pandas."""
import json

import pytest

from propmodel import ledger


@pytest.fixture()
def path(tmp_path):
    return tmp_path / "ledger.json"


def _pre_record():
    return {
        "asOf": "2026-09-09",
        "dataThrough": "09/07/2026",
        "rows": [
            {"player": "Drake Maye", "stat": "passing_yards", "projection": 231.5,
             "pred_sd": 48.0, "line": 232.5, "book": "Consensus", "pick": "under", "prob": 0.52},
            {"player": "Drake Maye", "stat": "tds", "projection": 1.4,
             "pred_sd": 0.9, "line": None},
        ],
    }


def _live_point(q=1, val=167):
    return {
        "quarters": q,
        "state": "in",
        "rows": {"Drake Maye": {"passing_yards": val, "tds": 2}},
    }


def test_key_normalization():
    assert ledger.make_key("ne", "nyj", "2026-09-09") == "20260909|NE|NYJ"
    assert ledger.make_key("NE", "NYJ", "20260909") == "20260909|NE|NYJ"
    with pytest.raises(ValueError):
        ledger.make_key("NE!", "NYJ", "20260909")
    with pytest.raises(ValueError):
        ledger.make_key("NE", "NYJ", "soon")


def test_record_pre_roundtrip(path):
    env = ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    assert env["rows"] == _pre_record()["rows"]
    assert env["recordedAt"]
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert game["team"] == "NE" and game["opponent"] == "NYJ"
    assert game["pre"]["meta"]["asOf"] == "2026-09-09"
    # file is valid JSON on disk
    on_disk = json.loads(path.read_text())
    assert on_disk["games"]["20260909|NE|NYJ"]["pre"]["rows"][0]["player"] == "Drake Maye"


def test_record_pre_replaces(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    rec = _pre_record()
    rec["rows"] = [{"player": "X", "stat": "tds", "projection": 1.0}]
    ledger.record_pre("NE", "NYJ", "20260909", rec, path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert game["pre"]["rows"] == [{"player": "X", "stat": "tds", "projection": 1.0}]


def test_record_pre_rejects_bad_rows(path):
    with pytest.raises(ValueError):
        ledger.record_pre("NE", "NYJ", "20260909", {"rows": "nope"}, path)
    with pytest.raises(ValueError):
        ledger.record_pre("NE", "NYJ", "20260909", {"nrows": []}, path)
    assert ledger.load_game("NE", "NYJ", "20260909", path) is None


def test_record_live_appends_and_caps(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    for q in (1, 2, 3):
        ledger.record_live("NE", "NYJ", "20260909", _live_point(q, 100 + q), path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert len(game["live"]) == 3
    assert game["live"][-1]["quarters"] == 3
    assert game["live"][-1]["rows"]["Drake Maye"]["passing_yards"] == 103

    ledger.MAX_LIVE_RECORDS = 5
    try:
        for q in range(4, 12):
            ledger.record_live("NE", "NYJ", "20260909", _live_point(q, q), path)
        game = ledger.load_game("NE", "NYJ", "20260909", path)
        assert len(game["live"]) == 5
        assert game["live"][-1]["quarters"] == 11
    finally:
        ledger.MAX_LIVE_RECORDS = 500


def test_record_live_without_pre(path):
    pt = ledger.record_live("NE", "NYJ", "20260909", _live_point(), path)
    assert pt["recordedAt"]
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert game["pre"] is None and len(game["live"]) == 1


def test_record_live_rejects_bad_rows(path):
    with pytest.raises(ValueError):
        ledger.record_live("NE", "NYJ", "20260909", {"rows": [1, 2]}, path)


def test_missing_game_and_corrupt_file(path, tmp_path):
    assert ledger.load_game("NE", "NYJ", "20260909", path) is None
    bad = tmp_path / "bad.json"
    bad.write_text("{nope")
    with pytest.raises(ledger.StoreCorrupt):  # not "no such game": the next write would erase it
        ledger.load_game("NE", "NYJ", "20260909", bad)
    assert ledger.list_games(path) == []


def test_list_games(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    ledger.record_live("NE", "NYJ", "20260909", _live_point(), path)
    ledger.record_pre("KC", "BUF", "20260910", _pre_record(), path)
    games = ledger.list_games(path)
    assert [g["key"] for g in games] == ["20260909|NE|NYJ", "20260910|KC|BUF"]
    ne = games[0]
    assert ne["hasPre"] and ne["liveCount"] == 1 and not ne["hasFinal"]


def test_status_completed(path):
    ledger.record_live("NE", "NYJ", "20260909",
                       {**_live_point(4), "final": True, "state": "post"}, path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert ledger.status_completed(game) is True
    assert ledger.list_games(path)[0]["hasFinal"] is True


def _lines_record(*lines):
    return {"source": "hourly-refresh",
            "lines": [{"player": p, "stat": s, "line": ln, "book": "DraftKings"}
                      for p, s, ln in lines]}


def test_record_lines_appends_and_tracks_closing(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _lines_record(("Drake Maye", "passing_yards", 230.5)), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _lines_record(("Drake Maye", "passing_yards", 235.5)), path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert len(game["lines"]) == 2
    # Pre-final: the latest snapshot is the closing-line candidate.
    assert game["finalLines"]["lines"][0]["line"] == 235.5
    assert not game["finalLines"].get("frozen")
    assert ledger.list_games(path)[0]["linesCount"] == 2


def test_record_lines_rejects_bad_rows(path):
    with pytest.raises(ValueError):
        ledger.record_lines("NE", "NYJ", "20260909", {"lines": "nope"}, path)
    with pytest.raises(ValueError):
        ledger.record_lines("NE", "NYJ", "20260909",
                           {"lines": [{"player": "", "stat": "tds"}]}, path)
    assert ledger.load_game("NE", "NYJ", "20260909", path) is None


def test_freeze_final_lines_locks_latest(path):
    ledger.record_lines("NE", "NYJ", "20260909",
                       _lines_record(("Drake Maye", "passing_yards", 230.5)), path)
    frozen = ledger.freeze_final_lines("NE", "NYJ", "20260909", path)
    assert frozen["frozen"] is True
    assert frozen["lines"][0]["line"] == 230.5
    # Later snapshots are stored but must not move the frozen close.
    ledger.record_lines("NE", "NYJ", "20260909",
                       _lines_record(("Drake Maye", "passing_yards", 250.5)), path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert game["finalLines"]["lines"][0]["line"] == 230.5
    assert len(game["lines"]) == 2
    # Idempotent.
    assert ledger.freeze_final_lines("NE", "NYJ", "20260909", path)["lines"][0]["line"] == 230.5


def test_final_live_point_auto_freezes_closing(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _lines_record(("Drake Maye", "passing_yards", 235.5)), path)
    ledger.record_live("NE", "NYJ", "20260909",
                       {**_live_point(4, 250), "final": True, "state": "post"}, path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert game["finalLines"]["frozen"] is True
    assert game["finalLines"]["lines"][0]["line"] == 235.5


def test_grade_game_against_closing_lines(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _lines_record(("Drake Maye", "passing_yards", 235.5)), path)
    ledger.record_live("NE", "NYJ", "20260909",
                       {**_live_point(4, 250), "final": True, "state": "post"}, path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    grade = ledger.grade_game(game)
    # passing_yards: proj 231.5 vs actual 250 (err 18.5), pre pick under 235.5 -> miss.
    # tds: proj 1.4 vs actual 2 (err 0.6), no line -> graded, unpicked.
    assert grade["n"] == 2
    assert grade["mae"] == pytest.approx((18.5 + 0.6) / 2)
    assert (grade["hits"], grade["picks"], grade["pushes"]) == (0, 1, 0)
    assert grade["hitRate"] == 0.0


def test_grade_ledger_running_totals(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    ledger.record_live("NE", "NYJ", "20260909",
                       {**_live_point(4, 250), "final": True, "state": "post"}, path)
    # Ungraded game (no final) must not pollute the running totals.
    ledger.record_pre("KC", "BUF", "20260910", _pre_record(), path)
    summary = ledger.grade_ledger(path)
    assert summary["games"] == 1 and summary["props"] == 2
    assert summary["hitRate"] is not None
    assert summary["byGame"][0]["key"] == "20260909|NE|NYJ"


def _timed_lines(recorded_at, kickoff=None, line=230.5):
    rec = {"source": "hourly-refresh", "recordedAt": recorded_at,
           "lines": [{"player": "Drake Maye", "stat": "passing_yards",
                      "line": line, "book": "DK NJ"}]}
    if kickoff:
        rec["kickoff"] = kickoff
    return rec


KICKOFF = "2026-09-09T17:00:00+00:00"


def test_kickoff_is_persisted_once(path):
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T10:00:00+00:00", KICKOFF), path)
    # A later capture with a different kickoff (bad caller) must not rewrite it.
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T11:00:00+00:00", "2026-09-09T23:00:00Z"), path)
    assert ledger.load_game("NE", "NYJ", "20260909", path)["kickoff"] == KICKOFF


def test_post_kickoff_capture_never_becomes_closing_line(path):
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T10:00:00+00:00", KICKOFF, line=230.5), path)
    # In-play refresh: after kickoff, so it must never be graded against.
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T18:00:00+00:00", KICKOFF, line=245.5), path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert len(game["lines"]) == 2  # append-only history keeps both
    assert game["finalLines"]["lines"][0]["line"] == 230.5
    frozen = ledger.freeze_final_lines("NE", "NYJ", "20260909", path)
    assert frozen["frozen"] is True
    assert frozen["lines"][0]["line"] == 230.5
    assert frozen["recordedAt"] == "2026-09-09T10:00:00+00:00"


def test_kickoff_boundary_is_strict(path):
    # A capture stamped exactly at kickoff is not "strictly before" it.
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T09:00:00+00:00", KICKOFF, line=229.5), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines(KICKOFF, KICKOFF, line=231.5), path)
    assert ledger.freeze_final_lines("NE", "NYJ", "20260909", path)["lines"][0]["line"] == 229.5


def test_freeze_without_pre_kickoff_capture_falls_back_to_pre_rows(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    # Only a post-kickoff capture exists: grading must fall back to the panel's
    # pre-snapshot line rather than a live number.
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T18:00:00+00:00", KICKOFF, line=245.5), path)
    frozen = ledger.freeze_final_lines("NE", "NYJ", "20260909", path)
    assert frozen["source"] == "pre-snapshot"
    assert frozen["lines"][0]["line"] == 232.5  # from _pre_record()


def test_no_kickoff_keeps_legacy_latest_snapshot(path):
    # Games captured before kickoff tracking existed must still grade.
    ledger.record_lines("NE", "NYJ", "20260909", _timed_lines("2026-09-09T10:00:00+00:00", line=230.5), path)
    ledger.record_lines("NE", "NYJ", "20260909", _timed_lines("2026-09-09T18:00:00+00:00", line=245.5), path)
    assert ledger.freeze_final_lines("NE", "NYJ", "20260909", path)["lines"][0]["line"] == 245.5


def test_final_live_point_respects_kickoff(path):
    ledger.record_pre("NE", "NYJ", "20260909", _pre_record(), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T10:00:00+00:00", KICKOFF, line=230.5), path)
    ledger.record_lines("NE", "NYJ", "20260909",
                       _timed_lines("2026-09-09T18:00:00+00:00", KICKOFF, line=245.5), path)
    ledger.record_live("NE", "NYJ", "20260909",
                       {**_live_point(4, 250), "final": True, "state": "post"}, path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert game["finalLines"]["frozen"] is True
    assert game["finalLines"]["lines"][0]["line"] == 230.5


def test_record_live_replay_is_idempotent(path):
    # Two views record the same period seconds apart (different clocks) —
    # the second write must not duplicate the point.
    pt = {"quarters": 2, "state": "in", "clock": "3RD 4:12",
          "rows": {"Drake Maye": {"passing_yards": 120}}}
    ledger.record_live("NE", "NYJ", "20260909", pt, path)
    dup = ledger.record_live("NE", "NYJ", "20260909",
                             {**pt, "clock": "3RD 4:05"}, path)
    game = ledger.load_game("NE", "NYJ", "20260909", path)
    assert len(game["live"]) == 1
    assert dup["recordedAt"] == game["live"][0]["recordedAt"]
    # Genuine corrections (changed rows) still append.
    ledger.record_live("NE", "NYJ", "20260909",
                       {"quarters": 2, "state": "in",
                        "rows": {"Drake Maye": {"passing_yards": 135}}}, path)
    assert len(ledger.load_game("NE", "NYJ", "20260909", path)["live"]) == 2


# --- pre snapshots saved without lines (NBA) are filled from banked captures ---

def _seed_captures(path, captures, kickoff="2026-12-15T00:00:00+00:00"):
    game = ledger._blank_game("TOR", "CHA", "20261215")
    game["kickoff"] = kickoff
    game["lines"] = [{"recordedAt": ts, "source": "dk", "lines": rows} for ts, rows in captures]
    path.write_text(json.dumps({"version": 1, "games": {ledger.make_key("TOR", "CHA", "20261215"): game}}))


def _nba_pre(recorded_at, sport="NBA", **row_overrides):
    row = {"player": "Scottie Barnes Jr.", "stat": "points", "projection": 24.1, "pred_sd": 7.0,
           "line": None, "book": None, "over": None, "under": None, "books": 0,
           "pick": None, "prob": None, "edge": None}
    row.update(row_overrides)
    return {"recordedAt": recorded_at, "sport": sport, "kickoff": "2026-12-15T00:00Z",
            "rows": [row, {"player": "RJ Barrett", "stat": "points", "projection": 18.0,
                           "pred_sd": 6.0, "line": None}]}


def _dk(line, over=-110, under=-116, player="Scottie Barnes"):
    return [{"player": player, "stat": "points", "line": line, "book": "DK NJ", "over": over, "under": under}]


def test_nba_pre_without_lines_fills_from_latest_capture_before_snapshot(path):
    _seed_captures(path, [("2026-12-14T22:00:40+00:00", _dk(26.5)),
                          ("2026-12-14T23:00:47+00:00", _dk(27.5)),
                          ("2026-12-14T23:10:00+00:00", _dk(28.5))])   # after the snapshot: never used
    env = ledger.record_pre("TOR", "CHA", "20261215", _nba_pre("2026-12-14T23:03:29+00:00"), path)
    row = env["rows"][0]
    assert (row["line"], row["over"], row["under"], row["book"]) == (27.5, -110, -116, "DK NJ")
    assert row["pick"] == "under" and row["prob"] < 0.5 and row["edge"] == pytest.approx(24.1 - 27.5)
    assert env["rows"][1]["line"] is None          # no DK line for him: stays empty, never guessed
    assert env["meta"]["linesFilledFrom"] == {"capturedAt": "2026-12-14T23:00:47+00:00", "rows": 1}
    stored = ledger.load_game("TOR", "CHA", "20261215", path)["pre"]
    assert stored["rows"][0]["line"] == 27.5


def test_pre_fill_never_uses_a_capture_at_or_after_kickoff(path):
    _seed_captures(path, [("2026-12-15T00:00:00+00:00", _dk(27.5))])
    env = ledger.record_pre("TOR", "CHA", "20261215", _nba_pre("2026-12-15T00:05:00+00:00"), path)
    assert env["rows"][0]["line"] is None and "linesFilledFrom" not in env["meta"]


def test_pre_fill_keeps_lines_the_panel_already_set(path):
    _seed_captures(path, [("2026-12-14T23:00:47+00:00", _dk(27.5))])
    env = ledger.record_pre("TOR", "CHA", "20261215",
                            _nba_pre("2026-12-14T23:03:29+00:00", line=25.5, over=-120, under=100, pick="under"), path)
    assert env["rows"][0]["line"] == 25.5 and env["rows"][0]["over"] == -120


def test_pre_fill_is_nba_only(path):
    # The NFL tracker locks the lines in `pre`; its inputs must not change.
    _seed_captures(path, [("2026-12-14T23:00:47+00:00", _dk(27.5))])
    env = ledger.record_pre("TOR", "CHA", "20261215", _nba_pre("2026-12-14T23:03:29+00:00", sport="NFL"), path)
    assert env["rows"][0]["line"] is None


def test_pre_fill_skips_odds_only_capture_rows(path):
    _seed_captures(path, [("2026-12-14T23:00:47+00:00", _dk(27.5, under=None))])
    env = ledger.record_pre("TOR", "CHA", "20261215", _nba_pre("2026-12-14T23:03:29+00:00"), path)
    assert env["rows"][0]["line"] is None
