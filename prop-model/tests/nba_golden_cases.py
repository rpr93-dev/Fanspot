"""Deterministic NBA projection cases for the v1/v2 byte-identity test.

``golden(model, fetcher, game_script)`` projects every case with the given
modules and returns {case key: sha256 prefix of the canonical projection JSON}
(every field of FullProjection, floats via repr). The fixture
``fixtures/nba_v1_v2_golden.json`` was generated from the pre-v3 engine
(main @ 181c278) with::

    python tests/nba_golden_cases.py <dir containing that commit's propmodel> > tests/fixtures/nba_v1_v2_golden.json
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import sys
from datetime import date, timedelta

import numpy as np

START = date(2025, 10, 22)
TEAMS = ["OKC", "DEN", "LAL", "BOS"]


def build_rows() -> list[dict]:
    rng = np.random.default_rng(20261214)
    rows = []
    rosters = {t: [(f"{t}{k}", f"{t} Player{k}", "GFC"[k % 3]) for k in range(9)] for t in TEAMS}
    for i in range(70):
        d = START + timedelta(days=2 * i + (i % 3 == 0))
        season = 2026 if i >= 10 else 2025
        if season == 2025:
            d = date(2025, 3, 1) + timedelta(days=2 * i)
        a, b = TEAMS[i % 4], TEAMS[(i + 1 + i // 4) % 4]
        if a == b:
            b = TEAMS[(i + 2) % 4]
        for team, opp in ((a, b), (b, a)):
            for k, (pid, name, pos) in enumerate(rosters[team]):
                base = 34 - 3 * k + (6 if (k == 5 and i > 50) else 0)
                dnp = bool(rng.random() < (0.04 + 0.05 * (k >= 7)))
                reason = ("COACH'S DECISION" if k >= 7 else "LEFT ANKLE SPRAIN") if dnp else None
                m = float(max(3.0, round(base + rng.normal(0, 4), 0)))
                rate = 0.35 + 0.05 * (k % 4)
                rows.append(dict(
                    game_id=f"g{i}", season=season, season_type=2, game_date=d.isoformat(), team=team, opponent=opp,
                    home=team == a, player_id=pid, player_name=name, position=pos, starter=k < 5 or (k == 5 and i > 50),
                    dnp=dnp, dnp_reason=reason, minutes=0.0 if dnp else m,
                    pts=None if dnp else float(rng.poisson(m * rate * 1.4)),
                    reb=None if dnp else float(rng.poisson(m * 0.18)), oreb=None if dnp else float(rng.poisson(m * 0.04)),
                    dreb=None if dnp else float(rng.poisson(m * 0.14)), ast=None if dnp else float(rng.poisson(m * 0.12)),
                    fg3m=None if dnp else float(rng.poisson(m * 0.05)), fg3a=None if dnp else float(rng.poisson(m * 0.13)),
                    fga=None if dnp else float(rng.poisson(m * 0.45)), fta=None if dnp else float(rng.poisson(m * 0.12)),
                    tov=None if dnp else float(rng.poisson(m * 0.05)), stl=None if dnp else 1.0, blk=None if dnp else 0.0,
                ))
    return rows


def _canon(x):
    if dataclasses.is_dataclass(x):
        return {k: _canon(v) for k, v in dataclasses.asdict(x).items()}
    if isinstance(x, dict):
        return {str(k): _canon(v) for k, v in sorted(x.items(), key=lambda kv: str(kv[0]))}
    if isinstance(x, (list, tuple)):
        return [_canon(v) for v in x]
    if isinstance(x, (float, np.floating)):
        return repr(float(x))
    if isinstance(x, (np.integer,)):
        return int(x)
    if isinstance(x, (np.bool_,)):
        return bool(x)
    return x


def golden(model, fetcher, game_script) -> str:
    frame = fetcher.frame_from_rows(build_rows())
    out: dict = {}
    lines = game_script.GameLines(total=228.5, spread=11.5, favorite="OKC")
    for cut_i, ev in ((40, None), (69, None)):
        cutoff = sorted(frame["game_date"].unique())[cut_i]
        cutoff = date.fromisoformat(str(cutoff)[:10])
        ctx = model.NBAContext(frame, cutoff=cutoff)
        event = cutoff + timedelta(days=1)
        for version in ("nba-v1", "nba-v2"):
            w = model.NBA_VERSIONS[version]
            for team in TEAMS:
                opp = "DEN" if team != "DEN" else "OKC"
                for k in range(9):
                    for stat in ("points", "rebounds", "assists", "threes"):
                        for ln in (None, lines):
                            pr = model.project_nba(ctx, f"{team}{k}", f"{team} Player{k}", stat, team, opp,
                                                   lines=ln, event_date=event, w=w)
                            key = f"{version}|{cut_i}|{team}{k}|{stat}|{'lines' if ln else 'nolines'}"
                            blob = json.dumps(_canon(pr), sort_keys=True)
                            out[key] = hashlib.sha256(blob.encode()).hexdigest()[:20]
    return out


if __name__ == "__main__":
    sys.path.insert(0, sys.argv[1])
    from propmodel import game_script
    from propmodel.nba import fetcher, model
    print(json.dumps(golden(model, fetcher, game_script), sort_keys=True, indent=0))
