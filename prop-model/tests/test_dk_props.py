"""Offline tests for propmodel.dk_props — parsing/stat-key/matching only."""
from __future__ import annotations

import pytest

from line_refresh import _flatten_scrape
from propmodel import dk_props as D
from propmodel.dk_props import _board_rows, _find_event, _stat_key, DkRow


NFL_MKT = {"id": 1, "marketType": {"name": "Passing Yards O/U"}}
NBA_MKT = {"id": 7, "marketType": {"name": "Three Pointers Made O/U"}}
MILESTONE = {"id": 8, "marketType": {"name": "Points Milestones"}}
HALF = {"id": 9, "marketType": {"name": "1st Half Rebounds"}}


def _sel(market_id, label, points, name, role, odds):
    return {"marketId": market_id, "label": label, "points": points,
            "participants": [{"name": name, "venueRole": role}],
            "displayOdds": {"american": odds}}


@pytest.mark.parametrize("market,sport,stat", [
    ("Passing Yards O/U", "NFL", "passing_yards"),
    ("Rushing Touchdowns O/U", "NFL", "tds"),
    ("Passing Touchdown O/U", "NFL", "passing_tds"),
    ("Interceptions O/U", "NFL", "interceptions"),
    ("Points O/U", "NBA", "points"),
    ("Three Pointers Made O/U", "NBA", "threes"),
    ("Rebounds O/U", "NBA", "rebounds"),
    ("Assists O/U", "NBA", "assists"),
    # Non-model / excluded markets -> None
    ("Points + Rebounds + Assists O/U", "NBA", None),
    ("Passing Yards 1st Half O/U", "NFL", None),
    ("Player to record a Triple-Double", "NBA", None),
    ("Game Lines Spread", "NFL", None),
])
def test_stat_key(market, sport, stat):
    assert _stat_key(market, sport) == stat


def test_board_rows_over_under_pairing():
    board = {
        "markets": [NBA_MKT],
        "selections": [
            _sel(7, "Over", 4.5, "Jayson Tatum", "AwayPlayer", "+104"),
            _sel(7, "Under", 4.5, "Jayson Tatum", "AwayPlayer", "-128"),
        ],
    }
    roles = {"BOS": "Away", "UTA": "Home"}
    rows = _board_rows(board, "NBA", roles)
    assert rows == [DkRow("Jayson Tatum", "threes", "Three Pointers Made O/U", 4.5, 104, -128, "BOS")]


def test_board_rows_drops_unpriced_and_odd_labels():
    board = {
        "markets": [NBA_MKT, MILESTONE, HALF],
        "selections": [
            # only one side priced -> dropped
            _sel(7, "Over", 2.5, "X", "HomePlayer", "-110"),
            # milestone ladder label is not Over/Under -> dropped
            _sel(8, "6+", None, "X", "HomePlayer", "-200"),
            _sel(8, "8+", None, "X", "HomePlayer", "+130"),
            # period-scoped market -> stat None -> dropped
            _sel(9, "Over", 7.5, "X", "HomePlayer", "-110"),
            _sel(9, "Under", 7.5, "X", "HomePlayer", "-110"),
        ],
    }
    assert _board_rows(board, "NBA", {"BOS": "Home"}) == []


def test_find_event_utc_day_roll_and_alias():
    # DK startEventDate is UTC: a 20261109 01:10Z tip is the 20261108 ET evening game.
    event = {
        "id": 123, "status": "NOT_STARTED",
        "startEventDate": "2026-11-09T01:10:00.0000000Z",
        "participants": [
            {"metadata": {"shortName": "NY"}, "venueRole": "Home"},   # NY -> NYK alias
            {"metadata": {"shortName": "DEN"}, "venueRole": "Away"},
        ],
    }
    feed = {"events": [event]}
    got = _find_event(feed, "NYK", "DEN", "20261108", "NBA")
    assert got["id"] == 123


def test_find_event_team_code_aliases():
    # DK spells Washington WAS and Phoenix PHO; ESPN/fantasy call them WSH/PHX.
    event = {
        "id": 9, "status": "NOT_STARTED",
        "startEventDate": "2026-11-10T00:10:00.0000000Z",
        "participants": [
            {"metadata": {"shortName": "WAS"}, "venueRole": "Home"},
            {"metadata": {"shortName": "PHO"}, "venueRole": "Away"},
        ],
    }
    assert _find_event({"events": [event]}, "WSH", "PHX", "20261110", "NBA")["id"] == 9


def test_flatten_scrape_accepts_flat_and_enveloped_books():
    book = {"DK NJ": {"props": [
        {"player": "X", "stat": "points", "line": 10.5, "over": -110, "under": -110},
    ]}}
    assert len(_flatten_scrape(book)) == 1          # /api/dk-props shape
    assert len(_flatten_scrape({"results": book})) == 1  # legacy /api/scraper shape


def test_find_event_raises_without_pair():
    feed = {"events": []}
    with pytest.raises(RuntimeError):
        _find_event(feed, "NYK", "DEN", "20261108", "NBA")


def _event(home, away, start, eid=1, status="NOT_STARTED"):
    return {"id": eid, "status": status, "startEventDate": start, "participants": [
        {"metadata": {"shortName": home}, "venueRole": "Home"}, {"metadata": {"shortName": away}, "venueRole": "Away"}]}


@pytest.mark.parametrize("sport", ["NBA", "NHL"])
def test_utah_is_found_by_its_espn_code(sport):
    feed = {"events": [_event("UTA", "DEN", "2026-12-23T02:10:00.0000000Z")]}
    assert _find_event(feed, "UTAH", "DEN", "20261222", sport)["id"] == 1


def test_nhl_goalie_saves_board_is_read(monkeypatch):
    # board and market names as DraftKings serves them (December 2026)
    feed = {"events": [_event("WAS", "PHI", "2026-12-23T00:10:00.0000000Z", eid=77)],
            "categories": [{"id": 496, "name": "Game Lines"}, {"id": 1064, "name": "Goalie Props"}]}
    board = {"markets": [{"id": 5, "marketType": {"name": "Player Saves OU In House Pre Match"}},
                         {"id": 6, "marketType": {"name": "Saves - 3rd Period"}}],
             "selections": [_sel(m, side, 24.5, "Logan Thompson", "HomePlayer", odds) for m in (5, 6)
                            for side, odds in (("Over", "-105"), ("Under", "−130"))]}
    pages = {"/leagues/42133": feed, "/events/77/categories/1064": board}
    monkeypatch.setattr(D, "_dk_get", lambda path, timeout=30.0: pages[path])
    out = D.fetch_dk_lines("NHL", "PHI", "WSH", "20261222")
    assert [(p["player"], p["stat"], p["line"], p["over"], p["under"], p["team"])
            for p in out["results"]["DK NJ"]["props"]] == [("Logan Thompson", "saves", 24.5, -105, -130, "WAS")]


# ── "not posted yet" is an answer; everything else is an outage ────────────
LISTED = {"events": [_event("NYK", "DEN", "2026-12-23T00:10:00.0000000Z", eid=5)],
          "categories": [{"id": 1, "name": "Player Points"}, {"id": 2, "name": "Player Assists"}]}
EMPTY_BOARD = {"markets": [], "selections": []}


def _run_cli(monkeypatch, capsys, pages, team="NYK"):
    def get(path, timeout=30.0):
        if isinstance(pages.get(path), dict):
            return pages[path]
        raise RuntimeError(f"DK HTTP 403 for {path}")
    monkeypatch.setattr(D, "_dk_get", get)
    code = D.main(["--sport", "NBA", "--team", team, "--opponent", "DEN", "--game-date", "20261223", "--no-cache"])
    return code, capsys.readouterr().err


@pytest.mark.parametrize("pages,team,code", [
    ({"/leagues/42648": LISTED}, "BOS", D.EXIT_NOT_LISTED),
    ({"/leagues/42648": LISTED, "/events/5/categories/1": EMPTY_BOARD, "/events/5/categories/2": EMPTY_BOARD},
     "NYK", D.EXIT_NO_PROPS),
    ({"/leagues/42648": {**LISTED, "categories": []}}, "NYK", D.EXIT_NO_PROPS),
    # outages: blocked, an empty league feed, and a board we could not read
    ({}, "NYK", D.EXIT_FAILED),
    ({"/leagues/42648": {"events": []}}, "NYK", D.EXIT_FAILED),
    ({"/leagues/42648": LISTED, "/events/5/categories/1": EMPTY_BOARD}, "NYK", D.EXIT_FAILED),
])
def test_cli_exit_code_separates_not_posted_from_an_outage(monkeypatch, capsys, pages, team, code):
    got, err = _run_cli(monkeypatch, capsys, pages, team)
    assert got == code and len({D.EXIT_FAILED, D.EXIT_NOT_LISTED, D.EXIT_NO_PROPS, 0}) == 4
    assert '"message"' in err


# ── rematches: never another game's lines ──────────────────────────────────
@pytest.mark.parametrize("sport", ["NBA", "NHL", "MLB"])
def test_a_rematch_is_not_priced_from_the_earlier_game(sport):
    tonight = _event("BOS", "TOR", "2026-12-23T00:10:00.0000000Z", eid=1)
    later = _event("BOS", "TOR", "2026-12-26T00:10:00.0000000Z", eid=2)
    ask = lambda events, **kw: _find_event({"events": events}, "BOS", "TOR", "20261226", sport, **kw)["id"]  # noqa: E731
    for kw in ({}, {"game_time": "2026-12-26T00:10Z"}):
        with pytest.raises(D.NotPosted) as e:
            ask([tonight], **kw)
        assert e.value.exit_code == D.EXIT_NOT_LISTED
        assert ask([tonight, later], **kw) == 2


def test_back_to_back_and_doubleheader_need_the_start_time():
    # Same teams on consecutive days: within "a day" of each other, 17 h apart.
    fri, sat = _event("NYY", "BOS", "2027-06-04T23:05:00Z", eid=1), _event("NYY", "BOS", "2027-06-05T17:05:00Z", eid=2)
    ask = lambda events, day, at: _find_event({"events": events}, "NYY", "BOS", day, "MLB", game_time=at)["id"]  # noqa: E731
    assert ask([fri, sat], "20270605", "2027-06-05T17:05Z") == 2
    with pytest.raises(D.NotPosted):
        ask([fri], "20270605", "2027-06-05T17:05Z")
    # doubleheader: the nearer start, and a start DraftKings lists slightly off is fine
    one, two = _event("NYY", "BOS", "2027-06-05T17:10:21Z", eid=3), _event("NYY", "BOS", "2027-06-05T23:05:00Z", eid=4)
    assert ask([two, one], "20270605", "2027-06-05T17:05Z") == 3
    assert ask([one, two], "20270605", "2027-06-05T23:05Z") == 4


@pytest.mark.parametrize("day", ["20261231", "20270101"])  # US evening date, and ESPN's UTC date
def test_new_year_eve_evening_game_matches_either_date(day):
    feed = {"events": [_event("BOS", "TOR", "2027-01-01T00:40:00.0000000Z")]}
    assert _find_event(feed, "BOS", "TOR", day, "NBA")["id"] == 1


def test_nfl_matching_is_unchanged():
    # A registered experiment reads NFL captures; NFL pairs never meet twice within the window.
    feed = {"events": [_event("BUF", "MIA", "2026-12-28T01:15:00.0000000Z")]}
    assert _find_event(feed, "BUF", "MIA", "20261220", "NFL")["id"] == 1


def test_cli_passes_the_start_time_with_and_without_the_cache(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(D, "fetch_dk_lines", lambda *a, **kw: seen.append((a, kw)) or {"results": {}})
    argv = ["--sport", "NBA", "--team", "BOS", "--opponent", "TOR", "--game-date", "20261226",
            "--game-time", "2026-12-26T00:10Z", "--cache-root", str(tmp_path)]
    assert D.main(argv + ["--refresh"]) == D.main(argv + ["--no-cache"]) == 0
    assert [kw["game_time"] for _, kw in seen] == ["2026-12-26T00:10Z"] * 2
