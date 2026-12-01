"""Regression tests for the as-of leakage Muse found (2026-11 V4 audit).

The nflverse stats_player files carry no game dates; the old normalize_weekly
synthesized ``Sep 8 + 7*(week-1)`` (a Tuesday in 2026), so the CLI cutoff
``gameday <= event_date - 1`` admitted the target week's own box score.
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import pandas as pd
import pytest

from propmodel import cli
from propmodel import schedule as S
from propmodel.data_pipeline import normalize_weekly

PID = "00-0000001"


def _weekly(weeks=range(1, 10), bump: dict | None = None) -> pd.DataFrame:
    """stats_player-shaped frame (NO gameday column), two QBs and two WRs."""
    rows = []
    for wk in weeks:
        for pid, name, team, opp, pos in [
            (PID, "Test Passer", "DET", "GB", "QB"), ("00-0000002", "Other Passer", "GB", "DET", "QB"),
            ("00-0000003", "Test Catcher", "DET", "GB", "WR"), ("00-0000004", "Other Catcher", "GB", "DET", "WR"),
        ]:
            r = {"player_id": pid, "player_name": name, "player_display_name": name, "position": pos,
                 "season": 2026, "week": wk, "season_type": "REG", "game_id": f"2026_{wk:02d}_GB_DET",
                 "team": team, "opponent_team": opp,
                 "attempts": 33 + wk % 3 if pos == "QB" else 0, "completions": 22 if pos == "QB" else 0,
                 "passing_yards": 240.0 + 3 * wk if pos == "QB" else 0.0, "passing_tds": 2 if pos == "QB" else 0,
                 "passing_interceptions": 1 if pos == "QB" else 0, "carries": 2, "rushing_yards": 8.0,
                 "rushing_tds": 0, "targets": 8 if pos == "WR" else 0, "receptions": 5 if pos == "WR" else 0,
                 "receiving_yards": 64.0 + wk if pos == "WR" else 0.0, "receiving_tds": 0}
            rows.append(r)
    df = pd.DataFrame(rows)
    for (wk, col), val in (bump or {}).items():
        df.loc[(df.week == wk) & (df.player_id == PID), col] = val
    return df


def _legacy_gameday(season: int, week: int) -> pd.Timestamp:
    return pd.Timestamp(f"{season}-09-08") + pd.Timedelta(days=7 * (week - 1))


def _schedule() -> pd.DataFrame:
    # Real 2026 calendar shape: week 1 Thu Sep 10; Sunday games each week.
    rows = []
    for wk in range(1, 19):
        day = pd.Timestamp("2026-09-13") + pd.Timedelta(days=7 * (wk - 1))
        rows.append({"game_id": f"2026_{wk:02d}_GB_DET", "season": 2026, "week": wk, "game_type": "REG",
                     "gameday": day.strftime("%Y-%m-%d"), "gametime": "13:00", "away_team": "GB",
                     "home_team": "DET"})
    return pd.DataFrame(rows)


@pytest.fixture(autouse=True)
def _no_global_schedule():
    S.set_schedule(None)
    yield
    S.set_schedule(None)


def test_legacy_synthesis_leaked_target_week():
    """Reproduces the bug: week-6 event on Sun 2026-10-18, cutoff 10-17."""
    cutoff = pd.Timestamp("2026-10-17")
    assert _legacy_gameday(2026, 6) <= cutoff          # the old date admitted week 6 itself
    fixed = normalize_weekly(_weekly())
    wk6 = fixed[fixed.week == 6]["gameday"].iloc[0]
    assert wk6 > cutoff and fixed["gameday_source"].eq("conservative").all()


def test_conservative_date_is_end_of_real_week():
    assert S.labor_day(2026) == date(2026, 9, 7) and S.labor_day(2025) == date(2025, 9, 1)
    assert S.week_window(2026, 1) == (date(2026, 9, 8), date(2026, 9, 14))   # Thu Sep 10 inside
    assert S.week_window(2025, 1) == (date(2025, 9, 2), date(2025, 9, 8))    # Thu Sep 4 inside
    # The legacy date for 2025 wk 1 (Mon Sep 8) and 2026 wk 1 (Tue Sep 8) did not
    # track the real week start: the week-number "offset" Muse reported.


def test_schedule_dates_and_legacy_cached_frames_are_redated():
    S.set_schedule(_schedule())
    w = _weekly()
    w["gameday"] = [_legacy_gameday(s, k) for s, k in zip(w.season, w.week)]  # an old cached frame
    out = normalize_weekly(w)
    assert out["gameday_source"].eq("schedule").all()
    assert out[out.week == 6]["gameday"].iloc[0] == pd.Timestamp("2026-10-18")
    assert str(out[out.week == 6]["kickoff_utc"].iloc[0]) == "2026-10-18 17:00:00+00:00"


def test_native_dates_are_kept():
    w = _weekly()
    w["gameday"] = pd.Timestamp("2026-10-01")
    out = normalize_weekly(w)
    assert out["gameday_source"].eq("native").all()


def test_available_before_timestamp_cutoff():
    S.set_schedule(_schedule())
    out = normalize_weekly(_weekly())
    # 2026-10-18 12:00 UTC: week 6 kicks off 17:00 UTC that day -> not usable;
    # week 5 (Oct 11) is.
    m = S.available_before(out, cutoff_ts="2026-10-18T12:00:00Z")
    assert set(out[m].week) == {1, 2, 3, 4, 5}
    # Unknown dates are never admitted.
    tmp = out.copy()
    tmp.loc[tmp.week == 3, "gameday"] = pd.NaT
    assert 3 not in set(tmp[S.available_before(tmp, cutoff_date="2026-12-31")].week)


def _run_cli(tmp_path: Path, frame: pd.DataFrame, as_of: str, version: str, extra=()):
    wpath = tmp_path / "weekly.csv"
    frame.to_csv(wpath, index=False)
    batch = tmp_path / "batch.json"
    batch.write_text(json.dumps([
        {"player": "Test Passer", "stat": "passing_yards", "team": "DET", "opponent": "GB"},
        {"player": "Test Catcher", "stat": "receiving_yards", "team": "DET", "opponent": "GB"},
    ]))
    out = tmp_path / f"out_{version}.json"
    rc = cli.main(["--input", str(batch), "--weekly", str(wpath), "--as-of", as_of, "--no-cache",
                   "--no-schedule-fetch", "--cache-dir", str(tmp_path / "cache"),
                   "--model-version", version, "--output", str(out), *extra])
    assert rc == 0
    return [(r["player"], r["my_projection"]) for r in json.loads(out.read_text())]


@pytest.mark.parametrize("version", ["v3", "v4", "v5"])
def test_target_and_future_stats_cannot_change_pregame_projection(tmp_path: Path, version: str):
    as_of = "2026-10-18"  # week-6 Sunday
    base = _run_cli(tmp_path, _weekly(), as_of, version)
    target = _run_cli(tmp_path, _weekly(bump={(6, "passing_yards"): 999.0, (6, "attempts"): 70}), as_of, version)
    future = _run_cli(tmp_path, _weekly(bump={(8, "passing_yards"): 5.0, (9, "attempts"): 1}), as_of, version)
    assert base == target == future
    # Sanity: an EARLIER game does move it (the test can detect change).
    earlier = _run_cli(tmp_path, _weekly(bump={(5, "passing_yards"): 450.0}), as_of, version)
    assert earlier != base


def test_target_week_excluded_with_real_schedule(tmp_path: Path):
    (tmp_path / "cache" / "meta").mkdir(parents=True)
    S.prepare_schedule(_schedule()).to_pickle(tmp_path / "cache" / "meta" / "schedule_games.pkl")
    a = _run_cli(tmp_path, _weekly(), "2026-10-18", "v4")
    b = _run_cli(tmp_path, _weekly(bump={(6, "passing_yards"): 999.0}), "2026-10-18", "v4")
    assert a == b
