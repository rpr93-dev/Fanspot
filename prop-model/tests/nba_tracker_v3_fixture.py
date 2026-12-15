"""Fixture ledger game + lock scenarios shared by the nba-v3 tracker tests and
the golden generator (which runs them against main @ 181c278's tracker, so this
module must not import anything that only exists on the v3 branch)."""
from __future__ import annotations

import json
from datetime import timedelta

from test_nba_tracker import KEY, KICK, _frame  # noqa: F401

LOCK1 = KICK - timedelta(hours=2)
LOCK2 = KICK - timedelta(minutes=70)


def fixture_game() -> dict:
    """Two pre-tip captures (the second adds a player and moves a line) + an in-game one."""
    rows = []
    for team in ("BOS", "NYK"):
        for j in range(4):
            for k, (stat, base) in enumerate((("points", 19.5), ("rebounds", 4.5), ("assists", 3.5), ("threes", 1.5))):
                if team == "NYK" and j == 3:
                    continue  # priced only in the second capture
                rows.append({"player": f"{team} Player{j}", "stat": stat, "line": base + (j % 2),
                             "book": "DraftKings", "over": (-115, -105, 100)[(j + k) % 3],
                             "under": (-105, -115, -120)[(j + k) % 3]})
    rows.append({"player": "Nobody Known", "stat": "points", "line": 9.5, "book": "DraftKings", "over": -110, "under": -110})
    snap1 = {"recordedAt": (LOCK1 - timedelta(minutes=10)).isoformat(), "lines": rows}
    rows2 = [dict(r) for r in rows] + [
        {"player": "NYK Player3", "stat": "points", "line": 18.5, "book": "DraftKings", "over": 105, "under": -125}]
    rows2[0]["line"] = 20.5
    snap2 = {"recordedAt": (LOCK2 - timedelta(minutes=5)).isoformat(), "lines": rows2}
    late = {"recordedAt": (KICK + timedelta(minutes=5)).isoformat(), "lines": [
        {"player": "BOS Player0", "stat": "points", "line": 40.5, "book": "DraftKings", "over": -110, "under": -110}]}
    return {"kickoff": KICK.isoformat(), "lines": [snap1, snap2, late], "live": []}


def run_scenarios(N, v3_inputs=None) -> dict:
    """Live lock at LOCK1, a second live lock at LOCK2, and a separate backfill.
    ``v3_inputs`` is only passed when the tracker supports it (main does not)."""
    kw = {} if v3_inputs is None else {"v3_inputs": v3_inputs}
    frame = _frame()
    live = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(live, KEY, fixture_game(), frame, now=LOCK1, origin="live", **kw)
    N.lock_game(live, KEY, fixture_game(), frame, now=LOCK2, origin="live", **kw)
    back = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(back, KEY, fixture_game(), frame, now=KICK + timedelta(days=1), origin="backfill", **kw)
    return {"live": live, "backfill": back}


def strip(data: dict, drop=("nba-v3", "nba-unders")) -> dict:
    keep = {k: p for k, p in data["picks"].items() if p["v"] not in drop}
    return {"games": data["games"], "picks": keep,
            "byGame": {g: [i for i in ids if i in keep] for g, ids in data["byGame"].items()}}


def canon(obj) -> str:
    return json.dumps(obj, sort_keys=False, separators=(",", ":"))
