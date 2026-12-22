"""Tracker team codes vs nflverse codes at settlement (audit finding 5).

The tracker stores the Rams as LAR, nflverse calls them LA, so no Rams player
ever got an official value. Codes below are the ones each source really uses.
"""
from __future__ import annotations

import pandas as pd
import pytest

from propmodel import tracker as T
from propmodel.schedule import prepare_schedule, set_schedule

KICKOFF = "2026-12-20T21:25:00+00:00"


@pytest.fixture(autouse=True)
def _reset_schedule():
    set_schedule(None)
    yield
    set_schedule(None)


def _cache(tmp_path, nflverse_home, nflverse_away):
    gid = f"2026_15_{nflverse_away}_{nflverse_home}"
    pd.DataFrame([{
        "player_id": f"00-{t}", "player_name": f"{t} Star", "player_display_name": f"{t} Star", "position": "WR",
        "team": t, "opponent_team": o, "season": 2026, "week": 15, "game_id": gid, "gameday": "2026-12-20",
        "passing_yards": 0.0, "rushing_yards": 0.0, "receiving_yards": 71.0, "receptions": 6.0}
        for t, o in ((nflverse_home, nflverse_away), (nflverse_away, nflverse_home))]).to_pickle(tmp_path / "w.pkl")
    (tmp_path / "meta").mkdir()
    prepare_schedule(pd.DataFrame([{
        "game_id": gid, "season": 2026, "week": 15, "game_type": "REG", "gameday": "2026-12-20", "gametime": "16:25",
        "home_team": nflverse_home, "away_team": nflverse_away}])).to_pickle(tmp_path / "meta" / "schedule_games.pkl")
    snaps = tmp_path / "v6" / "snap_counts"
    snaps.mkdir(parents=True)
    pd.DataFrame([{"game_id": gid, "season": 2026, "week": 15, "player": f"{t} Blocker", "team": t,
                   "offense_snaps": 40.0} for t in (nflverse_home, nflverse_away)]).to_parquet(snaps / "2026.parquet")
    return tmp_path


@pytest.mark.parametrize("tracker_teams,nflverse", [
    (("DAL", "LAR"), ("LA", "DAL")), (("ATL", "WAS"), ("WAS", "ATL")), (("HOU", "JAX"), ("HOU", "JAX")),
    (("KC", "LAC"), ("LAC", "KC")), (("DEN", "LV"), ("LV", "DEN")),
    # ESPN and older nflverse spellings of the same clubs
    (("ATL", "WSH"), ("WAS", "ATL")), (("HOU", "JAX"), ("HOU", "JAC"))])
def test_both_teams_get_official_values_and_snaps(tmp_path, tracker_teams, nflverse):
    out = T.official_actuals(_cache(tmp_path, *nflverse), KICKOFF, tracker_teams)
    snaps = out.pop("__participants__")
    assert {k: v for k, v in out.items() if k[1] == "receiving_yards"} == {
        (f"{t} star".lower(), "receiving_yards"): 71.0 for t in nflverse}
    assert snaps == {f"{t} blocker".lower(): True for t in nflverse}


def test_rams_and_chargers_are_not_confused(tmp_path):
    out = T.official_actuals(_cache(tmp_path, "LAC", "KC"), KICKOFF, ("DAL", "LAR"))
    assert not out.pop("__participants__") and not out
