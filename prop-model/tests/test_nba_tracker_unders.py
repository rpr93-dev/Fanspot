"""nba-unders: the no-model NBA baseline (mirror of NFL ``unders``).

* live: locked after v1/v2/ast/v3, on exactly the nba-v1 props, from the
  identical capture (same line, oddsAt, predictionAt), UNDER at the under
  price, both prices stored; verified; v1/v2/ast records unchanged (golden).
* historical: ``backfill_unders`` replays it for already-locked nba-v1 picks
  from their own captures as origin=backfill / integrity=historical_simulation,
  tipped games only, never in verified totals; dry-run writes nothing.
"""
from __future__ import annotations

import json
import subprocess
import sys
from datetime import timedelta
from pathlib import Path

from propmodel.ledger import write_ledger
from propmodel.nba import tracker_nba as N

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_nba_tracker import KEY, KICK, _frame  # noqa: E402
from nba_tracker_v3_fixture import LOCK1, LOCK2, canon, fixture_game, strip  # noqa: E402
from test_nba_tracker_v3 import GOLDEN, FakeInputs  # noqa: E402

U = N.UNDERS_VERSION


def _live(with_unders=True):
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    for now in (LOCK1, LOCK2):
        N.lock_game(data, KEY, fixture_game(), _frame(), now=now, origin="live", v3_inputs=FakeInputs())
    if not with_unders:  # the store as it was before nba-unders existed
        for pid in [k for k, p in data["picks"].items() if p["v"] == U]:
            del data["picks"][pid]
        data["byGame"][KEY] = [i for i in data["byGame"][KEY] if i in data["picks"]]
    return data


def _by(data, v):
    return {(p["player"], p["stat"]): p for p in data["picks"].values() if p["v"] == v}


def _capture_row(p):
    snaps = fixture_game()["lines"]
    snap = snaps[1] if p.get("oa") else snaps[0]
    return next(r for r in snap["lines"] if (r["player"], r["stat"]) == (p["player"], p["stat"]))


def test_live_unders_on_every_v1_prop_at_the_identical_capture():
    data = _live()
    v1, un = _by(data, "nba-v1"), _by(data, U)
    assert set(un) == set(v1) and len(un) == 29
    for k, p in un.items():
        q = v1[k]
        row = _capture_row(q)
        assert p["side"] == "under" and p["line"] == q["line"] == row["line"]
        assert (p["odds"], p["un"], p["ov"]) == (row["under"], row["under"], row["over"])
        assert (p.get("oa"), p.get("pa")) == (q.get("oa"), q.get("pa"))
        assert (p["pid"], p["team"], p["proj"]) == (q["pid"], q["team"], q["proj"])
        assert "ig" not in p and "o" not in p  # live => verified, game origin
        ex = N.expand_pick(data, N.pick_id(U, KEY, p["player"], p["stat"]))
        assert ex["origin"] == "live" and ex["integrity"] == "verified"
        assert ex["overOdds"] == row["over"] and ex["underOdds"] == row["under"]
        assert ex["oddsAt"] == N.expand_pick(data, N.pick_id("nba-v1", KEY, q["player"], q["stat"]))["oddsAt"]
    # the pick added by the second lock carries its own lock time
    late = un[("NYK Player3", "points")]
    assert late["la"] == LOCK2.isoformat(timespec="seconds") and late["oa"]
    assert N.expand_pick(data, N.pick_id(U, KEY, "NYK Player3", "points"))["lockedAt"] == late["la"]


def test_unders_are_locked_last_and_leave_every_other_record_unchanged():
    data = _live()
    ids = data["byGame"][KEY]
    vs = [data["picks"][i]["v"] for i in ids]
    first_pass = vs[:vs.index(U)]
    assert U not in first_pass and set(first_pass) >= {"nba-v1", "nba-v2", "nba-ast", "nba-v3"}
    want = json.loads(GOLDEN.read_text())
    assert canon(strip(data)) == canon(want["live"])
    # and a store that never had unders is identical on everything else
    assert canon(strip(_live(with_unders=False))) == canon(strip(data))


def test_relock_is_idempotent_and_backfill_lock_adds_no_unders():
    data = _live()
    n = len(data["picks"])
    s = N.lock_game(data, KEY, fixture_game(), _frame(), now=LOCK2 + timedelta(minutes=5), origin="live",
                    v3_inputs=FakeInputs())
    assert s["created"] == 0 and s["unders"]["existing"] == 29 and len(data["picks"]) == n
    back = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(back, KEY, fixture_game(), _frame(), now=KICK + timedelta(days=1), origin="backfill")
    assert not _by(back, U)  # the replay path is the explicit backfill-unders command


def test_backfill_unders_historical_simulation_from_v1_captures():
    data = _live(with_unders=False)
    ledger = {"games": {KEY: fixture_game()}}
    before = canon(strip(data))
    # not tipped yet: left to the live lock
    r0 = N.backfill_unders(data, ledger, now=LOCK2 + timedelta(minutes=30))
    assert r0["created"] == 0 and r0["notTipped"] == 1
    now = KICK + timedelta(days=1)
    r = N.backfill_unders(data, ledger, now=now)
    assert r["created"] == 29 and not r["skipped"]
    assert canon(strip(data)) == before  # nothing else touched
    live = _by(_live(), U)
    for k, p in _by(data, U).items():
        assert p["o"] == "backfill" and p["ig"] == N.INTEGRITY_HISTORICAL
        assert p["la"] == now.isoformat(timespec="seconds")
        same = {f: v for f, v in p.items() if f not in ("o", "ig", "la")}
        assert same == {f: v for f, v in live[k].items() if f != "la"}  # identical prop/capture/prices
        ex = N.expand_pick(data, N.pick_id(U, KEY, p["player"], p["stat"]))
        assert ex["origin"] == "backfill" and ex["integrity"] == N.INTEGRITY_HISTORICAL
    again = N.backfill_unders(data, ledger, now=now)
    assert again["created"] == 0 and again["existing"] == 29


def test_backfill_unders_on_a_backfilled_game_and_missing_or_changed_captures():
    back = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(back, KEY, fixture_game(), _frame(), now=KICK + timedelta(days=1), origin="backfill")
    game = fixture_game()
    # v1 backfill priced from the last pre-tip capture (snap2); corrupt one row's price
    row = next(r for r in game["lines"][1]["lines"] if (r["player"], r["stat"]) == ("BOS Player1", "points"))
    row["under"], row["over"] = -150, 120
    r = N.backfill_unders(back, {"games": {KEY: game}}, now=KICK + timedelta(days=2))
    assert r["skipped"] == {"capture_mismatch": 1} and r["created"] == 28
    p = next(iter(_by(back, U).values()))
    assert "o" not in p and p["ig"] == N.INTEGRITY_HISTORICAL  # game origin is already backfill
    # capture compacted away -> skipped, never guessed
    empty = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(empty, KEY, fixture_game(), _frame(), now=KICK + timedelta(days=1), origin="backfill")
    r = N.backfill_unders(empty, {"games": {}}, now=KICK + timedelta(days=2))
    assert r["created"] == 0 and r["skipped"] == {"capture_missing": 29} and r["noLedgerGame"] == 1


def test_historical_never_in_verified_summary_and_settles():
    data = _live(with_unders=False)
    N.backfill_unders(data, {"games": {KEY: fixture_game()}}, now=KICK + timedelta(days=1))
    N.settle_game(data, KEY, _frame(), now=KICK + timedelta(hours=6))
    assert N.summary(data, U)["picks"] == 0
    hist = N.summary(data, U, integrity=N.INTEGRITY_HISTORICAL)
    assert hist["picks"] == 29 and hist["settled"] == 29
    # under 30-pt actuals vs ~20-pt lines: every points under lost
    pts = [p for p in data["picks"].values() if p["v"] == U and p["stat"] == "points"]
    assert pts and all(p["status"] == "lost" and p["actual"] == 30.0 for p in pts)
    assert N.summary(data, "nba-v1")["picks"] == 29  # other versions unaffected


def test_cli_dry_run_writes_nothing_then_write_and_idempotent(tmp_path):
    ledger = tmp_path / "ledger.json"
    tracker = tmp_path / "tracker-nba.json.gz"
    write_ledger({"games": {KEY: fixture_game()}}, ledger)
    N.write_tracker(_live(with_unders=False), tracker)
    raw = tracker.read_bytes()
    cmd = [sys.executable, str(HERE.parent / "prop-model-tracker.py"), "backfill-unders", "--sport", "nba",
           "--ledger", str(ledger), "--tracker", str(tracker), "--no-fetch", "--cache-dir", str(tmp_path),
           "--now", (KICK + timedelta(days=1)).isoformat()]
    env = {"PROPMODEL_NO_NETWORK": "1", "PATH": "/usr/bin:/bin"}
    dry = json.loads(subprocess.run(cmd + ["--dry-run"], capture_output=True, text=True, env=env, check=True).stdout)
    assert dry["ok"] and dry["dryRun"] and dry["created"] == 29 and dry["integrity"] == "historical_simulation"
    assert tracker.read_bytes() == raw
    out = json.loads(subprocess.run(cmd, capture_output=True, text=True, env=env, check=True).stdout)
    assert out["created"] == 29 and not out["dryRun"]
    assert len(_by(N.read_tracker(tracker), U)) == 29
    again = json.loads(subprocess.run(cmd, capture_output=True, text=True, env=env, check=True).stdout)
    assert again["created"] == 0 and again["existing"] == 29
    nfl = subprocess.run(cmd[:3] + ["--dry-run"], capture_output=True, text=True, env=env)
    assert nfl.returncode == 2  # NBA only
