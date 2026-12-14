"""V6 must refuse targets outside the population its frozen heads were trained
on (models.eligible: position + pregame volume floor). Scoring a QB's rushing
yards with the >= 8-carry RB-shaped model put the median ~20 yd above the line."""
from datetime import datetime, timezone

import pandas as pd
import pytest

from propmodel.v6 import api


class _Boom:
    def predict(self, r):  # pragma: no cover - must never be reached for refused rows
        raise AssertionError("refused target was scored")


@pytest.fixture()
def stub(monkeypatch):
    def run(position, carries_ewm8):
        row = pd.DataFrame([{"player_id": "P1", "_is_target": True, "position": position,
                             "games_in_window": 8, "vol_carries_ewm8": carries_ewm8}])
        monkeypatch.setattr(api, "_find_game", lambda *a, **k: {"game_id": "G", "season": 2026, "week": 15})
        monkeypatch.setattr(api, "cut_frames", lambda f, a: f)
        monkeypatch.setattr(api, "build_table", lambda *a, **k: row)
        monkeypatch.setattr(api, "matrix", lambda t, s, c: t)
        monkeypatch.setattr(api, "add_baselines", lambda m, s: m)
        monkeypatch.setattr(api, "assert_pregame", lambda *a, **k: pd.Timestamp("2026-12-14", tz="UTC"))
        k = datetime(2026, 12, 15, 1, 15, tzinfo=timezone.utc)
        t = api.V6Target("P1", "rushing_yards", "PIT", "JAX", k, k, line=20.5, over_odds=-110, under_odds=-110)
        return api.project_batch([t], frames={"schedules": None}, models={"rushing_yards": _Boom()})[0]
    return run


def test_qb_rushing_below_carry_floor_is_refused(stub):
    assert stub("QB", 3.2)["refused_reason"] == "OUTSIDE_TRAINING_POPULATION: rushing_yards"


def test_low_volume_rb_is_refused(stub):
    assert stub("RB", 5.0)["refused_reason"].startswith("OUTSIDE_TRAINING_POPULATION")


def test_eligible_rb_reaches_the_model(stub):
    with pytest.raises(AssertionError, match="refused target was scored"):
        stub("RB", 14.0)
