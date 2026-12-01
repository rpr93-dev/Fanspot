"""NFL schedule: real game dates + kickoff timestamps for leakage-safe cutoffs.

Root cause this module fixes (Muse V4 audit, 2026-11): the nflverse
``stats_player`` weekly files carry no game dates, so ``normalize_weekly``
synthesized ``gameday = Sep 8 + 7*(week-1)``. That date falls EARLY in the NFL
week (a Tuesday in 2026, a Monday in 2025) and does not track when week 1
actually started, so the CLI's as-of rule (``gameday <= event_date - 1``)
admitted the target week's own box scores into its "pregame" projection.

Resolution order for a weekly row's date (``gameday_source`` column):

1. ``native``    — the source already carries a real date (nflfastR weekly, ESPN).
2. ``schedule``  — joined from the nflverse schedule (``games.csv``) by
                   ``game_id``, else by (season, week, team).
3. ``conservative`` — no schedule available: the LAST day (Monday) of the
                   real NFL week, computed from Labor Day (week 1 kicks off
                   the Thursday after the first Monday of September). Never
                   earlier than the real game, so a cutoff before the game can
                   never admit it (it may exclude a same-week early game,
                   which is safe).

``kickoff_utc`` (schedule rows only) is ``gameday + gametime`` in US/Eastern,
converted to UTC; used by ``available_before`` for timestamp cutoffs.
"""

from __future__ import annotations

import io
import logging
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pandas as pd

logger = logging.getLogger(__name__)

SCHEDULE_URL = "https://github.com/nflverse/nflverse-data/releases/download/schedules/games.csv"
SCHEDULE_CACHE_NAME = "meta/schedule_games.pkl"
SCHEDULE_TTL_SECONDS = 24 * 3600

# A finished game's box score is usable this long after kickoff (game length
# + data publication margin). Used only with timestamp cutoffs.
STATS_AVAILABLE_AFTER = timedelta(hours=4)

_SCHEDULE: pd.DataFrame | None = None
_SCHEDULE_LOADED_FROM: str | None = None


def labor_day(year: int) -> date:
    d = date(year, 9, 1)
    return d + timedelta(days=(0 - d.weekday()) % 7)


def week_window(season: int, week: int) -> tuple[date, date]:
    """(Tuesday start, Monday end) of NFL regular/post-season week ``week``.

    Week 1 opens the Thursday after Labor Day; its window starts the Tuesday
    before. Postseason weeks follow consecutively except the bye week before
    the Super Bowl (week 22 shifts one extra week).
    """
    start = labor_day(int(season)) + timedelta(days=1)  # Tuesday after Labor Day
    offset = int(week) - 1 + (1 if int(week) >= 22 else 0)
    s = start + timedelta(days=7 * offset)
    return s, s + timedelta(days=6)


def conservative_gameday(season: int, week: int) -> pd.Timestamp:
    return pd.Timestamp(week_window(season, week)[1])


def _eastern_to_utc(day: str, hhmm: str | float | None) -> pd.Timestamp | None:
    try:
        hh, mm = (str(hhmm).split(":") + ["0"])[:2] if isinstance(hhmm, str) and ":" in hhmm else ("13", "0")
        local = datetime.fromisoformat(f"{day}T{int(hh):02d}:{int(mm):02d}:00")
    except (TypeError, ValueError):
        return None
    # US/Eastern without tzdata: EDT (UTC-4) from the 2nd Sunday of March to
    # the 1st Sunday of November, else EST (UTC-5).
    y = local.year
    mar = date(y, 3, 8) + timedelta(days=(6 - date(y, 3, 8).weekday()) % 7)
    nov = date(y, 11, 1) + timedelta(days=(6 - date(y, 11, 1).weekday()) % 7)
    offset = 4 if mar <= local.date() < nov else 5
    return pd.Timestamp(local + timedelta(hours=offset), tz="UTC")


def prepare_schedule(raw: pd.DataFrame) -> pd.DataFrame:
    cols = [c for c in ("game_id", "season", "week", "game_type", "gameday", "gametime", "away_team",
                        "home_team", "away_score", "home_score", "spread_line", "total_line",
                        "away_qb_id", "home_qb_id", "away_qb_name", "home_qb_name",
                        "away_coach", "home_coach") if c in raw.columns]
    s = raw[cols].copy()
    s["gameday"] = pd.to_datetime(s["gameday"], errors="coerce")
    s["kickoff_utc"] = [
        _eastern_to_utc(d.strftime("%Y-%m-%d"), t) if pd.notna(d) else None
        for d, t in zip(s["gameday"], s.get("gametime", pd.Series([None] * len(s))))
    ]
    return s


def set_schedule(schedule: pd.DataFrame | None, source: str = "injected") -> None:
    """Install a prepared schedule (tests, CLI after a fetch)."""
    global _SCHEDULE, _SCHEDULE_LOADED_FROM
    _SCHEDULE = None if schedule is None else prepare_schedule(schedule) if "kickoff_utc" not in schedule.columns else schedule
    _SCHEDULE_LOADED_FROM = source if schedule is not None else None


def get_schedule() -> pd.DataFrame | None:
    return _SCHEDULE


def load_schedule(cache_dir: str | Path = "cache", fetch: bool = True) -> pd.DataFrame | None:
    """Disk-cached schedule (24 h). Network only when ``fetch`` and stale/missing."""
    import os
    if os.environ.get("PROPMODEL_NO_NETWORK"):
        fetch = False
    path = Path(cache_dir) / SCHEDULE_CACHE_NAME
    fresh = path.exists() and (datetime.now().timestamp() - path.stat().st_mtime) < SCHEDULE_TTL_SECONDS
    if path.exists() and (fresh or not fetch):
        try:
            sched = pd.read_pickle(path)
            set_schedule(sched, str(path))
            return sched
        except Exception as e:  # noqa: BLE001
            logger.warning("schedule cache unreadable (%s)", e)
    if not fetch:
        return None
    try:
        import requests
        resp = requests.get(SCHEDULE_URL, timeout=60)
        resp.raise_for_status()
        sched = prepare_schedule(pd.read_csv(io.BytesIO(resp.content)))
        path.parent.mkdir(parents=True, exist_ok=True)
        sched.to_pickle(path)
        set_schedule(sched, SCHEDULE_URL)
        return sched
    except Exception as e:  # noqa: BLE001 — offline: conservative dates still prevent leakage
        logger.warning("schedule fetch failed (%s); using conservative week-end dates", e)
        if path.exists():
            sched = pd.read_pickle(path)
            set_schedule(sched, str(path))
            return sched
        return None


def _is_old_synthetic(gd: pd.Series, season: pd.Series, week: pd.Series) -> pd.Series:
    """Rows whose gameday equals the legacy Sep-8 synthesis (cached frames)."""
    legacy = pd.to_datetime(season.astype(int).astype(str) + "-09-08", errors="coerce") \
        + pd.to_timedelta((week.astype(int) - 1) * 7, unit="D")
    return pd.to_datetime(gd, errors="coerce").dt.normalize() == legacy


def attach_dates(df: pd.DataFrame, schedule: pd.DataFrame | None = None) -> pd.DataFrame:
    """Set real ``gameday`` / ``kickoff_utc`` / ``gameday_source`` on a weekly frame."""
    if not {"season", "week"}.issubset(df.columns):
        return df
    sched = schedule if schedule is not None else _SCHEDULE
    if "gameday_source" in df.columns and df["gameday_source"].notna().all() and (
            sched is None or not (df["gameday_source"] == "conservative").any()):
        return df  # already resolved (normalize_weekly is called on every history fetch)
    out = df.copy()
    season = pd.to_numeric(out["season"], errors="coerce").fillna(1970).astype(int)
    week = pd.to_numeric(out["week"], errors="coerce").fillna(1).astype(int)
    has_native = "gameday" in out.columns and "gameday_source" not in out.columns
    native_ko = None
    if "gameday" in out.columns:
        gd = pd.to_datetime(out["gameday"], errors="coerce", utc=True) if out["gameday"].astype(str).str.contains(r"T\d|Z|\+\d\d:", regex=True).any()             else pd.to_datetime(out["gameday"], errors="coerce")
        if getattr(gd.dt, "tz", None) is not None:
            # Timestamped source (ESPN event dates are UTC): keep the instant as
            # the kickoff and date the game on its US/Eastern calendar day (a
            # Sunday-night game is 00:20 UTC Monday) — approximated as UTC-5.
            native_ko = gd
            gd = (gd - pd.Timedelta(hours=5)).dt.tz_localize(None).dt.normalize()
        out["gameday"] = gd
    if "gameday_source" not in out.columns:
        out["gameday_source"] = pd.Series([None] * len(out), index=out.index, dtype=object)
    else:
        out["gameday_source"] = out["gameday_source"].astype(object)
    if has_native:
        legacy = _is_old_synthetic(out["gameday"], season, week) | out["gameday"].isna()
        out.loc[~legacy, "gameday_source"] = "native"
        out.loc[legacy, "gameday"] = pd.NaT
    elif "gameday" not in out.columns:
        out["gameday"] = pd.NaT
    if "kickoff_utc" not in out.columns:
        out["kickoff_utc"] = native_ko if native_ko is not None else pd.NaT
    need = out["gameday_source"].isna() | out["gameday_source"].isin(["conservative"])

    if sched is not None and need.any():
        by_id = sched.set_index("game_id") if "game_id" in sched.columns else None
        if by_id is not None and "game_id" in out.columns:
            ids = out.loc[need, "game_id"].astype(str)
            hit = ids.isin(by_id.index)
            idx = ids[hit].index
            out.loc[idx, "gameday"] = by_id.loc[ids[hit], "gameday"].values
            out.loc[idx, "kickoff_utc"] = by_id.loc[ids[hit], "kickoff_utc"].values
            out.loc[idx, "gameday_source"] = "schedule"
        need = out["gameday_source"].isna()
        team_col = "recent_team" if "recent_team" in out.columns else ("team" if "team" in out.columns else None)
        if need.any() and team_col:
            long = pd.concat([
                sched.assign(team=sched["home_team"])[["season", "week", "team", "gameday", "kickoff_utc"]],
                sched.assign(team=sched["away_team"])[["season", "week", "team", "gameday", "kickoff_utc"]],
            ]).drop_duplicates(["season", "week", "team"])
            key = pd.MultiIndex.from_frame(long[["season", "week", "team"]].astype({"season": int, "week": int, "team": str}))
            lk = long.set_index(key)
            want = pd.MultiIndex.from_arrays([season[need], week[need], out.loc[need, team_col].astype(str)])
            ok = want.isin(lk.index)
            idx = out.index[need][ok]
            out.loc[idx, "gameday"] = lk.loc[want[ok], "gameday"].values
            out.loc[idx, "kickoff_utc"] = lk.loc[want[ok], "kickoff_utc"].values
            out.loc[idx, "gameday_source"] = "schedule"

    rest = out["gameday_source"].isna()
    if rest.any():
        out.loc[rest, "gameday"] = [conservative_gameday(s, w) for s, w in zip(season[rest], week[rest])]
        out.loc[rest, "gameday_source"] = "conservative"
    out["gameday"] = pd.to_datetime(out["gameday"], errors="coerce")
    out["kickoff_utc"] = pd.to_datetime(out["kickoff_utc"], errors="coerce", utc=True)
    return out


def available_before(frame: pd.DataFrame, cutoff_date=None, cutoff_ts=None) -> pd.Series:
    """Row mask: game whose stats were usable before the cutoff.

    ``cutoff_date`` (inclusive last usable gameday, CLI convention) compares
    calendar dates; ``cutoff_ts`` (UTC timestamp, e.g. a pick's prediction
    time) requires ``kickoff + STATS_AVAILABLE_AFTER <= cutoff_ts`` when the
    kickoff is known, else ``gameday < cutoff_ts`` date. Unknown dates are
    never admitted.
    """
    gd = pd.to_datetime(frame.get("gameday"), errors="coerce")
    mask = gd.notna()
    if cutoff_date is not None:
        mask &= gd.dt.normalize() <= pd.Timestamp(cutoff_date).normalize()
    if cutoff_ts is not None:
        ts = pd.Timestamp(cutoff_ts)
        ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts.tz_convert("UTC")
        ko = pd.to_datetime(frame.get("kickoff_utc"), errors="coerce", utc=True) if "kickoff_utc" in frame.columns else pd.Series(pd.NaT, index=frame.index)
        known = ko.notna()
        by_ko = ko + STATS_AVAILABLE_AFTER <= ts
        by_day = gd.dt.normalize() < ts.tz_convert(None).normalize()
        mask &= (known & by_ko) | (~known & by_day)
    return mask
