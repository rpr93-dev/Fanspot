"""Game table (tip time, teams, closing spread/total) from the cached ESPN events.

Offline: reads ``<cache>/nba/espn_events/<season>/<id>.json`` only.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from propmodel.nba.teams import normalize_nba_team


def load_games(cache: Path, seasons=(2025, 2026, 2027)) -> pd.DataFrame:
    rows = []
    for s in seasons:
        for f in sorted((Path(cache) / "nba" / "espn_events" / str(s)).glob("4*.json")):
            d = json.loads(f.read_text())
            h = d.get("header") or {}
            comp = (h.get("competitions") or [{}])[0]
            teams = {c.get("homeAway"): normalize_nba_team((c.get("team") or {}).get("abbreviation")) for c in comp.get("competitors") or []}
            try:
                tip = datetime.strptime(str(comp.get("date"))[:16], "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            line = d.get("line") or {}
            spread = line.get("spread")
            fav = None
            det = str(line.get("details") or "")
            if det and det.upper() != "EVEN":
                fav = normalize_nba_team(det.split(" ")[0])
            rows.append({
                "game_id": str(h.get("id") or f.stem), "season": s, "season_type": (h.get("season") or {}).get("type"),
                "tip": tip, "home": teams.get("home"), "away": teams.get("away"),
                "spread": abs(float(spread)) if spread is not None else None,
                "total": float(line["overUnder"]) if line.get("overUnder") is not None else None,
                "favorite": fav,
            })
    return pd.DataFrame(rows)
