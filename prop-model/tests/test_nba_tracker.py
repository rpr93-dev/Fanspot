"""NBA simulated tracker: lock from banked DK captures, settle from the box score."""
import json
from datetime import date, datetime, timedelta, timezone

import pandas as pd

from propmodel.nba import tracker_nba as N

KICK = datetime(2027, 1, 15, 0, 30, tzinfo=timezone.utc)  # Jan 14 7:30pm ET
KEY = "20270114|BOS|NYK"


def _frame(target_played=True):
    rows = []
    start = date(2026, 12, 1)
    for i in range(12):
        d = pd.Timestamp(start + timedelta(days=2 * i))
        for team, opp in (("BOS", "NYK"), ("NYK", "BOS")):
            for j in range(5):
                rows.append({"game_id": f"g{i}", "season": 2027, "season_type": 2, "game_date": d,
                             "team": team, "opponent": opp, "home": team == "BOS",
                             "player_id": f"{team}{j}", "player_name": f"{team} Player{j}", "position": "G",
                             "starter": j < 5, "dnp": False, "dnp_reason": None, "minutes": 30.0,
                             "pts": 20.0 + j, "reb": 5.0, "oreb": 1.0, "dreb": 4.0, "ast": 4.0, "fg3m": 2.0,
                             "fg3a": 6.0, "fga": 16.0, "fta": 4.0, "tov": 2.0, "stl": 1.0, "blk": 0.0})
    gd = pd.Timestamp(date(2027, 1, 14))
    for team, opp in (("BOS", "NYK"), ("NYK", "BOS")):
        for j in range(5):
            dnp = (team == "NYK" and j == 0) and not target_played
            rows.append({"game_id": "gT", "season": 2027, "season_type": 2, "game_date": gd, "team": team,
                         "opponent": opp, "home": team == "BOS", "player_id": f"{team}{j}",
                         "player_name": f"{team} Player{j}", "position": "G", "starter": True, "dnp": dnp,
                         "dnp_reason": "INJURY" if dnp else None, "minutes": 0.0 if dnp else 32.0,
                         "pts": 0.0 if dnp else 30.0, "reb": 5.0, "oreb": 1.0, "dreb": 4.0, "ast": 4.0,
                         "fg3m": 2.0, "fg3a": 6.0, "fga": 16.0, "fta": 4.0, "tov": 2.0, "stl": 1.0, "blk": 0.0})
    return pd.DataFrame(rows)


def _game():
    snap = {"recordedAt": (KICK - timedelta(hours=1)).isoformat(), "source": "hourly-refresh", "lines": [
        {"player": "BOS Player0", "stat": "points", "line": 19.5, "book": "DraftKings", "over": -115, "under": -105},
        {"player": "NYK Player0", "stat": "points", "line": 21.5, "book": "DraftKings", "over": -110, "under": -110},
        {"player": "NYK Player1", "stat": "goals", "line": 0.5, "book": "DraftKings", "over": -110, "under": -110},
        {"player": "Nobody Known", "stat": "points", "line": 9.5, "book": "DraftKings", "over": -110, "under": -110},
    ]}
    after = {"recordedAt": (KICK + timedelta(minutes=5)).isoformat(), "lines": [
        {"player": "BOS Player0", "stat": "points", "line": 40.5, "book": "DraftKings", "over": -110, "under": -110}]}
    return {"kickoff": KICK.isoformat(), "lines": [snap, after], "live": []}


def test_backfill_locks_both_versions_from_last_pre_tip_capture_only():
    data = N.read_tracker(N.tracker_path(__import__("pathlib").Path("/nonexistent.json.gz")))
    s = N.lock_game(data, KEY, _game(), _frame(), origin="backfill", now=KICK + timedelta(days=1))
    assert s["created"] == 4  # 2 known players x (nba-v1, nba-v2); unknown name + non-NBA stat skipped
    ex = [N.expand_pick(data, k) for k in data["picks"]]
    assert {p["modelVersion"] for p in ex} == {"nba-v1", "nba-v2"}
    assert all(p["line"] in (19.5, 21.5) for p in ex)  # the in-game 40.5 capture is never used
    assert all(p["predictionAt"] < p["kickoff"] for p in ex)
    # history is cut the day before: the target game (30 pts) is not in the projection
    assert all(p["projection"] < 26 for p in ex)
    again = N.lock_game(data, KEY, _game(), _frame(), origin="backfill", now=KICK + timedelta(days=2))
    assert again["created"] == 0 and again["existing"] == 4


def test_live_lock_refused_after_tip():
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    s = N.lock_game(data, KEY, _game(), _frame(), origin="live", now=KICK + timedelta(minutes=1))
    assert s["skipped"] == "after_tipoff" and not data["picks"]


def test_settle_actual_and_dnp_void_and_idempotent():
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    frame = _frame(target_played=False)
    N.lock_game(data, KEY, _game(), frame, origin="backfill", now=KICK + timedelta(days=1))
    r1 = N.settle_game(data, KEY, frame, now=KICK + timedelta(hours=6))
    r2 = N.settle_game(data, KEY, frame, now=KICK + timedelta(hours=7))
    assert r1["changed"] == 4 and r2["changed"] == 0
    by_player = {(p["player"], p["v"]): p for p in data["picks"].values()}
    assert by_player[("NYK Player0", "nba-v1")]["status"] == "void"
    bos = by_player[("BOS Player0", "nba-v1")]
    assert bos["actual"] == 30.0 and bos["status"] == ("won" if bos["side"] == "over" else "lost")


def test_store_is_gzip_and_roundtrips(tmp_path):
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(data, KEY, _game(), _frame(), origin="backfill", now=KICK + timedelta(days=1))
    p = tmp_path / "tracker-nba.json.gz"
    N.write_tracker(data, p)
    assert p.read_bytes()[:2] == b"\x1f\x8b"
    assert N.read_tracker(p)["picks"] == data["picks"]


def test_line_probs_push_aware_on_integer_lines():
    over, push = N.line_probs(10.0, 3.5, 10.0)
    over_h, push_h = N.line_probs(10.0, 3.5, 10.5)
    assert push > 0 and push_h == 0 and abs(over - over_h / (1 - push)) < 1e-9


def test_integer_line_probability_is_conditional_on_no_push():
    over, push = N.line_probs(20.0, 4.5, 20.0)
    assert 0 < push < 1
    under = 1 - over  # conditional complement
    # conditional probabilities: the no-push mass splits exactly into over/under
    assert abs(over + under - 1) < 1e-12 and 0.45 < over < 0.56


def test_absent_player_awaits_and_nan_minutes_with_stats_settles():
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    frame = _frame()
    N.lock_game(data, KEY, _game(), frame, origin="backfill", now=KICK + timedelta(days=1))
    f2 = frame.copy()
    tgt = (f2.game_id == "gT") & (f2.player_id == "BOS0")
    f2.loc[tgt, "minutes"] = float("nan")          # MIN missing but stats present => played
    f2 = f2[~((f2.game_id == "gT") & (f2.player_id == "NYK0"))]  # NYK0 absent from the box
    N.settle_game(data, KEY, f2, now=KICK + timedelta(hours=6))
    by = {(p["player"], p["v"]): p for p in data["picks"].values()}
    assert by[("BOS Player0", "nba-v1")]["status"] in ("won", "lost")
    assert by[("NYK Player0", "nba-v1")]["status"] == "awaiting_verification"


def test_canceled_game_voids():
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(data, KEY, _game(), _frame(), origin="backfill", now=KICK + timedelta(days=1))
    N.settle_game(data, KEY, None, now=KICK + timedelta(hours=6), game_status="canceled")
    assert {p["status"] for p in data["picks"].values()} == {"void"}


# ── shadow policies ────────────────────────────────────────────────────────

def _ast_game(at=None):
    at = at or KICK - timedelta(hours=1)
    return {"kickoff": KICK.isoformat(), "live": [], "lines": [{"recordedAt": at.isoformat(), "lines": [
        {"player": "BOS Player0", "stat": "assists", "line": 3.5, "book": "DraftKings", "over": -110, "under": -110},
        {"player": "BOS Player0", "stat": "points", "line": 19.5, "book": "DraftKings", "over": -115, "under": -105},
        {"player": "NYK Player1", "stat": "threes", "line": 1.5, "book": "DraftKings", "over": 120, "under": -150},
    ]}]}


def test_assists_shadow_pick_is_locked_alongside_and_follows_the_frozen_stack():
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(data, KEY, _ast_game(), _frame(), origin="backfill", now=KICK + timedelta(days=1))
    ast = [N.expand_pick(data, k) for k, p in data["picks"].items() if p["v"] == "nba-ast"]
    assert len(ast) == 1 and ast[0]["stat"] == "assists" and ast[0]["integrity"] == "verified"
    # frozen rule: stacked probability, higher-EV side, playable only at EV >= 4%
    sel = N.select_assists(0.80, 0.0, -110, -110)
    assert sel["side"] == "over" and 0.5 < sel["pWin"] < 0.80      # shrunk hard toward the price
    assert N.select_assists(0.5, 0.0, -110, -110)["playable"] is False
    assert N.select_assists(0.5, 0.0, None, -110) is None
    # the summary of the standard versions is not polluted by shadow picks
    assert {p["v"] for p in data["picks"].values()} == {"nba-v1", "nba-v2", "nba-ast"}


def test_late_starter_lock_needs_lineups_window_fresh_prices_and_a_model_bench_player():
    frame = _frame()
    # NYK Player1 has come off the bench all season; tonight he is a confirmed starter
    frame.loc[(frame.player_id == "NYK1") & (frame.game_id != "gT"), ["starter", "minutes"]] = [False, 14.0]
    now = KICK - timedelta(minutes=30)
    game = _ast_game(at=now - timedelta(minutes=5))
    starters = {"NYK1", "BOS0"}

    def run(**kw):
        d = {"games": {}, "picks": {}, "byGame": {}, "log": []}
        args = {"starters": starters, "now": now, **kw}
        return d, N.lock_late(d, KEY, kw.pop("game", game) if "game" in kw else game, frame,
                              args["starters"], now=args["now"])

    assert run(starters=None)[1]["skipped"] == "lineups_not_posted"
    assert run(now=KICK - timedelta(hours=2))[1]["skipped"] == "too_early"
    assert run(now=KICK + timedelta(minutes=1))[1]["skipped"] == "after_tipoff"
    d = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    assert N.lock_late(d, KEY, _ast_game(at=now - timedelta(hours=1)), frame, starters, now=now)["skipped"] == "no_fresh_prices"

    data, s = run()
    assert s["created"] == 1                       # BOS0 is a regular starter: not a promotion
    p = N.expand_pick(data, next(iter(data["picks"])))
    assert (p["modelVersion"], p["player"], p["stat"], p["side"], p["odds"]) == ("nba-starter", "NYK Player1", "threes", "over", 120)
    assert p["oddsAt"] < p["kickoff"] and p["predictionAt"] < p["kickoff"]
    assert N.lock_late(data, KEY, game, frame, starters, now=now)["existing"] == 1
    N.settle_game(data, KEY, frame, now=KICK + timedelta(hours=6))
    assert next(iter(data["picks"].values()))["status"] == "won"   # 2 threes > 1.5


def test_a_settled_pick_is_not_unsettled_by_an_incomplete_box_score():
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    frame = _frame()
    N.lock_game(data, KEY, _game(), frame, origin="backfill", now=KICK + timedelta(days=1))
    N.settle_game(data, KEY, frame, now=KICK + timedelta(hours=6))
    before = json.loads(json.dumps(data["picks"]))
    assert {p["status"] for p in before.values()} <= {"won", "lost", "push"}
    gone = frame[~((frame.game_id == "gT") & (frame.player_id == "NYK0"))]
    N.settle_game(data, KEY, gone, now=KICK + timedelta(hours=9))
    assert data["picks"] == before
