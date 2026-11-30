"""League + defense context for V4, computed only from strictly-prior rows.

Callers pass a weekly frame that has ALREADY been cut to games before the
projection cutoff (``prior_frame``); nothing here looks at the event itself.

Per stat and position V4 needs:

- ``rate``       league per-opportunity rate (ratio of sums: total yards /
                 total attempts). V3's efficiency prior was
                 ``position_mean_per_game / THIS player's median volume`` —
                 a per-game average over every rostered player (backups
                 included) divided by one player's volume, which is not an
                 efficiency at all (it pulled high-volume players' YPA/YPT
                 toward an implausibly low number). V4 uses the real one.
- ``gain_var``   per-opportunity variance of the gain (method of moments on
                 game aggregates: sum (y - n*rate)^2 / sum n). Drives the
                 compound variance Var(Y) = E[N] gain_var + Var(N) rate^2.
- ``vol_cv2``    pooled within-player squared coefficient of variation of
                 per-game volume (how much a player's attempts/targets/carries
                 swing game to game).
- ``touches``    median per-game opportunity count of starter-like rows (used
                 to express the anytime-TD prior in pseudo-games).

Per defense (last ``window`` team games): opportunities faced and the
per-opportunity rate allowed to the stat's positions.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from ..data_pipeline import COL_GAMEDAY, COL_OPPONENT, COL_POSITION, COL_SEASON, COL_WEEK

# stat -> (opportunity column(s), success column(s), plan kind)
#   yards     : volume x yards-per-opportunity, gamma outcome
#   thinned   : volume x success rate, NB volume thinned by binomial
#   rate_count: volume x rare-event rate, negative binomial outcome
#   volume    : the opportunity count itself (pass attempts)
STAT_PLAN: dict[str, tuple[tuple[str, ...], tuple[str, ...], str]] = {
    "passing_yards": (("attempts",), ("passing_yards",), "yards"),
    "rushing_yards": (("carries",), ("rushing_yards",), "yards"),
    "receiving_yards": (("targets",), ("receiving_yards",), "yards"),
    "receptions": (("targets",), ("receptions",), "thinned"),
    "completions": (("attempts",), ("completions",), "thinned"),
    "passing_tds": (("attempts",), ("passing_tds",), "rate_count"),
    "interceptions": (("attempts",), ("passing_interceptions",), "rate_count"),
    "passing_attempts": (("attempts",), ("attempts",), "volume"),
    # Anytime-TD total: touches = pass attempts + carries + targets.
    "tds": (("attempts", "carries", "targets"), ("passing_tds", "rushing_tds", "receiving_tds"), "rate_count"),
}

# Start-proxy volume per opportunity column (same spirit as role.START_PROXY_VOLUME).
_START_PROXY = {"attempts": 15.0, "carries": 8.0, "targets": 3.0}

# League window: rows within this many days before the cutoff.
LEAGUE_WINDOW_DAYS = 420
DEFENSE_WINDOW_GAMES = 8


def _sum_cols(frame: pd.DataFrame, cols: tuple[str, ...]) -> pd.Series:
    out = pd.Series(0.0, index=frame.index)
    for c in cols:
        if c in frame.columns:
            out = out + pd.to_numeric(frame[c], errors="coerce").fillna(0.0)
    return out


def opportunities(frame: pd.DataFrame, stat_key: str) -> pd.Series:
    return _sum_cols(frame, STAT_PLAN[stat_key][0])


def successes(frame: pd.DataFrame, stat_key: str) -> pd.Series:
    return _sum_cols(frame, STAT_PLAN[stat_key][1])


@dataclass
class PositionContext:
    rate: float | None = None
    gain_var: float | None = None
    vol_cv2: float | None = None
    touches: float | None = None
    n_rows: int = 0


@dataclass
class DefenseContext:
    rate: float
    opps: float
    games: int


@dataclass
class LeagueContext:
    stat: str
    by_position: dict[str, PositionContext] = field(default_factory=dict)
    defense: dict[str, DefenseContext] = field(default_factory=dict)
    league_def_rate: float | None = None

    def position(self, pos: str) -> PositionContext:
        pos = str(pos or "").upper()
        if pos in self.by_position:
            return self.by_position[pos]
        return self.by_position.get("_ALL", PositionContext())


def _recent(prior: pd.DataFrame) -> pd.DataFrame:
    if prior.empty or COL_GAMEDAY not in prior.columns:
        return prior
    gd = pd.to_datetime(prior[COL_GAMEDAY], errors="coerce")
    if gd.notna().any():
        return prior[gd >= gd.max() - pd.Timedelta(days=LEAGUE_WINDOW_DAYS)]
    return prior


def _position_context(rows: pd.DataFrame, stat_key: str) -> PositionContext:
    if rows.empty:
        return PositionContext()
    n = opportunities(rows, stat_key)
    y = successes(rows, stat_key)
    used = n > 0
    n, y = n[used], y[used]
    if n.sum() <= 0:
        return PositionContext()
    rate = float(y.sum() / n.sum())
    # Per-opportunity noise around each PLAYER's own rate (talent differences
    # between players are not game-to-game noise and must not inflate it).
    if "player_id" in rows.columns:
        pid = rows.loc[n.index, "player_id"]
        own = (y.groupby(pid).transform("sum") / n.groupby(pid).transform("sum")).fillna(rate)
        cnt = n.groupby(pid).transform("count")
        keep = cnt >= 3
        resid = ((y - n * own) ** 2)[keep]
        dof = float(n[keep].sum())
        gain_var = float(resid.sum() / dof) if dof > 0 else float(((y - n * rate) ** 2).sum() / n.sum())
    else:
        gain_var = float(((y - n * rate) ** 2).sum() / n.sum())
    # Pooled within-player CV^2 of volume over starter-like games.
    first_col = STAT_PLAN[stat_key][0][0]
    proxy = _START_PROXY.get(first_col, 1.0)
    vol = opportunities(rows, stat_key)
    starterish = rows.assign(_vol=vol)[vol >= proxy]
    cv2 = None
    touches = None
    if not starterish.empty and "player_id" in starterish.columns:
        g = starterish.groupby("player_id")["_vol"]
        stats = pd.DataFrame({"m": g.mean(), "v": g.var(ddof=1), "c": g.count()})
        stats = stats[(stats["c"] >= 4) & (stats["m"] > 0)]
        if len(stats):
            cv2 = float(np.average(stats["v"] / stats["m"] ** 2, weights=stats["c"]))
        touches = float(starterish["_vol"].median())
    return PositionContext(rate=rate, gain_var=gain_var, vol_cv2=cv2, touches=touches,
                           n_rows=int(used.sum()))


def build_context(prior_frame: pd.DataFrame, stat_key: str, positions: tuple[str, ...]) -> LeagueContext:
    """League + defense context from strictly-prior rows."""
    ctx = LeagueContext(stat=stat_key)
    if prior_frame is None or prior_frame.empty or stat_key not in STAT_PLAN:
        return ctx
    rows = _recent(prior_frame)
    if COL_POSITION in rows.columns:
        rows = rows[rows[COL_POSITION].astype(str).str.upper().isin(positions)]
    if "games" in rows.columns:
        rows = rows[pd.to_numeric(rows["games"], errors="coerce").fillna(1) >= 1]
    if rows.empty:
        return ctx
    for pos in positions:
        ctx.by_position[pos] = _position_context(
            rows[rows[COL_POSITION].astype(str).str.upper() == pos], stat_key)
    ctx.by_position["_ALL"] = _position_context(rows, stat_key)

    # Defense table: per (defense, season, week) totals allowed, last N games.
    if COL_OPPONENT in rows.columns:
        tw = pd.DataFrame({
            "team": rows[COL_OPPONENT].astype(str).str.upper(),
            "season": rows[COL_SEASON], "week": rows[COL_WEEK],
            "n": opportunities(rows, stat_key), "y": successes(rows, stat_key),
        })
        tw = tw.groupby(["team", "season", "week"], as_index=False)[["n", "y"]].sum()
        tw = tw.sort_values(["season", "week"], kind="stable")
        recent = tw.groupby("team", sort=False).tail(DEFENSE_WINDOW_GAMES)
        if recent["n"].sum() > 0:
            ctx.league_def_rate = float(recent["y"].sum() / recent["n"].sum())
        agg = recent.groupby("team").agg(n=("n", "sum"), y=("y", "sum"), g=("n", "count"))
        for team, r in agg.iterrows():
            if r["n"] > 0:
                ctx.defense[str(team)] = DefenseContext(rate=float(r["y"] / r["n"]),
                                                        opps=float(r["n"]), games=int(r["g"]))
    return ctx
