"""Simulated betting tracker: lock policy, immutability, dedupe, settlement,
corrections, version separation, backfill restrictions (synthetic records only)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from propmodel import tracker as T

KICK = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
KEY = "20261129|DET|GB"


def _iso(dt):
    return dt.isoformat()


def _game(pre_at=KICK - timedelta(hours=20), with_prices=True, v6=True, lines=None):
    row = {"player": "Jared Goff", "stat": "passing_yards", "team": "DET", "projection": 262.0,
           "pred_sd": 60.0, "confidence": "medium"}
    row2 = {"player": "Jahmyr Gibbs", "stat": "rushing_yards", "team": "DET", "projection": 70.0,
            "pred_sd": 25.0, "confidence": "medium"}
    row3 = {"player": "Josh Jacobs", "stat": "tds", "team": "GB", "projection": 0.8, "pred_sd": 0.8}
    if with_prices:
        row.update({"line": 245.5, "over": -115, "under": -105, "book": "DraftKings"})
        row2.update({"line": 74.5, "over": -110, "under": -110, "book": "DraftKings"})
    v6rows = []
    if v6:
        def qrow(base, mean, median, sd):
            return {**base, "projection": median, "point": {"mean": mean, "median": median},
                    "quantiles": {k: round(v, 3) for k, v in {
                        "0.05": mean - 1.645 * sd, "0.10": mean - 1.282 * sd,
                        "0.25": mean - 0.674 * sd, "0.50": median,
                        "0.75": mean + 0.674 * sd, "0.90": mean + 1.282 * sd,
                        "0.95": mean + 1.645 * sd}.items()}}
        v6rows = [qrow(row, 258.0, 255.0, 62.0), qrow(row2, 68.0, 66.0, 26.0)]
    return {
        "eventDate": "20261129", "team": "DET", "opponent": "GB", "kickoff": _iso(KICK),
        "pre": {"recordedAt": _iso(pre_at), "rows": [row, row2, row3], "meta": {"v6Rows": v6rows}},
        "live": [], "lines": lines or [], "finalLines": None,
    }


def _final(game, rows):
    game["live"].append({"quarters": 4, "state": "post", "final": True, "rows": rows,
                         "recordedAt": _iso(KICK + timedelta(hours=3, minutes=30))})
    return game


def _empty():
    return {"version": 1, "picks": {}, "byGame": {}, "log": []}


# ── profit math ─────────────────────────────────────────────────────────────

@pytest.mark.parametrize("status,odds,profit", [
    ("won", -110, 90.91), ("won", -125, 80.0), ("won", 120, 120.0),
    ("lost", -110, -100.0), ("lost", 150, -100.0), ("push", -110, 0.0), ("void", -110, 0.0),
    ("pending", -110, None), ("awaiting_verification", -110, None),
])
def test_pick_profit(status, odds, profit):
    assert T.pick_profit({"status": status, "odds": odds, "stake": 100}) == profit


def test_profit_scales_with_stake():
    assert T.pick_profit({"status": "won", "odds": -110, "stake": 100}, stake=25) == pytest.approx(22.73, abs=0.01)


# ── lock ────────────────────────────────────────────────────────────────────

def test_lock_creates_versioned_picks_and_skips_untracked_stats():
    data = _empty()
    s = T.lock_game(data, KEY, _game(), now=KICK - timedelta(hours=2))
    picks = list(data["picks"].values())
    assert s["created"] == 8  # 2 tracked rows x 4 versions (v3, v6, v7, unders baseline); the anytime-TD row is excluded
    assert {p["modelVersion"] for p in picks} == {"v3", "v6", "v7", "unders"}
    assert all(p["stat"] in T.TRACKED_STATS for p in picks)
    goff3 = data["picks"][T.pick_id("v3", KEY, "Jared Goff", "passing_yards")]
    assert goff3["side"] == "over" and goff3["odds"] == -115 and goff3["oddsSource"] == "snapshot_row"
    assert goff3["predictionAt"] < goff3["kickoff"]


def test_lock_uses_nested_v6_payload_and_does_not_label_v6_rows_v3():
    """The API writes V6 rows into both pre.rows and meta.v6Rows. The tracker
    must keep them on the V6 set (and read the nested v6.quantiles payload),
    not create duplicate picks labelled v3."""
    data = _empty()
    g = _game()
    # Full model-table shape: V6 rows carry model_version and a nested v6 blob.
    for row in g["pre"]["rows"][:2]:
        row["model_version"] = "v6"
        row["v6"] = {"quantiles": {
            "0.05": row["projection"] - 100, "0.10": row["projection"] - 80,
            "0.25": row["projection"] - 40, "0.50": row["projection"],
            "0.75": row["projection"] + 40, "0.90": row["projection"] + 80,
            "0.95": row["projection"] + 100,
        }}
    g["pre"]["meta"]["v6Rows"] = [
        {**r, "v6": {"quantiles": r.pop("quantiles")}}
        for r in g["pre"]["meta"]["v6Rows"]
    ]

    s = T.lock_game(data, KEY, g, now=KICK - timedelta(hours=2))
    picks = list(data["picks"].values())
    assert s["created"] == 6  # v6 + v7 + unders baseline on the same rows
    assert {p["modelVersion"] for p in picks} == {"v6", "v7", "unders"}
    assert T.pick_id("v3", KEY, "Jared Goff", "passing_yards") not in data["picks"]
    assert T.pick_id("v6", KEY, "Jared Goff", "passing_yards") in data["picks"]


def test_lock_is_idempotent_and_never_rewrites():
    data = _empty()
    T.lock_game(data, KEY, _game(), now=KICK - timedelta(hours=2))
    before = json.dumps(data["picks"], sort_keys=True)
    # Odds and projection changed afterwards (model refresh / line move):
    g2 = _game()
    g2["pre"]["rows"][0].update({"projection": 200.0, "line": 260.5, "over": 120, "under": -140})
    s = T.lock_game(data, KEY, g2, now=KICK - timedelta(hours=1))
    assert s["created"] == 0 and s["existing"] == 8
    assert json.dumps(data["picks"], sort_keys=True) == before


def test_prediction_after_kickoff_is_never_tracked():
    data = _empty()
    s = T.lock_game(data, KEY, _game(pre_at=KICK + timedelta(minutes=5)), now=KICK + timedelta(hours=1))
    assert s["skipped"] == "prediction_after_kickoff" and not data["picks"]


def test_unknown_kickoff_is_not_locked():
    g = _game()
    g["kickoff"] = None
    data = _empty()
    assert T.lock_game(data, KEY, g)["skipped"] == "kickoff_unknown"


def test_unpriced_rows_wait_pre_kickoff_then_use_pre_kickoff_capture_only():
    snaps = [
        {"recordedAt": _iso(KICK - timedelta(hours=10)), "lines": [
            {"player": "Jared Goff", "stat": "pass_yds", "line": 250.5, "over": -110, "under": -110, "book": "draftkings"}]},
        {"recordedAt": _iso(KICK + timedelta(minutes=30)), "lines": [  # in-play: must be ignored
            {"player": "Jared Goff", "stat": "pass_yds", "line": 180.5, "over": -110, "under": -110, "book": "draftkings"}]},
    ]
    g = _game(with_prices=False, v6=False, lines=snaps)
    data = _empty()
    T.lock_game(data, KEY, g, now=KICK - timedelta(hours=2))
    p = data["picks"][T.pick_id("v3", KEY, "Jared Goff", "passing_yards")]
    assert p["line"] == 250.5 and p["oddsSource"] == "line_capture_after"
    # Gibbs never had a price: pre-kickoff runs leave it for a later capture.
    assert T.pick_id("v3", KEY, "Jahmyr Gibbs", "rushing_yards") not in data["picks"]


def test_backfill_records_unpriced_prediction_as_excluded_never_invents_odds():
    data = _empty()
    T.lock_game(data, KEY, _game(with_prices=False, v6=False), now=KICK + timedelta(days=3), origin="backfill")
    p = data["picks"][T.pick_id("v3", KEY, "Jared Goff", "passing_yards")]
    assert p["excluded"] == "missing_recorded_odds" and p["odds"] is None and p["side"] is None
    assert p["origin"] == "backfill"


def test_ambiguous_capture_with_two_lines_is_not_used():
    snaps = [{"recordedAt": _iso(KICK - timedelta(hours=3)), "lines": [
        {"player": "Jared Goff", "stat": "passing_yards", "line": 250.5, "over": -110, "under": -110, "book": "DraftKings"},
        {"player": "Jared Goff", "stat": "passing_yards", "line": 270.5, "over": 140, "under": -180, "book": "DraftKings"}]}]
    data = _empty()
    T.lock_game(data, KEY, _game(with_prices=False, v6=False, lines=snaps), now=KICK - timedelta(hours=1))
    assert T.pick_id("v3", KEY, "Jared Goff", "passing_yards") not in data["picks"]


def test_v3_headline_top3_and_v6_headline_may_be_empty():
    data = _empty()
    T.lock_game(data, KEY, _game(), now=KICK - timedelta(hours=2))
    v3 = [p for p in data["picks"].values() if p["modelVersion"] == "v3"]
    assert sum(p["headline"] for p in v3) == min(3, len(v3))
    v6 = [p for p in data["picks"].values() if p["modelVersion"] == "v6"]
    assert all(isinstance(p["headline"], bool) for p in v6)


# ── settle ──────────────────────────────────────────────────────────────────

def _locked():
    data = _empty()
    g = _game()
    T.lock_game(data, KEY, g, now=KICK - timedelta(hours=2))
    return data, g


def test_settle_win_loss_and_idempotent():
    data, g = _locked()
    _final(g, {"Jared Goff": {"passing_yards": 301, "rushing_yards": 4},
               "Jahmyr Gibbs": {"rushing_yards": 74, "receiving_yards": 20}})
    now = KICK + timedelta(hours=5)
    r1 = T.settle_game(data, KEY, g, now=now)
    snap = json.dumps(data["picks"], sort_keys=True)
    r2 = T.settle_game(data, KEY, g, now=now + timedelta(hours=1))
    assert r1["changed"] == 8 and r2["changed"] == 0
    assert json.dumps(data["picks"], sort_keys=True) == snap
    goff = data["picks"][T.pick_id("v3", KEY, "Jared Goff", "passing_yards")]
    assert goff["status"] == "won" and T.pick_profit(goff) == pytest.approx(86.96, abs=0.01)


def test_integer_line_push():
    p = {"side": "over", "line": 74.0}
    assert T.outcome("over", 74.0, 74.0) == "push"
    assert T.outcome("under", 74.5, 74.0) == "won"


def test_missing_stat_is_awaiting_not_zero():
    data, g = _locked()
    _final(g, {"Jared Goff": {"passing_yards": 280}, "Jahmyr Gibbs": {"rushing_yards": None, "receiving_yards": None}})
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=5))
    gibbs = data["picks"][T.pick_id("v3", KEY, "Jahmyr Gibbs", "rushing_yards")]
    assert gibbs["status"] == "awaiting_verification" and gibbs["actual"] is None
    assert T.pick_profit(gibbs) is None


def test_no_final_stays_pending_then_awaiting():
    data, g = _locked()
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=4))
    assert {p["status"] for p in data["picks"].values()} == {"pending"}
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=40))
    assert {p["status"] for p in data["picks"].values()} == {"awaiting_verification"}


def test_canceled_void_postponed_awaiting():
    data, g = _locked()
    T.settle_game(data, KEY, g, game_status="canceled", now=KICK + timedelta(hours=5))
    assert {p["status"] for p in data["picks"].values()} == {"void"}
    data, g = _locked()
    T.settle_game(data, KEY, g, game_status="postponed", now=KICK + timedelta(hours=5))
    assert {p["status"] for p in data["picks"].values()} == {"awaiting_verification"}


def test_official_stat_correction_resettles_without_double_counting():
    data, g = _locked()
    _final(g, {"Jared Goff": {"passing_yards": 246}, "Jahmyr Gibbs": {"rushing_yards": 80}})
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=5))
    goff = data["picks"][T.pick_id("v3", KEY, "Jared Goff", "passing_yards")]
    assert goff["status"] == "won"
    official = {("jared goff", "passing_yards"): 244.0, ("jahmyr gibbs", "rushing_yards"): 80.0}
    T.settle_game(data, KEY, g, official=official, now=KICK + timedelta(days=2))
    T.settle_game(data, KEY, g, official=official, now=KICK + timedelta(days=3))
    assert goff["status"] == "lost" and goff["actual"] == 244.0
    assert len(goff["corrections"]) == 1 and goff["corrections"][0]["from"] == 246
    assert T.pick_profit(goff) == -100.0


def test_settlement_never_touches_locked_fields():
    data, g = _locked()
    locked = {pid: {k: p[k] for k in T.LOCKED_FIELDS if k in p} for pid, p in data["picks"].items()}
    _final(g, {"Jared Goff": {"passing_yards": 100}, "Jahmyr Gibbs": {"rushing_yards": 10}})
    T.settle_game(data, KEY, g, now=KICK + timedelta(hours=5))
    for pid, p in data["picks"].items():
        assert {k: p[k] for k in T.LOCKED_FIELDS if k in p} == locked[pid]


def test_versions_are_independent_records():
    data, _ = _locked()
    a = T.pick_id("v3", KEY, "Jared Goff", "passing_yards")
    b = T.pick_id("v6", KEY, "Jared Goff", "passing_yards")
    assert a != b and data["picks"][a]["modelVersion"] == "v3" and data["picks"][b]["modelVersion"] == "v6"


def test_run_lock_and_settle_file_roundtrip(tmp_path: Path):
    ledger = tmp_path / "ledger.json"
    tracker = tmp_path / "tracker.json"
    g = _game()
    ledger.write_text(json.dumps({"version": 1, "games": {KEY: g}}))
    out = T.run_lock(ledger, tracker, now=KICK - timedelta(hours=1))
    assert out["results"][0]["created"] == 8
    out2 = T.run_lock(ledger, tracker, now=KICK - timedelta(minutes=30))
    assert out2["results"][0]["created"] == 0
    _final(g, {"Jared Goff": {"passing_yards": 200}, "Jahmyr Gibbs": {"rushing_yards": 90}})
    ledger.write_text(json.dumps({"version": 1, "games": {KEY: g}}))
    T.run_settle(ledger, tracker, now=KICK + timedelta(hours=6))
    data = T.read_tracker(tracker)
    assert {p["status"] for p in data["picks"].values()} <= {"won", "lost"}
    assert not (tracker.parent / "tracker.json.lock").exists()


def test_week_start_groups_thursday_to_monday():
    thu = datetime(2026, 11, 27, 1, 20, tzinfo=timezone.utc)   # Thu night ET
    mon = datetime(2026, 12, 1, 1, 15, tzinfo=timezone.utc)    # Mon night ET
    assert T.week_start(thu) == T.week_start(mon) == "2026-11-24"
    assert T.nfl_season(datetime(2027, 1, 5, tzinfo=timezone.utc)) == 2026


# ── 2026-12 audit: integrity, zero stats, V5 separation ─────────────────────

def test_pre_fix_snapshot_is_flagged_not_dropped_and_verified_when_marked():
    data = _empty()
    T.lock_game(data, KEY, _game(), now=KICK - timedelta(hours=2))
    assert {p["integrity"] for p in data["picks"].values()} == {T.INTEGRITY_PRE_FIX}
    assert all(p["annotations"] and p["annotations"][0]["to"] == T.INTEGRITY_PRE_FIX for p in data["picks"].values())
    g = _game()
    g["pre"]["meta"]["cutoffPolicy"] = T.CUTOFF_POLICY
    d2 = _empty()
    T.lock_game(d2, KEY, g, now=KICK - timedelta(hours=2))
    assert {p["integrity"] for p in d2["picks"].values() if p["modelVersion"] != "v7"} == {T.INTEGRITY_VERIFIED}
    # KICK is inside the V7 calibration fit window: in-sample, never "verified".
    assert {p["integrity"] for p in d2["picks"].values() if p["modelVersion"] == "v7"} == {"in_sample_calibration"}


def test_audit_annotates_legacy_picks_once_without_touching_locked_fields():
    data, _ = _locked()
    for p in data["picks"].values():
        p.pop("integrity"); p.pop("annotations")
    locked = {pid: {k: p.get(k) for k in T.LOCKED_FIELDS} for pid, p in data["picks"].items()}
    assert T.audit_integrity(data)["annotated"] == 8
    assert T.audit_integrity(data)["annotated"] == 0
    for pid, p in data["picks"].items():
        assert {k: p.get(k) for k in T.LOCKED_FIELDS} == locked[pid]
        assert len(p["annotations"]) == 1


def test_active_player_with_no_stat_line_settles_as_zero_only_with_snaps():
    data, g = _locked()
    _final(g, {"Jared Goff": {"passing_yards": 230}, "Jahmyr Gibbs": {"rushing_yards": None}})
    gibbs = T.pick_id("v3", KEY, "Jahmyr Gibbs", "rushing_yards")
    T.settle_game(data, KEY, g, official={"__participants__": {"jahmyr gibbs": True}}, now=KICK + timedelta(hours=6))
    pk = data["picks"][gibbs]
    assert pk["actual"] == 0.0 and pk["status"] == T.outcome(pk["side"], pk["line"], 0.0)
    assert data["picks"][gibbs]["settlement"]["source"] == "snap_counts_zero_stat"
    data2, g2 = _locked()
    _final(g2, {"Jared Goff": {"passing_yards": 230}, "Jahmyr Gibbs": {"rushing_yards": None}})
    T.settle_game(data2, KEY, g2, official={"__participants__": {"jahmyr gibbs": False}}, now=KICK + timedelta(hours=6))
    assert data2["picks"][gibbs]["status"] == "awaiting_verification"   # no offensive snaps: unverified, not zero


def test_v6_rows_are_tracked_as_their_own_version():
    g = _game()
    g["pre"]["meta"]["v6Rows"] = [g["pre"]["meta"]["v6Rows"][0]]
    data = _empty()
    T.lock_game(data, KEY, g, now=KICK - timedelta(hours=2))
    assert T.pick_id("v6", KEY, "Jared Goff", "passing_yards") in data["picks"]
    assert sum(p["modelVersion"] == "v6" for p in data["picks"].values()) == 1


def test_v7_is_out_of_sample_after_fit_window_and_anchors_to_market():
    """V7 re-selects V6 rows; after CAL_FIT_END its picks count as verified,
    and with a neutral market the calibrated probability barely moves off it."""
    from propmodel import v7
    late = KICK + timedelta(days=14)
    g = _game(pre_at=late - timedelta(hours=20))
    g["kickoff"] = _iso(late)
    g["pre"]["meta"]["kickoff"] = _iso(late)
    g["pre"]["meta"]["cutoffPolicy"] = "v6-pit"
    data = T.read_tracker(Path("/nonexistent"))
    T.lock_game(data, KEY, g, now=late - timedelta(hours=2))
    v7_picks = [p for p in data["picks"].values() if p["modelVersion"] == "v7"]
    assert v7_picks and all(p["integrity"] == T.INTEGRITY_VERIFIED for p in v7_picks)
    # model 0.9 over vs a 50/50 market => calibrated stays near the market's side of 0.5
    assert 0.44 < v7.calibrated_over(0.9, 0.5) < 0.52
    # the frozen intercept is the measured under-lean: a coin-flip at -110/-110 leans under
    assert v7.select(0.5, 0.0, -110, -110)["side"] == "under"


# ── "jump" shadow policy ───────────────────────────────────────────────────

def _prev_game(line, stat="rushing_yards", player="Jahmyr Gibbs", days=7):
    k = KICK - timedelta(days=days)
    return {"kickoff": _iso(k), "team": "DET", "opponent": "CHI", "lines": [], "live": [],
            "finalLines": {"recordedAt": _iso(k - timedelta(minutes=30)), "lines": [
                {"player": player, "stat": stat, "line": line, "over": -110, "under": -110,
                 "book": "DraftKings"}]}}


def test_jump_under_fires_only_on_a_25pct_line_jump_and_is_in_sample_before_cutoff():
    g = _game()
    g["pre"]["meta"]["cutoffPolicy"] = "v6-pit"
    prev = T.prev_line_index({"games": {"a": _prev_game(50.5), KEY: g}})
    data = _empty()
    T.lock_game(data, KEY, g, now=KICK - timedelta(hours=2), prev_lines=prev)
    jumps = [p for p in data["picks"].values() if p["modelVersion"] == "jump"]
    assert len(jumps) == 1                                   # Goff has no jump stat / no history
    p = jumps[0]
    assert (p["player"], p["stat"], p["side"], p["line"], p["odds"]) == ("Jahmyr Gibbs", "rushing_yards", "under", 74.5, -110)
    assert p["confidence"]["prevLine"] == 50.5 and p["playable"]
    assert p["integrity"] == T.INTEGRITY_IN_SAMPLE_DISCOVERY  # KICK is inside the discovery window
    # re-lock: no duplicate
    T.lock_game(data, KEY, g, now=KICK - timedelta(hours=1), prev_lines=prev)
    assert sum(p["modelVersion"] == "jump" for p in data["picks"].values()) == 1
    # a small move (74.5 / 65.5 < 1.25) is not a bet; nor is anything without prev_lines
    d2 = _empty()
    T.lock_game(d2, KEY, g, now=KICK - timedelta(hours=2),
                prev_lines=T.prev_line_index({"games": {"a": _prev_game(65.5)}}))
    d3 = _empty()
    T.lock_game(d3, KEY, g, now=KICK - timedelta(hours=2))
    assert not any(p["modelVersion"] == "jump" for d in (d2, d3) for p in d["picks"].values())


def test_jump_is_verified_after_discovery_one_bet_per_player_and_ignores_future_and_old_seasons():
    late = T.JUMP_DISCOVERY_END + timedelta(days=5)
    g = _game(pre_at=late - timedelta(hours=20))
    g["kickoff"] = _iso(late)
    g["pre"]["meta"].update({"kickoff": _iso(late), "cutoffPolicy": "v6-pit"})
    rec = {**g["pre"]["meta"]["v6Rows"][1], "stat": "receiving_yards", "line": 30.5, "projection": 25.0}
    g["pre"]["meta"]["v6Rows"].append(rec)
    led = {"games": {
        "a": _prev_game(50.5), "b": _prev_game(20.5, stat="receiving_yards"),
        # a later game and a previous-season game must never be the reference line
        "future": {**_prev_game(10.5), "kickoff": _iso(late + timedelta(days=7))},
        "old": {**_prev_game(5.5, player="Jared Goff", stat="receiving_yards"),
                "kickoff": _iso(KICK - timedelta(days=400))},
    }}
    data = _empty()
    T.lock_game(data, KEY, g, now=late - timedelta(hours=2), prev_lines=T.prev_line_index(led))
    jumps = [p for p in data["picks"].values() if p["modelVersion"] == "jump"]
    assert len(jumps) == 1 and jumps[0]["stat"] == "receiving_yards"   # priority: rec yds over rush yds
    assert jumps[0]["integrity"] == T.INTEGRITY_VERIFIED
    assert jumps[0]["confidence"]["prevLine"] == 20.5
