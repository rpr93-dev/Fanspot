"""line_refresh.py: ESPN scoreboard window (US/Eastern dates) and capture banking.

Regression for the evening-NBA capture gap: the hourly refresh read ESPN
scoreboards by UTC date starting at ``now``, so from 00:00 UTC the current US
evening's board (ESPN dates are US/Eastern) dropped out and every 7-10:30 pm ET
tip lost its hourly captures. Frozen clocks, fake ESPN boards, no network.

Also pins the banking contract: non-NFL captures are fresh pulls stamped with
the DK fetch time; NFL requests and ledger records are byte-identical to what
the refresh always sent (registered NFL research experiment).
"""
from __future__ import annotations

import datetime as dt
import json
import re

import pytest

import line_refresh as LR

UTC = dt.timezone.utc


def Z(s: str) -> dt.datetime:
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


def ev(eid, tip, away="BOS", home="NYK", state="STATUS_SCHEDULED"):
    return {"id": str(eid), "date": tip.replace("+00:00", "Z") if "+" in tip else tip,
            "status": {"type": {"name": state}},
            "competitions": [{"competitors": [
                {"homeAway": "away", "team": {"abbreviation": away}},
                {"homeAway": "home", "team": {"abbreviation": home}}]}]}


# ESPN groups games by the US game day. Board 2026-12-14 (EST, UTC-5).
DEC14 = [
    ev(1, "2026-12-14T17:00Z", "MIA", "ORL"),   # 12:00 ET day game
    ev(2, "2026-12-15T00:00Z", "BOS", "NYK"),   # 19:00 ET
    ev(3, "2026-12-15T00:30Z", "PHI", "BKN"),   # 19:30 ET
    ev(4, "2026-12-15T01:00Z", "CHI", "MIL"),   # 20:00 ET
    ev(5, "2026-12-15T02:00Z", "DAL", "DEN"),   # 21:00 ET
    ev(6, "2026-12-15T03:00Z", "PHX", "UTA"),   # 22:00 ET
    ev(7, "2026-12-15T03:30Z", "SAC", "LAL"),   # 22:30 ET = 19:30 PT
    ev(8, "2026-12-15T06:30Z", "GSW", "POR"),   # 22:30 PT (01:30 ET next day)
]
DEC15 = [
    ev(20, "2026-12-15T17:00Z", "ATL", "CHA"),  # tomorrow, day
    ev(21, "2026-12-16T00:30Z", "TOR", "CLE"),  # tomorrow, evening
]


def boards(extra=None):
    b = {"20261214": DEC14, "20261215": DEC15}
    b.update(extra or {})
    return b


def install_espn(monkeypatch, board_map):
    calls = []

    def fake_get_json(url, timeout=None):
        day = re.search(r"dates=(\d{8})", url).group(1)
        calls.append(day)
        sport = "NBA" if "basketball" in url else "other"
        return {"events": board_map.get(day, []) if sport == "NBA" else []}

    monkeypatch.setattr(LR, "get_json", fake_get_json)
    return calls


def collect(now, hours=168):
    pre, fin, seen = [], [], set()
    LR.scoreboard_games("NBA", now, now + dt.timedelta(hours=hours), pre, fin, seen)
    return {g["eventId"] for g in pre}, {g["eventId"] for g in fin}


def old_collect(monkeypatch, board_map, now, hours=168):
    """The pre-fix window (UTC dates from now), for before/after comparisons."""
    pre, fin, seen = [], [], set()
    for d in range(hours // 24 + 2):
        day = (now + dt.timedelta(days=d)).strftime("%Y%m%d")
        LR._classify(board_map.get(day, []), now, now + dt.timedelta(hours=hours), pre, fin, seen, "NBA")
    return {g["eventId"] for g in pre}


EVENING = {"2", "3", "4", "5", "6", "7"}


@pytest.mark.parametrize("now,expect_pre", [
    # every not-yet-tipped (or < 3 h in progress, as before) evening game stays in
    ("2026-12-14T23:30Z", EVENING | {"8"}),
    ("2026-12-15T00:10Z", EVENING | {"8"}),
    ("2026-12-15T03:30Z", {"3", "4", "5", "6", "7", "8"}),  # 03:30 tip at exactly now: in; 00:00 > 3 h ago
    ("2026-12-15T05:00Z", {"5", "6", "7", "8"}),      # > 3 h after tip drops out, as before
    ("2026-12-15T06:20Z", {"7", "8"}),                # West-coast 22:30 PT still before tip
])
def test_evening_games_stay_in_the_hourly_window_after_utc_midnight(monkeypatch, now, expect_pre):
    install_espn(monkeypatch, boards())
    pre, _ = collect(Z(now))
    assert expect_pre <= pre
    assert {"20", "21"} <= pre  # next day's games unchanged
    assert "1" not in pre       # the 12:00 ET game is long over


def test_old_window_lost_the_evening_and_new_one_keeps_it(monkeypatch):
    install_espn(monkeypatch, boards())
    now = Z("2026-12-15T00:10Z")
    assert not (EVENING & old_collect(monkeypatch, boards(), now))  # the bug: whole evening gone
    assert EVENING <= collect(now)[0]


def test_west_coast_late_tip_listed_on_either_board(monkeypatch):
    # ESPN may list a 22:30 PT tip under the next ET date; it is covered either way.
    moved = boards({"20261214": [e for e in DEC14 if e["id"] != "8"],
                    "20261215": DEC15 + [e for e in DEC14 if e["id"] == "8"]})
    install_espn(monkeypatch, moved)
    for now in ("2026-12-14T23:30Z", "2026-12-15T03:30Z", "2026-12-15T06:20Z"):
        assert "8" in collect(Z(now))[0], now


def test_events_deduplicated_across_boards(monkeypatch):
    dup = boards({"20261215": DEC15 + [DEC14[3]]})
    install_espn(monkeypatch, dup)
    pre, fin, seen = [], [], set()
    now = Z("2026-12-15T00:10Z")
    LR.scoreboard_games("NBA", now, now + dt.timedelta(hours=168), pre, fin, seen)
    ids = [g["eventId"] for g in pre]
    assert len(ids) == len(set(ids)) and "4" in ids


def test_previous_evening_finals_are_finalized(monkeypatch):
    finals = [dict(e, status={"type": {"name": "STATUS_FINAL"}}) if e["id"] in ("2", "3") else e for e in DEC14]
    install_espn(monkeypatch, boards({"20261214": finals}))
    _, fin = collect(Z("2026-12-15T05:00Z"))
    assert {"2", "3"} <= fin


@pytest.mark.parametrize("now", ["2026-12-14T13:00Z", "2026-12-14T15:00Z", "2026-12-14T18:30Z",
                                 "2026-12-14T22:00Z"])
def test_daytime_runs_see_exactly_what_they_did_before(monkeypatch, now):
    install_espn(monkeypatch, boards())
    assert collect(Z(now))[0] == old_collect(monkeypatch, boards(), Z(now))


@pytest.mark.parametrize("now,first", [
    ("2026-12-14T23:30Z", "20261214"),
    ("2026-12-15T00:10Z", "20261214"),
    ("2026-12-15T05:00Z", "20261214"),   # 00:00 ET, minus 6 h
    ("2026-12-15T10:59Z", "20261214"),
    ("2026-12-15T11:01Z", "20261215"),   # 06:01 ET: yesterday's board no longer read
    # DST start (2026-03-08 02:00 EST -> 03:00 EDT): evening of Mar 8 is UTC-4
    ("2026-03-09T00:30Z", "20260308"),
    ("2026-03-09T03:30Z", "20260308"),
    ("2026-03-08T07:30Z", "20260307"),   # 03:30 EDT, 6 h back = 21:30 EST Mar 7
    # DST end (2026-11-01 02:00 EDT -> 01:00 EST)
    ("2026-11-01T05:30Z", "20261031"),   # 01:30 EDT
    ("2026-11-01T06:30Z", "20261031"),   # 01:30 EST (second pass of the hour)
    ("2026-11-02T04:30Z", "20261101"),   # Nov 1 23:30 EST
    ("2026-11-02T11:30Z", "20261102"),
])
def test_scoreboard_dates_start_at_eastern_date_of_now_minus_lookback(now, first):
    t = Z(now)
    dates = LR.scoreboard_dates(t, t + dt.timedelta(hours=168))
    assert dates[0] == first
    assert dates == sorted(set(dates))
    # contiguous and reaching the horizon's ET date
    days = [dt.datetime.strptime(d, "%Y%m%d").date() for d in dates]
    assert all((b - a).days == 1 for a, b in zip(days, days[1:]))
    assert days[-1] == (t + dt.timedelta(hours=168)).astimezone(LR.ET).date()


def test_dst_evening_games_kept(monkeypatch):
    # 2026-03-08 (DST starts that morning): 19:30 EDT = 23:30Z, 22:30 EDT = 02:30Z Mar 9.
    b = {"20260308": [ev(31, "2026-03-08T23:30Z"), ev(32, "2026-03-09T02:30Z", "SAC", "LAL")],
         "20260309": [ev(33, "2026-03-09T23:30Z", "TOR", "CLE")]}
    install_espn(monkeypatch, b)
    assert {"31", "32", "33"} <= collect(Z("2026-03-09T00:10Z"))[0]
    # 2026-11-01 (DST ended that morning): 19:30 EST = 00:30Z Nov 2.
    b = {"20261101": [ev(41, "2026-11-02T00:30Z"), ev(42, "2026-11-02T03:30Z", "SAC", "LAL")]}
    install_espn(monkeypatch, b)
    assert {"41", "42"} <= collect(Z("2026-11-02T01:00Z"))[0]


# ── late pass shares the helper ─────────────────────────────────────────────

class Poster:
    def __init__(self, dk_response):
        self.calls = []
        self.dk_response = dk_response

    def __call__(self, base, path, body, timeout=None):
        self.calls.append((path, json.loads(json.dumps(body))))
        if path == "/api/dk-props":
            return self.dk_response(body)
        if path == "/api/prop-ledger":
            return {"ok": True, "recordedAt": "x"}
        return {"ok": True, "results": []}


DK_ROWS = {"DK NJ": {"props": [{"player": "A B", "stat": "points", "line": 20.5, "over": -110, "under": -110,
                                "sportsbook": "DK NJ", "market": "Points O/U"}]}}


def dk_ok(fetched):
    return lambda body: {"success": True, "results": DK_ROWS, "scrapedAt": fetched, "cached": False}


def test_late_pass_reads_the_evening_board_and_banks_a_fresh_stamped_capture(monkeypatch):
    install_espn(monkeypatch, boards())
    now = Z("2026-12-15T00:10Z")
    poster = Poster(dk_ok("2026-12-15T00:10:07.123456+00:00"))
    monkeypatch.setattr(LR, "post", poster)
    monkeypatch.setattr(LR.time, "sleep", lambda s: None)
    monkeypatch.setattr(LR, "_utcnow", lambda: now + dt.timedelta(seconds=20))
    LR.late_pass("http://x", now)
    dk = [b for p, b in poster.calls if p == "/api/dk-props"]
    led = [b for p, b in poster.calls if p == "/api/prop-ledger"]
    assert [b["team"] for b in dk] == ["PHI", "CHI"]  # 00:30Z and 01:00Z tips (within 55 min)
    assert all(b["fresh"] is True and b["sport"] == "nba" for b in dk)
    assert all(b["record"]["recordedAt"] == "2026-12-15T00:10:07+00:00" for b in led)
    assert all(b["record"]["source"] == "late-capture" for b in led)


# ── banking contract ────────────────────────────────────────────────────────

NBA_G = {"sport": "NBA", "away": "BOS", "home": "NYK", "date": "20261215", "kickoff": "2026-12-15T00:30Z"}
NFL_G = {"sport": "NFL", "away": "BUF", "home": "MIA", "date": "20261214", "kickoff": "2026-12-14T18:00Z",
         "week": 15}


def test_nba_capture_is_stamped_with_fetch_time_to_the_second():
    now = Z("2026-12-15T00:10:30Z")
    rec = LR.capture_record(NBA_G, [{"x": 1}], "hourly-refresh",
                            {"scrapedAt": "2026-12-15T00:10:07.999+00:00", "cached": False}, now=now)
    assert rec["recordedAt"] == "2026-12-15T00:10:07+00:00"
    # same shape as ledger.utcnow_iso (seconds), so compaction/oddsAt matching still works
    from propmodel.ledger import parse_iso
    assert parse_iso(rec["recordedAt"]).microsecond == 0


@pytest.mark.parametrize("sc", [
    {"scrapedAt": "2026-12-15T00:10:07+00:00", "cached": True},     # cache hit
    {"scrapedAt": "2026-12-14T23:50:00+00:00", "cached": False},    # 20 min old
    {"scrapedAt": "2026-12-15T00:20:00+00:00", "cached": False},    # from the future
])
def test_nba_cached_or_stale_response_is_never_banked(sc):
    with pytest.raises(LR.StaleCapture):
        LR.capture_record(NBA_G, [{"x": 1}], "hourly-refresh", sc, now=Z("2026-12-15T00:10:30Z"))


def test_nba_request_asks_for_a_fresh_pull_nfl_request_unchanged():
    assert LR.dk_request(NBA_G)["fresh"] is True
    # NFL: the exact body (keys, order, values) the refresh always sent
    assert json.dumps(LR.dk_request(NFL_G)) == json.dumps(
        {"team": "BUF", "opponent": "MIA", "gameDate": "20261214", "sport": "nfl",
         "gameTime": "2026-12-14T18:00Z"})


@pytest.mark.parametrize("sc", [
    {"scrapedAt": "2026-12-14T17:00:00+00:00", "cached": False},
    {"scrapedAt": "2026-12-14T10:00:00+00:00", "cached": True},
    {"scrapedAt": None},
    {},
])
def test_nfl_capture_record_is_exactly_the_old_record(sc):
    rows = [{"player": "Josh Allen", "stat": "rushing_yards", "line": 30.5}]
    rec = LR.capture_record(NFL_G, rows, "hourly-refresh", sc, now=Z("2026-12-14T17:00:30Z"))
    assert json.dumps(rec) == json.dumps({"lines": rows, "source": "hourly-refresh", "kickoff": NFL_G["kickoff"]})


def test_hourly_run_nfl_posts_byte_identical_and_nba_posts_fresh(monkeypatch):
    """End to end through main(): what reaches /api/dk-props and /api/prop-ledger."""
    now = Z("2026-12-14T16:00:00Z")
    nfl_board = {"week": 15, "events": [ev(401, "2026-12-14T18:00Z", "BUF", "MIA")]}

    def fake_get(base, path, timeout=None):
        return nfl_board if "week=" not in path else {"week": None, "events": []}

    monkeypatch.setattr(LR, "get", fake_get)
    install_espn(monkeypatch, {"20261214": [ev(2, "2026-12-15T00:00Z")]})
    poster = Poster(dk_ok("2026-12-14T16:00:05+00:00"))
    monkeypatch.setattr(LR, "post", poster)
    monkeypatch.setattr(LR.time, "sleep", lambda s: None)
    monkeypatch.setattr(LR, "_utcnow", lambda: now + dt.timedelta(seconds=20))
    assert LR.main(["--base", "http://x"], now=now) == 0
    dk = [b for p, b in poster.calls if p == "/api/dk-props"]
    led = [b for p, b in poster.calls if p == "/api/prop-ledger"]
    nfl_rows = LR._flatten_scrape(DK_ROWS)
    # NFL: identical to the pre-change request/record (no fresh flag, server-stamped)
    assert json.dumps(dk[0]) == json.dumps({"team": "BUF", "opponent": "MIA", "gameDate": "20261214",
                                            "sport": "nfl", "gameTime": "2026-12-14T18:00Z"})
    assert json.dumps(led[0]) == json.dumps({"action": "lines", "team": "BUF", "opponent": "MIA",
                                             "eventDate": "20261214",
                                             "record": {"lines": nfl_rows, "source": "hourly-refresh",
                                                        "kickoff": "2026-12-14T18:00Z"}})
    # NBA: fresh pull, fetch-time stamp
    assert dk[1]["sport"] == "nba" and dk[1]["fresh"] is True
    assert led[1]["record"]["recordedAt"] == "2026-12-14T16:00:05+00:00"
