"""V6 data adapters: nflreadpy -> pandas frames, cached as parquet.

No model logic lives here. Every frame is keyed so the feature builder can
stamp an ``available_at`` per row:

- per-game frames (stats, snaps, pbp aggregates) -> the game's kickoff
  (+4 h applied in ``features.py``), from the nflverse schedule;
- ``injuries`` -> no per-row timestamp in the source (verified 2026-12-01);
  the builder applies an explicit policy (see ``V6Config.injury_policy``);
- ``depth_charts`` -> 2025+ carries ``dt`` (true snapshot time); pre-2025 is
  week-level (``season/week/depth_team``) and is treated as an approximation.

``nfl_data_py`` is not used (archived 2025-09-25); ``nflreadpy`` is.
Network is used only when a cached file is missing (``PROPMODEL_NO_NETWORK``
disables it for tests).
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Iterable

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)

DEFAULT_SEASONS = list(range(2016, 2027))


def cache_root(cache_dir: str | Path = "cache") -> Path:
    p = Path(cache_dir) / "v6"
    p.mkdir(parents=True, exist_ok=True)
    return p


def _nfl():
    if os.environ.get("PROPMODEL_NO_NETWORK"):
        raise RuntimeError("network disabled (PROPMODEL_NO_NETWORK)")
    import nflreadpy as nfl  # noqa: PLC0415 — optional heavy dependency
    return nfl


def _cached(path: Path, fetch) -> pd.DataFrame:
    if path.exists():
        return pd.read_parquet(path)
    df = fetch()
    path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(path, index=False)
    return df


def _per_season(name: str, seasons: Iterable[int], cache_dir, fetch_one) -> pd.DataFrame:
    frames = []
    for s in seasons:
        p = cache_root(cache_dir) / name / f"{s}.parquet"
        try:
            df = _cached(p, lambda s=s: fetch_one(s))
        except Exception as e:  # noqa: BLE001 — a missing season is not fatal
            logger.warning("v6 source %s %s unavailable: %s", name, s, e)
            continue
        if len(df):
            frames.append(df)
    return pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()


def player_stats(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    def f(s):
        df = _nfl().load_player_stats([s]).to_pandas()
        return df[df["season_type"] == "REG"] if "season_type" in df.columns else df
    return _per_season("player_stats", seasons, cache_dir, f)


def schedules(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    return _per_season("schedules", seasons, cache_dir,
                       lambda s: _nfl().load_schedules([s]).to_pandas())


def ff_playerids(cache_dir="cache") -> pd.DataFrame:
    return _cached(cache_root(cache_dir) / "ff_playerids.parquet",
                   lambda: _nfl().load_ff_playerids().to_pandas())


def snap_counts(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    """Snap counts with GSIS ids attached (pfr_player_id -> ff_playerids.pfr_id)."""
    raw = _per_season("snap_counts", [s for s in seasons if s >= 2013], cache_dir,
                      lambda s: _nfl().load_snap_counts([s]).to_pandas())
    if raw.empty:
        return raw
    ids = ff_playerids(cache_dir)[["pfr_id", "gsis_id"]].dropna()
    try:
        pl = _cached(cache_root(cache_dir) / "players.parquet",
                     lambda: _nfl().load_players().to_pandas()[["pfr_id", "gsis_id"]])
        ids = pd.concat([ids, pl.dropna()], ignore_index=True)
    except Exception as e:  # noqa: BLE001
        logger.warning("players id map unavailable: %s", e)
    ids = ids.drop_duplicates("pfr_id")
    out = raw.merge(ids, left_on="pfr_player_id", right_on="pfr_id", how="left")
    # Gate (handoff §3): measured on the skill positions the model uses. OL and
    # defence never appear in stats_player and inflate the raw rate (~34 %).
    skill = out[(out["offense_snaps"].fillna(0) > 0) & out["position"].isin(["QB", "RB", "WR", "TE", "FB"])]
    null_rate = float(skill["gsis_id"].isna().mean()) if len(skill) else 0.0
    out.attrs["gsis_null_rate_skill"] = null_rate
    logger.info("snap_counts pfr->gsis null rate (skill positions): %.2f%%", 100 * null_rate)
    if null_rate > 0.02:
        raise RuntimeError(f"snap_counts GSIS join null rate {null_rate:.1%} > 2% gate — fix the id map")
    return out


def injuries(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    return _per_season("injuries", [s for s in seasons if s >= 2009], cache_dir,
                       lambda s: _nfl().load_injuries([s]).to_pandas())


def depth_charts(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    """Unified depth chart: columns season, week (pre-2025) or dt (2025+),
    team, gsis_id, pos, rank, schema ('weekly' | 'timestamped')."""
    def f(s):
        df = _nfl().load_depth_charts([s]).to_pandas()
        if "dt" in df.columns:
            out = pd.DataFrame({"season": s, "week": np.nan, "dt": pd.to_datetime(df["dt"], utc=True),
                                "team": df["team"], "gsis_id": df["gsis_id"],
                                "pos": df["pos_abb"], "rank": pd.to_numeric(df["pos_rank"], errors="coerce"),
                                "schema": "timestamped"})
        else:
            df = df[df.get("formation", "Offense") == "Offense"] if "formation" in df.columns else df
            out = pd.DataFrame({"season": s, "week": pd.to_numeric(df["week"], errors="coerce"),
                                "dt": pd.NaT, "team": df["club_code"], "gsis_id": df["gsis_id"],
                                "pos": df["depth_position"],
                                "rank": pd.to_numeric(df["depth_team"], errors="coerce"),
                                "schema": "weekly"})
        return out[out["gsis_id"].notna()]
    return _per_season("depth_charts", seasons, cache_dir, f)


PBP_COLS = ["game_id", "season", "week", "posteam", "play_type", "wp", "half_seconds_remaining",
            "pass_oe", "game_seconds_remaining", "drive", "rusher_player_id", "yardline_100",
            "rush_attempt", "pass_attempt", "qb_dropback"]


def pbp_aggregates(seasons=DEFAULT_SEASONS, cache_dir="cache") -> tuple[pd.DataFrame, pd.DataFrame]:
    """(team_game, player_game) aggregates from play-by-play.

    team_game: game_id, team, plays, neutral_plays, neutral_pass, pass_oe_neutral_mean,
               sec_per_play, rz_carries, gl_carries
    player_game: game_id, team, player_id (rusher GSIS), rz_carries, gl_carries
    """
    def f(s):
        raw = _nfl().load_pbp([s])
        cols = [c for c in PBP_COLS if c in raw.columns]
        p = raw.select(cols).to_pandas()
        p = p[p["play_type"].isin(["pass", "run"]) & p["posteam"].notna()]
        neutral = p["wp"].between(0.2, 0.8) & (p["half_seconds_remaining"] >= 900)
        p = p.assign(neutral=neutral, is_pass=(p["play_type"] == "pass"),
                     rz=(p["yardline_100"] <= 20) & (p["play_type"] == "run"),
                     gl=(p["yardline_100"] <= 5) & (p["play_type"] == "run"))
        p = p.sort_values(["game_id", "drive", "game_seconds_remaining"], ascending=[True, True, False])
        gap = p.groupby(["game_id", "drive"])["game_seconds_remaining"].diff(-1).abs()
        p["sec_gap"] = gap.where(gap.between(1, 60))
        p["neutral_pass"] = p["is_pass"] & p["neutral"]
        p["pass_oe_n"] = p["pass_oe"].where(p["neutral"])
        tg = p.groupby(["game_id", "posteam"]).agg(
            plays=("play_type", "size"), neutral_plays=("neutral", "sum"),
            neutral_pass=("neutral_pass", "sum"), pass_oe_neutral_mean=("pass_oe_n", "mean"),
            sec_per_play=("sec_gap", "mean"), rz_carries=("rz", "sum"), gl_carries=("gl", "sum"),
        ).reset_index().rename(columns={"posteam": "team"})
        tg["season"] = s
        runs = p[p["play_type"] == "run"]
        pg = runs.groupby(["game_id", "posteam", "rusher_player_id"]).agg(
            rz_carries=("rz", "sum"), gl_carries=("gl", "sum")).reset_index()
        pg = pg.rename(columns={"posteam": "team", "rusher_player_id": "player_id"})
        pg["season"] = s
        return pd.concat([tg.assign(_kind="team"), pg.assign(_kind="player")], ignore_index=True)
    both = _per_season("pbp_agg", seasons, cache_dir, f)
    if both.empty:
        return both, both
    tg = both[both["_kind"] == "team"].drop(columns=["_kind", "player_id"], errors="ignore")
    pg = both[both["_kind"] == "player"][["game_id", "team", "player_id", "rz_carries", "gl_carries", "season"]]
    return tg.reset_index(drop=True), pg.reset_index(drop=True)


def load_all(seasons=DEFAULT_SEASONS, cache_dir="cache") -> dict:
    tg, pg = pbp_aggregates(seasons, cache_dir)
    return {
        "stats": player_stats(seasons, cache_dir), "schedules": schedules(seasons, cache_dir),
        "snaps": snap_counts(seasons, cache_dir), "injuries": injuries(seasons, cache_dir),
        "depth": depth_charts(seasons, cache_dir), "team_pbp": tg, "player_pbp": pg,
    }
