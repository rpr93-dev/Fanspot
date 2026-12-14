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
Network is used when a cached file is missing, or when a current-season file is
older than ``CURRENT_SEASON_MAX_AGE_S`` (id tables: ``ID_TABLE_MAX_AGE_S``); a failed
refresh keeps the cached copy (``PROPMODEL_NO_NETWORK``
disables it for tests).
"""

from __future__ import annotations

import logging
import os
import time
from datetime import date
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


# Files of a season still in progress (and the id tables, which gain players
# mid-season) go stale; finished seasons never change. Before this TTL the
# current season froze at its first download (2026 player stats stuck at
# week 13 on 2026-12-14).
CURRENT_SEASON_MAX_AGE_S = 12 * 3600
ID_TABLE_MAX_AGE_S = 7 * 24 * 3600


def current_season(today: date | None = None) -> int:
    """NFL season in progress (a season's games run Sep through Feb)."""
    today = today or date.today()
    return today.year if today.month >= 3 else today.year - 1


def _cached(path: Path, fetch, max_age_s: float | None = None) -> pd.DataFrame:
    """Read ``path``; (re)fetch when missing or older than ``max_age_s``.

    A failed refresh falls back to the cached file, so a network outage never
    turns a stale-but-usable season into a missing one. Writes are atomic.
    """
    if path.exists():
        fresh = max_age_s is None or (time.time() - path.stat().st_mtime) < max_age_s
        if fresh:
            return pd.read_parquet(path)
        try:
            df = fetch()
        except Exception as e:  # noqa: BLE001
            logger.warning("v6 source refresh of %s failed, using cached copy: %s", path, e)
            return pd.read_parquet(path)
    else:
        df = fetch()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    df.to_parquet(tmp, index=False)
    os.replace(tmp, path)
    return df


def _per_season(name: str, seasons: Iterable[int], cache_dir, fetch_one) -> pd.DataFrame:
    frames = []
    live = current_season()
    for s in seasons:
        p = cache_root(cache_dir) / name / f"{s}.parquet"
        try:
            df = _cached(p, lambda s=s: fetch_one(s), CURRENT_SEASON_MAX_AGE_S if s >= live else None)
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
    return _cached(cache_root(cache_dir) / "ff_playerids.parquet", max_age_s=ID_TABLE_MAX_AGE_S, fetch=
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
                     lambda: _nfl().load_players().to_pandas()[["pfr_id", "gsis_id"]],
                     max_age_s=ID_TABLE_MAX_AGE_S)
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


PBP_SLIM_COLS = ["game_id", "play_id", "posteam", "defteam", "play_type", "qb_dropback", "weather"]
FTN_FIRST_SEASON = 2022   # FTN charting (CC-BY-SA 4.0) starts in 2022
FTN_AVAILABLE_AFTER_H = 48   # nflverse: charted and published within 48 h of the game


def pbp_slim(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    """Play-level pbp slice (play ids, dropback flag, gamebook weather text)."""
    def f(s):
        raw = _nfl().load_pbp([s])
        p = raw.select([c for c in PBP_SLIM_COLS if c in raw.columns]).to_pandas()
        return p[p["posteam"].notna()]
    return _per_season("pbp_slim", seasons, cache_dir, f)


def ftn_charting(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    return _per_season("ftn_charting", [s for s in seasons if s >= FTN_FIRST_SEASON], cache_dir,
                       lambda s: _nfl().load_ftn_charting([s]).to_pandas())


def _flag(x: pd.Series) -> pd.Series:
    return pd.to_numeric(x.astype("float64") if x.dtype == bool else x, errors="coerce").fillna(0.0) > 0


def ftn_team_games(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    """Per (game_id, team): offensive FTN counts and the defence's blitz counts.

    Columns: game_id, team, ftn_plays, ftn_dropbacks, pa, screen, rpo, motion,
    blitz_faced, def_dropbacks, def_blitz. Rates are formed in the feature
    builder from strictly earlier games only."""
    ss = [s for s in seasons if s >= FTN_FIRST_SEASON]
    ftn = ftn_charting(ss, cache_dir)
    pbp = pbp_slim(ss, cache_dir)
    if ftn.empty or pbp.empty:
        return pd.DataFrame(columns=["game_id", "team"])
    j = pbp.merge(ftn.rename(columns={"nflverse_game_id": "game_id", "nflverse_play_id": "play_id"}),
                  on=["game_id", "play_id"], how="inner")
    j = j[j["play_type"].isin(["pass", "run"])].copy()
    db = _flag(j["qb_dropback"])
    j["db"] = db
    j["pa"] = db & _flag(j["is_play_action"])
    j["screen"] = db & _flag(j["is_screen_pass"])
    j["rpo"] = _flag(j["is_rpo"])
    j["motion"] = _flag(j["is_motion"])
    j["blitz"] = db & (pd.to_numeric(j["n_blitzers"], errors="coerce").fillna(0) > 0)
    off = j.groupby(["game_id", "posteam"]).agg(
        ftn_plays=("db", "size"), ftn_dropbacks=("db", "sum"), pa=("pa", "sum"), screen=("screen", "sum"),
        rpo=("rpo", "sum"), motion=("motion", "sum"), blitz_faced=("blitz", "sum")).reset_index()
    dfn = j.groupby(["game_id", "defteam"]).agg(def_dropbacks=("db", "sum"), def_blitz=("blitz", "sum")).reset_index()
    out = off.rename(columns={"posteam": "team"}).merge(dfn.rename(columns={"defteam": "team"}),
                                                        on=["game_id", "team"], how="outer")
    return out.astype({c: float for c in out.columns if c not in ("game_id", "team")})


_PRECIP = r"rain|snow|shower|drizzle|sleet|flurr|storm|wintry"


def game_weather(seasons=DEFAULT_SEASONS, cache_dir="cache") -> pd.DataFrame:
    """One row per game from the gamebook weather text in pbp: game_id,
    wind_text (mph), temp_text (F), precip (rain/snow words in the sky
    condition). The text is the KICKOFF observation, not a forecast."""
    p = pbp_slim(seasons, cache_dir)
    if p.empty or "weather" not in p.columns:
        return pd.DataFrame(columns=["game_id", "wind_text", "temp_text", "precip"])
    g = p.dropna(subset=["weather"]).drop_duplicates("game_id")[["game_id", "weather"]].copy()
    w = g["weather"].astype(str)
    sky = w.str.split("Temp:", n=1).str[0].str.lower()
    g["precip"] = (sky.str.contains(_PRECIP, regex=True) & ~sky.str.contains(r"no rain|no snow")).astype(float)
    g["wind_text"] = pd.to_numeric(w.str.extract(r"Wind:\s*[A-Za-z/]*\s*(\d+)\s*mph", expand=False), errors="coerce")
    g["temp_text"] = pd.to_numeric(w.str.extract(r"Temp:\s*(-?\d+)", expand=False), errors="coerce")
    return g[["game_id", "wind_text", "temp_text", "precip"]].reset_index(drop=True)


def load_all(seasons=DEFAULT_SEASONS, cache_dir="cache", extras=()) -> dict:
    """``extras`` (from ``V6Config.extra_sources()``; empty by default) adds the
    opt-in frames: "ftn" -> ``ftn_team``, "weather" -> ``game_weather``."""
    tg, pg = pbp_aggregates(seasons, cache_dir)
    out = {
        "stats": player_stats(seasons, cache_dir), "schedules": schedules(seasons, cache_dir),
        "snaps": snap_counts(seasons, cache_dir), "injuries": injuries(seasons, cache_dir),
        "depth": depth_charts(seasons, cache_dir), "team_pbp": tg, "player_pbp": pg,
    }
    if "ftn" in extras:
        out["ftn_team"] = ftn_team_games(seasons, cache_dir)
    if "weather" in extras:
        out["game_weather"] = game_weather(seasons, cache_dir)
    return out
