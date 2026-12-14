"""Point-in-time minutes features for every listed player-game (research).

For a game on date d every feature reads only box scores dated < d, the game's
closing spread (known at tip), and the pregame injury report (slot <= tip - 75
min). The ``oracle_*`` columns instead read who actually sat in the game itself
(leaky by construction; only for an upper bound).

    rows = build(frame, games, availability, dates)
"""
from __future__ import annotations

import sys
from collections import defaultdict
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from propmodel.nba.minutes import (  # noqa: E402
    PlayerLog, TeamLog, player_minute_features, teammate_features, status_weight,
)


def build(frame: pd.DataFrame, games: pd.DataFrame, availability: dict | None, dates, oracle: bool = True,
          min_games: int = 5) -> pd.DataFrame:
    frame = frame.sort_values(["game_date", "game_id"], kind="stable").reset_index(drop=True)
    plog = PlayerLog(frame)
    tlog = TeamLog(frame)
    gmeta = games.set_index("game_id").to_dict("index") if games is not None and len(games) else {}
    av_rows = availability["rows"] if availability else pd.DataFrame()
    av_games = availability["games"].set_index("game_id").to_dict("index") if availability else {}
    status_by_game: dict = defaultdict(dict)
    if len(av_rows):
        for gid, pid, st, tw in av_rows[["game_id", "player_id", "status", "two_way"]].itertuples(index=False):
            if pid is not None and isinstance(pid, str):
                status_by_game[str(gid)][pid] = st
    out = []
    for d in dates:
        d = pd.Timestamp(d)
        day = frame[(frame["game_date"] == d) & (pd.to_numeric(frame["season_type"], errors="coerce") == 2)]
        for (gid, team), box in day.groupby(["game_id", "team"]):
            gm = gmeta.get(str(gid), {})
            av = av_games.get(str(gid))
            report = status_by_game.get(str(gid), {}) if av is not None and av.get("file") else None
            side = "home" if gm.get("home") == team else "away"
            submitted = bool(av.get(f"{side}_submitted")) if av is not None and av.get("file") else False
            # oracle: unavailable = listed DNP for a non-coach reason, or not in the box at all
            coach = box["dnp_reason"].fillna("").astype(str).str.upper().str.contains("COACH")
            actual_out = set(box.loc[box["dnp"] & ~coach, "player_id"].astype(str))
            in_box = set(box["player_id"].astype(str))
            roster = tlog.active_roster(team, d, plog)
            for r in box.itertuples(index=False):
                pid = str(r.player_id)
                pf = player_minute_features(plog, pid, d)
                if pf is None or pf["n_played"] < min_games:
                    continue
                row = {
                    "date": d, "game_id": str(gid), "team": team, "opponent": r.opponent, "pid": pid,
                    "name": r.player_name, "pos": plog.pos_before(pid, d), "season": int(r.season),
                    "played": bool((not r.dnp) and (r.minutes or 0) > 0), "minutes": float(r.minutes or 0.0),
                    "dnp_reason": r.dnp_reason, "starter_actual": bool(r.starter),
                    "has_report": report is not None, "team_submitted": submitted,
                    "own_status": (report or {}).get(pid, "") if report is not None else None,
                }
                row.update(pf)
                # schedule: rest days for the team (box scores < d)
                row["team_b2b"] = tlog.played_on(team, d - timedelta(days=1))
                row["opp_b2b"] = tlog.played_on(r.opponent, d - timedelta(days=1))
                spread = gm.get("spread")
                row["spread"] = float(spread) if spread is not None and not pd.isna(spread) else np.nan
                fav = gm.get("favorite")
                row["is_fav"] = (fav == team) if fav else np.nan
                row["total"] = gm.get("total") if gm.get("total") is not None else np.nan
                # teammates: pregame report
                if report is not None:
                    tf = teammate_features(plog, tlog, team, pid, row["pos"], d, roster,
                                           lambda j: status_weight(report.get(j, "")))
                    row.update({f"rep_{k}": v for k, v in tf.items()})
                if oracle:
                    tf = teammate_features(plog, tlog, team, pid, row["pos"], d, roster,
                                           lambda j: 1.0 if j in actual_out or j not in in_box else 0.0)
                    row.update({f"orc_{k}": v for k, v in tf.items()})
                out.append(row)
    return pd.DataFrame(out)
