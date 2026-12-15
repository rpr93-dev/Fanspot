"""nba-v3 shadow version in the NBA tracker.

* v1/v2 (and nba-ast) picks are byte-identical to main @ 181c278 on a fixture
  ledger (golden generated from that commit's tracker code), with or without
  the v3 pass, live and backfill.
* v3 uses the same price and the nba-v2 selection rule, is live-only, and is
  skipped with a reason (never a silent no-report fallback) when an input is
  missing or anything fails.
* point-in-time input selection: printed time, not the file name.
"""
from __future__ import annotations

import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from propmodel.game_script import GameLines
from propmodel.nba import tracker_nba as N
from propmodel.nba import v3_inputs as V

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_nba_tracker import KEY, KICK, _frame  # noqa: E402
from nba_tracker_v3_fixture import LOCK1, LOCK2, canon, fixture_game, run_scenarios, strip  # noqa: E402

GOLDEN = HERE / "fixtures" / "nba_tracker_v1v2_golden.json"


AV = {"NYK0": "Out", "BOS1": "Questionable"}
LINES = GameLines(total=221.5, spread=6.5, favorite="BOS")


class FakeInputs:
    def __init__(self, skip=None, raise_=None):
        self.calls = []
        self.skip, self.raise_ = skip, raise_

    def __call__(self, game_key, gday, teams, lock_at, history):
        self.calls.append((game_key, gday, tuple(teams), lock_at))
        if self.raise_:
            raise self.raise_
        if self.skip:
            return {"availability": None, "lines": None, "skip": self.skip}
        return {"availability": AV, "lines": LINES, "skip": None,
                "report": {"file": "Injury-Report_2027-01-14_05_00PM.pdf"}, "line": {"spread": 6.5}}


# ── v1 / v2 unchanged ───────────────────────────────────────────────────────

def test_v1_v2_ast_picks_byte_identical_to_main_with_v3_pass():
    want = json.loads(GOLDEN.read_text())
    for inputs in (FakeInputs(), FakeInputs(skip=V.SKIP_REPORT), FakeInputs(raise_=RuntimeError("boom"))):
        got = run_scenarios(N, inputs)
        for scen in ("live", "backfill"):
            assert canon(strip(got[scen])) == canon(want[scen]), scen
    # the fixture really exercises a later-capture lock (per-pick oa/pa)
    assert any("oa" in p for p in want["live"]["picks"].values())


def test_golden_covers_every_priced_resolvable_pair():
    want = json.loads(GOLDEN.read_text())
    live = want["live"]["picks"].values()
    assert {p["v"] for p in live} == {"nba-v1", "nba-v2", "nba-ast"}
    assert sum(p["v"] == "nba-v2" for p in live) == 7 * 4 + 1  # 28 priced pairs + NYK3 points in the 2nd capture


# ── v3 behaviour ────────────────────────────────────────────────────────────

def test_v3_locked_for_every_v2_pick_at_the_same_price_with_the_v2_rule():
    inp = FakeInputs()
    data = run_scenarios(N, inp)["live"]
    v2 = {(p["player"], p["stat"]): p for p in data["picks"].values() if p["v"] == "nba-v2"}
    v3 = {(p["player"], p["stat"]): p for p in data["picks"].values() if p["v"] == "nba-v3"}
    assert set(v3) == set(v2) and len(v3) == 29
    snaps = fixture_game()["lines"]
    for k, p in v3.items():
        q = v2[k]
        assert (p["line"], p.get("oa"), p.get("pa")) == (q["line"], q.get("oa"), q.get("pa"))
        snap = snaps[1] if p.get("oa") else snaps[0]   # same capture as v2
        row = next(r for r in snap["lines"] if (r["player"], r["stat"]) == k)
        assert p["line"] == row["line"] and p["odds"] == row[p["side"]]
        assert set(p) <= {"v", "g", "player", "pid", "team", "stat", "proj", "side", "line", "odds", "ev", "pw",
                          "status", "bad", "oa", "pa"}
        assert "ig" not in p  # live lock => verified
    # inputs were requested once per lock that had something to create, at the lock time
    assert [c[3] for c in inp.calls] == [LOCK1, LOCK2]
    assert all(c[1] == date(2027, 1, 14) and c[2] == ("BOS", "NYK") for c in inp.calls)
    # the report moves v3 off v2: NYK0 is out, so his teammates' minutes go up
    nyk1 = [p for p in data["picks"].values() if p["player"] == "NYK Player1" and p["stat"] == "points"]
    proj = {p["v"]: p["proj"] for p in nyk1}
    assert proj["nba-v3"] != proj["nba-v2"]
    # picks expand to the shared shape with integrity verified
    ex = N.expand_pick(data, next(k for k, p in data["picks"].items() if p["v"] == "nba-v3"))
    assert ex["modelVersion"] == "nba-v3" and ex["integrity"] == "verified"


def test_v3_selection_equals_select_v2_on_its_own_probability():
    from propmodel.nba.model import NBA_VERSIONS, NBAContext, project_nba
    data = run_scenarios(N, FakeInputs())["live"]
    frame = _frame()
    ctx = NBAContext(frame, cutoff=date(2027, 1, 13))
    p = next(p for p in data["picks"].values() if p["v"] == "nba-v3" and p["player"] == "BOS Player2"
             and p["stat"] == "rebounds")
    pr = project_nba(ctx, p["pid"], p["player"], "rebounds", "BOS", "NYK", lines=LINES, event_date=date(2027, 1, 14),
                     w=NBA_VERSIONS["nba-v3"], availability=AV)
    p_over, push = N.line_probs(pr.projection, pr.pred_sd, p["line"])
    game = fixture_game()["lines"][0]["lines"]
    row = next(r for r in game if r["player"] == "BOS Player2" and r["stat"] == "rebounds")
    sel = N.select("nba-v2", p_over, push, row["over"], row["under"])
    assert (sel["side"], sel["ev"], sel["pWin"]) == (p["side"], p["ev"], p["pw"])
    assert round(pr.projection, 2) == p["proj"] and p["odds"] == row[p["side"]]


def test_v3_skips_with_reason_and_never_falls_back():
    for inp, reason in ((FakeInputs(skip=V.SKIP_REPORT), V.SKIP_REPORT),
                        (FakeInputs(skip=V.SKIP_SPREAD), V.SKIP_SPREAD),
                        (FakeInputs(raise_=RuntimeError("x")), "v3_error:RuntimeError")):
        data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
        s = N.lock_game(data, KEY, fixture_game(), _frame(), now=LOCK1, origin="live", v3_inputs=inp)
        assert s["v3"]["skipped"] == reason and s["v3"]["created"] == 0
        assert not any(p["v"] == "nba-v3" for p in data["picks"].values())
        assert s["created"] == sum(1 for p in data["picks"].values())  # v1/v2/ast still locked


def test_v3_is_live_only():
    inp = FakeInputs()
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    s = N.lock_game(data, KEY, fixture_game(), _frame(), now=KICK + timedelta(days=1), origin="backfill", v3_inputs=inp)
    assert s["v3"]["skipped"] == "live_only" and not inp.calls
    assert not any(p["v"] == "nba-v3" for p in data["picks"].values())


def test_v3_no_network_when_all_v3_picks_exist_and_relock_is_idempotent():
    inp = FakeInputs()
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    N.lock_game(data, KEY, fixture_game(), _frame(), now=LOCK1, origin="live", v3_inputs=inp)
    n = len(data["picks"])
    s = N.lock_game(data, KEY, fixture_game(), _frame(), now=LOCK1 + timedelta(minutes=1), origin="live", v3_inputs=inp)
    assert len(inp.calls) == 1 and s["created"] == 0 and len(data["picks"]) == n
    assert s["v3"]["existing"] == 28


def test_default_live_inputs_skip_without_network_or_pdfplumber(monkeypatch, tmp_path):
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    s = N.lock_game(data, KEY, fixture_game(), _frame(), now=LOCK1, origin="live",
                    v3_inputs=V.LiveV3Inputs(tmp_path))
    assert s["v3"]["skipped"] == V.SKIP_REPORT and s["created"] > 0
    monkeypatch.setitem(sys.modules, "pdfplumber", None)  # import pdfplumber -> ImportError
    data = {"games": {}, "picks": {}, "byGame": {}, "log": []}
    s = N.lock_game(data, KEY, fixture_game(), _frame(), now=LOCK1, origin="live",
                    v3_inputs=V.LiveV3Inputs(tmp_path))
    assert s["v3"]["skipped"] == V.SKIP_REPORT and s["v3"]["report"]["error"] == "pdfplumber_missing"
    assert {p["v"] for p in data["picks"].values()} == {"nba-v1", "nba-v2", "nba-ast", "nba-unders"}


def test_shadow_registration():
    assert "nba-v3" in N.SHADOW_VERSIONS and "nba-v3" in N.ALL_VERSIONS
    assert N.VERSIONS == ("nba-v1", "nba-v2")


# ── point-in-time inputs ────────────────────────────────────────────────────

ET = V.IR.ET


def test_report_names_and_slots():
    html = ('<a href="https://ak-static.cms.nba.com/referee/injury/Injury-Report_2026-12-14_05_30PM.pdf">'
            '<a href="Injury-Report_2026-12-14_12_00AM.pdf"> Injury-Report_2025-01-10_06PM.pdf')
    names = V.parse_report_list(html)
    assert names == ["Injury-Report_2025-01-10_06PM.pdf", "Injury-Report_2026-12-14_05_30PM.pdf",
                     "Injury-Report_2026-12-14_12_00AM.pdf"]
    assert V.slot_of(names[1]) == datetime(2026, 12, 14, 17, 30, tzinfo=ET)
    assert V.slot_of(names[2]) == datetime(2026, 12, 14, 0, 0, tzinfo=ET)
    assert V.slot_of(names[0]) == datetime(2025, 1, 10, 18, 0, tzinfo=ET)


class FakeCache:
    """ReportCache stand-in: every listed file exists; printed times given."""

    def __init__(self, printed: dict):
        self.printed, self.got, self.requests, self.root, self.timeout = printed, [], 0, Path("/nonexistent"), 30.0

    def get(self, fname, remember_miss=True):
        self.got.append((fname, remember_miss))
        return Path(fname) if fname in self.printed else None

    def stamp(self, p):
        return self.printed[p.name]


def test_report_choice_uses_printed_time_not_file_name():
    gday = date(2025, 1, 10)
    lock_at = datetime(2025, 1, 10, 18, 40, tzinfo=ET)
    inp = V.LiveV3Inputs()
    inp._list_tried, inp._list = True, ["Injury-Report_2025-01-10_05PM.pdf", "Injury-Report_2025-01-10_06PM.pdf",
                                        "Injury-Report_2025-01-10_07PM.pdf", "Injury-Report_2025-01-09_06PM.pdf"]
    cache = FakeCache({"Injury-Report_2025-01-10_05PM.pdf": datetime(2025, 1, 10, 17, 30, tzinfo=ET),
                       "Injury-Report_2025-01-10_06PM.pdf": datetime(2025, 1, 10, 18, 45, tzinfo=ET)})
    p, printed, src = inp.report_at(cache, gday, lock_at)
    # _06PM's slot (6:00) is before the lock but it PRINTS 6:45 > 6:40: not usable
    assert p.name == "Injury-Report_2025-01-10_05PM.pdf" and printed.hour == 17 and src == "list"
    assert [g[0] for g in cache.got] == ["Injury-Report_2025-01-10_06PM.pdf", "Injury-Report_2025-01-10_05PM.pdf"]


def test_report_probe_fallback_does_not_cache_recent_misses():
    inp = V.LiveV3Inputs()
    inp._list_tried, inp._list = True, None
    lock_at = datetime(2026, 12, 14, 17, 40, tzinfo=ET)
    cache = FakeCache({"Injury-Report_2026-12-14_05_15PM.pdf": datetime(2026, 12, 14, 17, 15, tzinfo=ET)})
    p, printed, src = inp.report_at(cache, date(2026, 12, 14), lock_at)
    assert src == "probe" and p.name.endswith("05_15PM.pdf")
    assert cache.got == [("Injury-Report_2026-12-14_05_30PM.pdf", False), ("Injury-Report_2026-12-14_05_15PM.pdf", False)]


def test_espn_line_reading_matches_research_games_table():
    gl, meta = V._espn_line({"pickcenter": [{"details": "TOR -1.5", "overUnder": 211.5, "spread": 1.5,
                                             "provider": {"name": "DraftKings"}}]})
    assert gl == GameLines(total=211.5, spread=1.5, favorite="TOR") and meta["provider"] == "DraftKings"
    gl, _ = V._espn_line({"pickcenter": [{"details": "GS -3", "overUnder": 224.5, "spread": -3}]})
    assert gl.favorite == "GSW" and gl.spread == 3.0
    gl, _ = V._espn_line({"pickcenter": [{"details": "EVEN", "overUnder": 224.5, "spread": 0}]})
    assert gl.favorite is None and gl.spread == 0.0
    assert V._espn_line({"pickcenter": [{"details": "BOS -2", "spread": -2}]})[0] is None
    assert V._espn_line({})[0] is None


def test_lines_refuse_a_game_that_is_not_pregame(monkeypatch):
    summ = {"header": {"competitions": [{"status": {"type": {"state": "in"}}}]},
            "pickcenter": [{"details": "BOS -2", "overUnder": 220, "spread": -2}]}
    monkeypatch.setattr(V, "_get", lambda url, timeout=10.0: json.dumps(summ).encode())
    inp = V.LiveV3Inputs(event_ids={KEY: "401"})
    gl, meta = inp.lines(KEY, date(2027, 1, 14), ["BOS", "NYK"])
    assert gl is None and meta["error"] == V.SKIP_NOT_PREGAME
    summ["header"]["competitions"][0]["status"]["type"]["state"] = "pre"
    gl, meta = inp.lines(KEY, date(2027, 1, 14), ["BOS", "NYK"])
    assert gl == GameLines(total=220.0, spread=2.0, favorite="BOS") and meta["eventId"] == "401"


def test_availability_from_report_rows(monkeypatch, tmp_path):
    from propmodel.nba.injury_report import ReportRow
    rows = [ReportRow("01/14/2027", "07:30", "NYK@BOS", "NYK", "Player0, NYK", "Out", "Injury"),
            ReportRow("01/14/2027", "07:30", "NYK@BOS", "BOS", "Player1, BOS", "Questionable", "Injury"),
            ReportRow("01/14/2027", "07:30", "NYK@BOS", "BOS", "Stranger, Some", "Out", "G League"),
            ReportRow("01/14/2027", "07:00", "MIA@ORL", "MIA", "Player0, MIA", "Out", "Injury")]
    inp = V.LiveV3Inputs(tmp_path)
    monkeypatch.setattr(inp, "report_at", lambda cache, gday, lock_at: (Path("r.pdf"), lock_at - timedelta(hours=1), "list"))
    monkeypatch.setattr(V.IR, "parse_pdf", lambda p: rows)
    av, meta = inp.availability(date(2027, 1, 14), ["BOS", "NYK"], LOCK1, _frame())
    assert av == {"NYK0": "Out", "BOS1": "Questionable"}
    assert (meta["listed"], meta["matched"], meta["unmatched"]) == (3, 2, 1)
    av, meta = inp.availability(date(2027, 1, 15), ["BOS", "NYK"], LOCK1, _frame())
    assert av is None and meta["error"] == V.SKIP_GAME_NOT_IN_REPORT


def test_request_budget_is_bounded(monkeypatch):
    import time
    inp = V.LiveV3Inputs()
    assert 0 < inp._timeout() <= V.REQUEST_TIMEOUT_S
    inp._deadline = time.monotonic() - 1  # budget spent: no more requests at all
    assert inp._timeout() == 0
    assert V._get("https://example.invalid/", 0) is None
    inp._list_tried, inp._list = True, ["Injury-Report_2026-12-14_05_30PM.pdf"]
    cache = FakeCache({"Injury-Report_2026-12-14_05_30PM.pdf": datetime(2026, 12, 14, 17, 30, tzinfo=ET)})
    p, _, _ = inp.report_at(cache, date(2026, 12, 14), datetime(2026, 12, 14, 17, 40, tzinfo=ET))
    assert p is None and cache.got == []
