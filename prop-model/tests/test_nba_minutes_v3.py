"""nba-v3 minutes model: v1/v2 byte-identity, point-in-time features, report parsing."""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import pytest

from propmodel import game_script
from propmodel.nba import fetcher, model
from propmodel.nba.injury_report import (
    NOT_SUBMITTED, candidate_slots, latest_slot, match_rows, report_name_key, rows_from_words, slot_filename, team_code,
)
from propmodel.nba.minutes import (
    V3_COEF, PlayerLog, TeamLog, minutes_design, player_minute_features, predict_minutes, status_weight,
    teammate_features,
)

HERE = Path(__file__).resolve().parent
import sys  # noqa: E402
sys.path.insert(0, str(HERE))
from nba_golden_cases import build_rows, golden  # noqa: E402


# ── v1 / v2 unchanged ───────────────────────────────────────────────────────

def test_v1_v2_outputs_byte_identical_to_pre_v3_engine():
    want = json.loads((HERE / "fixtures" / "nba_v1_v2_golden.json").read_text())
    got = golden(model, fetcher, game_script)
    assert len(got) == len(want) == 1152
    diff = [k for k in want if got.get(k) != want[k]]
    assert not diff, f"{len(diff)} v1/v2 projections changed, e.g. {diff[:5]}"


def test_v1_v2_ignore_availability_argument():
    frame = fetcher.frame_from_rows(build_rows())
    ctx = model.NBAContext(frame, cutoff=date(2026, 1, 20))
    for v in ("nba-v1", "nba-v2"):
        a = model.project_nba(ctx, "OKC2", "OKC Player2", "points", "OKC", "DEN", event_date=date(2026, 1, 21),
                              w=model.NBA_VERSIONS[v])
        b = model.project_nba(ctx, "OKC2", "OKC Player2", "points", "OKC", "DEN", event_date=date(2026, 1, 21),
                              w=model.NBA_VERSIONS[v], availability={"OKC0": "Out", "OKC1": "Out"})
        assert a == b


def test_default_version_is_still_v2():
    assert model.NBA_MODEL_VERSION == "nba-v2"
    assert model.NBA_V1_WEIGHTS.minutes_model == model.NBA_V2_WEIGHTS.minutes_model == "v2"
    assert model.NBA_VERSIONS["nba-v3"].minutes_model == "v3"


# ── point-in-time features ──────────────────────────────────────────────────

def _frame():
    return fetcher.frame_from_rows(build_rows())


def test_player_features_never_read_the_event_day():
    f = _frame()
    plog = PlayerLog(f)
    d = sorted(f["game_date"].unique())[50]
    a = player_minute_features(plog, "OKC0", d)
    # Changing the event day's own box score must not change anything.
    f2 = f.copy()
    f2.loc[f2["game_date"] == d, "minutes"] = 48.0
    f2.loc[f2["game_date"] >= d, "dnp"] = True
    b = player_minute_features(PlayerLog(f2), "OKC0", d)
    assert a == b
    assert a["n_played"] == int(((f["player_id"] == "OKC0") & (f["game_date"] < d) & ~f["dnp"]).sum())


def test_teammate_features_vacated_and_returning():
    f = _frame()
    plog, tlog = PlayerLog(f), TeamLog(f)
    okc = sorted(f[f["team"] == "OKC"]["game_date"].unique())
    d = okc[len(okc) - 3]
    roster = tlog.active_roster("OKC", d, plog)
    assert "OKC0" in roster
    none_out = teammate_features(plog, tlog, "OKC", "OKC3", "C", d, roster, lambda j: 0.0)
    star_out = teammate_features(plog, tlog, "OKC", "OKC3", "C", d, roster, lambda j: 1.0 if j == "OKC0" else 0.0)
    assert none_out["vac"] == 0.0
    # OKC0 plays ~34 min nearly every game: vacated ~ f * m
    assert 25.0 < star_out["vac"] < 40.0
    assert star_out["vac_start"] == pytest.approx(star_out["vac"])
    # the target himself never counts
    self_out = teammate_features(plog, tlog, "OKC", "OKC0", "G", d, roster, lambda j: 1.0 if j == "OKC0" else 0.0)
    assert self_out["vac"] == 0.0


def test_active_roster_drops_players_who_moved_teams():
    rows = build_rows()
    last_day = max(r["game_date"] for r in rows)
    # OKC1 appears for DEN late: he is no longer on OKC's roster after that.
    moved = dict(next(r for r in rows if r["player_id"] == "OKC1"))
    moved.update(team="DEN", opponent="LAL", game_id="gx", game_date=last_day)
    f = fetcher.frame_from_rows(rows + [moved])
    plog, tlog = PlayerLog(f), TeamLog(f)
    after = (pd.Timestamp(last_day) + timedelta(days=1))
    assert "OKC1" not in tlog.active_roster("OKC", after, plog)
    assert "OKC1" in tlog.active_roster("OKC", pd.Timestamp(last_day), plog)


def test_status_weights_monotone():
    assert status_weight("Out") >= status_weight("Doubtful") >= status_weight("Questionable") \
        >= status_weight("Probable") >= status_weight("Available") == status_weight("") == 0.0


def test_minutes_design_missing_inputs_are_flagged():
    x = minutes_design({"ew3": 30.0, "season_avg": float("nan")})
    assert x["no_report"] == 1.0 and x["no_spread"] == 1.0
    assert x["vac"] > 0.0 and x["season_avg"] == 30.0  # typical-night fill, flagged by no_report
    y = minutes_design({"ew3": 30.0, "has_report": True, "vac": 20.0, "own_status": "Questionable", "spread": 12.5})
    assert y["no_report"] == 0.0 and y["vac"] == 20.0 and y["own_questionable"] == 1.0
    assert y["big_spread"] == pytest.approx(5.0)


def test_predict_minutes_clamped_and_uses_coefficients():
    assert predict_minutes({"ew3": 30.0}, {"const": 0.0, "ew3": 1.0}) == 30.0
    assert predict_minutes({"ew3": 30.0}, {"const": 100.0}) == 44.0
    assert predict_minutes({"ew3": 30.0}, {"const": -5.0}) == 0.5


def test_v3_frozen_coefficients_present_and_sane():
    assert V3_COEF, "nba-v3 coefficients must be frozen in minutes.V3_COEF"
    # a steady 30-minute starter with no news projects close to 30
    f = {"ew3": 30.0, "last1": 30.0, "mean3": 30.0, "mean5": 30.0, "mean10": 30.0, "season_avg": 30.0,
         "prev_avg": 30.0, "n_season": 20, "starter_last": 1.0, "starter_share5": 1.0, "has_report": True}
    assert 27.0 < predict_minutes(f) < 33.0
    # teammates ruled out raise minutes; a big spread lowers a starter's
    assert predict_minutes({**f, "vac": 30.0, "vac_same": 30.0}) > predict_minutes(f)


def test_v3_projection_runs_and_reacts_to_report():
    f = _frame()
    ctx = model.NBAContext(f, cutoff=date(2026, 1, 20))
    w = model.NBA_VERSIONS["nba-v3"]
    base = model.project_nba(ctx, "OKC3", "OKC Player3", "points", "OKC", "DEN", event_date=date(2026, 1, 21), w=w,
                             availability={})
    out = model.project_nba(ctx, "OKC3", "OKC Player3", "points", "OKC", "DEN", event_date=date(2026, 1, 21), w=w,
                            availability={"OKC0": "Out", "OKC1": "Out"})
    assert base.projection is not None and out.projection > base.projection
    assert out.inputs["minutes_v3"]["vac"] > 30


# ── injury report parsing ───────────────────────────────────────────────────

def _w(text, x, top):
    return {"text": text, "x0": float(x), "top": float(top)}


HEADER = [_w("Game", 23, 107), _w("Date", 53, 107), _w("Game", 119, 107), _w("Time", 149, 107),
          _w("Matchup", 200, 107), _w("Team", 264, 107), _w("Player", 425, 107), _w("Name", 457, 107),
          _w("Current", 585, 107), _w("Status", 624, 107), _w("Reason", 666, 107)]


def test_rows_from_words_carries_game_and_team_down():
    page = HEADER + [
        _w("Injury", 289, 45), _w("Report:", 355, 45),
        _w("01/15/2026", 24, 129), _w("07:00", 120, 129), _w("(ET)", 146, 129), _w("PHX@DET", 201, 129),
        _w("Phoenix", 265, 129), _w("Suns", 300, 129), _w("Booker,", 426, 129), _w("Devin", 460, 129),
        _w("Out", 587, 129), _w("Injury/Illness", 667, 129),
        _w("Pippen", 426, 151), _w("Jr.,", 455, 151), _w("Scotty", 470, 151), _w("Questionable", 587, 151),
        _w("Detroit", 265, 173), _w("Pistons", 300, 173), _w("Duren,", 426, 173), _w("Jalen", 456, 173),
        _w("Probable", 587, 173),
        _w("07:30", 120, 195), _w("(ET)", 146, 195), _w("LAC@TOR", 201, 195), _w("LA", 265, 195),
        _w("Clippers", 280, 195), _w("NOT", 667, 195), _w("YET", 690, 195), _w("SUBMITTED", 710, 195),
        _w("Page", 400, 580), _w("1", 430, 580), _w("of", 440, 580), _w("2", 450, 580),
    ]
    rows = rows_from_words([page])
    assert [(r.matchup, r.team, r.player, r.status) for r in rows] == [
        ("PHX@DET", "PHX", "Booker, Devin", "Out"),
        ("PHX@DET", "PHX", "Pippen Jr., Scotty", "Questionable"),
        ("PHX@DET", "DET", "Duren, Jalen", "Probable"),
        ("LAC@TOR", "LAC", "", NOT_SUBMITTED),
    ]
    assert all(r.game_date == "01/15/2026" for r in rows)


def test_report_names_and_matching_are_exact():
    assert report_name_key("Pippen Jr., Scotty") == "scotty pippen"
    assert report_name_key("O'Neale, Royce") == "royce oneale"
    assert team_code("LA Clippers") == "LAC" and team_code("Los Angeles Lakers") == "LAL"
    from propmodel.nba.injury_report import ReportRow
    rows = [ReportRow("01/15/2026", "07:00", "PHX@DET", "PHX", "Booker, Devin", "Out", ""),
            ReportRow("01/15/2026", "07:00", "PHX@DET", "PHX", "Bookerr, Devin", "Out", "")]
    m = match_rows(rows, {"PHX": {"devin booker": "3136193"}})
    assert m[0]["player_id"] == "3136193" and m[1]["player_id"] is None


def test_slots_respect_the_pregame_lead():
    tip = datetime(2026, 1, 16, 0, 0, tzinfo=timezone.utc)  # 7:00 PM ET
    s = latest_slot(tip)
    assert (s.hour, s.minute) == (17, 45)          # 7:00 PM - 75 min
    assert slot_filename(s, False) == "Injury-Report_2026-01-15_05_45PM.pdf"
    assert slot_filename(s.replace(minute=0), True) == "Injury-Report_2026-01-15_05PM.pdf"
    slots = list(candidate_slots(tip))
    assert all(sl <= tip - timedelta(minutes=75) for sl, _ in slots)
    assert slots[0] == (s, False)


def test_report_for_tip_checks_the_printed_time(tmp_path):
    """Hourly-era files print a later time than their name (_06PM = 6:30 PM):
    such a file must be skipped when 6:30 PM is inside the pregame lead."""
    from propmodel.nba.injury_report import ReportCache, parse_stamp
    assert parse_stamp("Injury Report: 12/08/25 06:30 PM").hour == 18
    rc = ReportCache(tmp_path, fetch=False)
    for name in ("Injury-Report_2025-12-08_06PM.pdf", "Injury-Report_2025-12-08_05PM.pdf"):
        (tmp_path / name).write_bytes(b"%PDF-1.4 stub")
    stamps = {"Injury-Report_2025-12-08_06PM.pdf": "2025-12-08T18:30:00-05:00",
              "Injury-Report_2025-12-08_05PM.pdf": "2025-12-08T17:30:00-05:00"}
    rc._stamps = stamps
    tip = datetime(2025, 12, 9, 0, 15, tzinfo=timezone.utc)  # 7:15 PM ET -> limit 6:00 PM
    path, st = rc.report_for_tip(tip)
    assert path.name == "Injury-Report_2025-12-08_05PM.pdf" and st.hour == 17
    tip2 = datetime(2025, 12, 9, 0, 45, tzinfo=timezone.utc)  # 7:45 PM ET -> limit 6:30 PM
    assert rc.report_for_tip(tip2)[0].name == "Injury-Report_2025-12-08_06PM.pdf"
