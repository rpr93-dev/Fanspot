"""V6 point-in-time feature builder (Stage 1).

One builder serves training and live prediction. Every row is a
(player, game); every feature for that row is computed from the player's,
team's or defense's STRICTLY EARLIER games (rolling windows over a series
sorted by kickoff and shifted by one), or from pregame-dated snapshots
(depth chart, injury report) that are admitted only when their
``available_at`` is at or before the row's ``as_of_utc``. An upcoming game
is simply a row with no statistics — it goes through exactly the same code.

Availability stamps (``_avail_*`` columns, UTC):
  rolling game features ... kickoff of the most recent game used + 4 h
  depth (2025+) ............ snapshot ``dt``; (pre-2025) kickoff - ``depth_weekly_lag_hours``
  injuries ................. policy time (kickoff-2h, or Friday 16:00 ET) — the source
                             table has no per-row timestamp (approximation, documented)
  schedule ................. season start (rest/home/tz are published with the schedule)
``assert_pregame`` refuses any row whose stamp is later than ``as_of_utc``
and any feature with no stamp.

Deviations from 03-FEATURE-SPECIFICATION.md (documented in REPORT_V6.md):
- ``route_participation_ewm4`` is the snap-share proxy for ALL rows
  (``route_source_is_proxy=1``): 2023+ participation is published after the
  season, so training on it while serving the proxy would be train/serve skew.
- ``opp_rate_allowed_eb`` keeps V4's per-opportunity rate (EPA rebuild deferred).
- ``vol_*`` / ``*_ewm8`` names denote the EWM half-life in games (spec
  convention); windows are truncated to the spec lookbacks.
"""

from __future__ import annotations

from datetime import datetime, timedelta

import numpy as np
import pandas as pd

from ..schedule import _eastern_to_utc
from .config import INITIAL_FEATURES, V6Config

STATS_AVAILABLE_AFTER = pd.Timedelta(hours=4)

# stat -> (efficiency numerator, opportunity column, positions)
STAT_PLAN = {
    "passing_yards": ("passing_yards", "attempts", ("QB",)),
    "passing_attempts": (None, "attempts", ("QB",)),
    "rushing_yards": ("rushing_yards", "carries", ("RB", "QB")),
    "carries": (None, "carries", ("RB", "QB")),
    "receiving_yards": ("receiving_yards", "targets", ("WR", "TE", "RB")),
    "receptions": ("receptions", "targets", ("WR", "TE", "RB")),
    "targets": (None, "targets", ("WR", "TE", "RB")),
}
TARGET_COL = {"passing_yards": "passing_yards", "passing_attempts": "attempts", "rushing_yards": "rushing_yards",
              "carries": "carries", "receiving_yards": "receiving_yards", "receptions": "receptions",
              "targets": "targets"}
EB_K = {"passing_yards": 80.0, "rushing_yards": 35.0, "receiving_yards": 32.0, "receptions": 72.0}  # v4 DEFAULT_EFF_PRIOR_OPPS
START_PROXY = {"QB": ("attempts", 15.0), "RB": ("carries", 8.0), "WR": ("targets", 3.0), "TE": ("targets", 3.0)}
TEAM_TZ = {  # standard-time UTC offset of each team's home stadium (static)
    **{t: -5 for t in ("BUF", "MIA", "NE", "NYJ", "NYG", "PHI", "WAS", "BAL", "PIT", "CLE", "CIN", "ATL",
                       "CAR", "TB", "JAX", "DET", "IND")},
    **{t: -6 for t in ("CHI", "GB", "MIN", "HOU", "DAL", "KC", "NO", "TEN")},
    **{t: -7 for t in ("DEN", "ARI")},
    **{t: -8 for t in ("LV", "LAC", "LA", "LAR", "SF", "SEA", "OAK", "SD")},
}
INJURY_ORD = {"out": 3, "doubtful": 2, "questionable": 1}
VACATED_MAX_MISSED = 4   # team games the absent teammate has already missed
VACATED_DECAY = 0.85     # per missed game: teammates' own shares absorb the rest
PRACTICE_ORD = {"did not participate in practice": 2, "limited participation in practice": 1,
                "full participation in practice": 0}

FEATURE_GROUPS = {
    "player_roll": ("vol_attempts_ewm8", "vol_targets_ewm8", "vol_carries_ewm8", "vol_sd8", "ess_volume",
                    "games_in_window", "role_starter_prior", "role_returning_from_absence", "role_uncertain",
                    "snap_share_ewm4", "snap_share_sd4", "snap_share_delta4", "snap_missing",
                    "route_participation_ewm4", "route_source_is_proxy", "target_share_ewm8",
                    "air_yards_share_ewm8", "carry_share_ewm8", "rz_carry_share_ewm8", "gl_carry_share_ewm8",
                    "eff_rate_ewm16", "eff_shrink_weight"),
    "team_roll": ("team_plays_ewm8", "team_pass_rate_neutral_ewm8", "team_pass_oe_ewm8",
                  "team_seconds_per_play_ewm8"),
    "opp_roll": ("opp_rate_allowed_eb", "opp_games"),
    "depth": ("depth_rank", "depth_rank_missing", "is_listed_starter"),
    "injury": ("injury_status", "practice_participation", "injury_missing", "target_share_vacated_adj"),
    "schedule": ("rest_days", "rest_diff", "is_home", "tz_diff"),
    # opt-in blocks (config.EXTRA_FEATURES); never built with the switches off
    "carry_vacated": ("carry_share_vacated_adj", "carry_vacated_freed"),
    "ftn": ("team_play_action_rate_ewm8", "team_rpo_rate_ewm8", "team_motion_rate_ewm8", "team_screen_rate_ewm8",
            "team_blitz_faced_rate_ewm8", "opp_def_blitz_rate_ewm8", "ftn_missing"),
    "game_env": ("wind_mph", "temp_f", "is_indoor", "wind_16_25", "wind_25_plus", "precip",
                 "team_implied_total", "team_spread", "game_total"),
}
FTN_AVAILABLE_AFTER = pd.Timedelta(hours=48)   # nflverse: FTN charting published within 48 h
GAME_ENV_POLICY = pd.Timedelta(hours=2)        # closing line / kickoff weather stand in for kickoff-2h
FEATURE_TO_GROUP = {f: g for g, fs in FEATURE_GROUPS.items() for f in fs}


class LeakageError(RuntimeError):
    pass


# ── rolling helpers (strictly prior, NaN-aware, truncated window) ──────────

def _prior_wmean(x: np.ndarray, halflife: float, window: int) -> np.ndarray:
    """out[i] = EWM of x[i-window .. i-1] (most recent weight 1), NaN ignored."""
    n = len(x)
    out = np.full(n, np.nan)
    w = 0.5 ** (np.arange(window)[::-1] / halflife)  # oldest .. newest
    for i in range(1, n):
        lo = max(0, i - window)
        seg = x[lo:i]
        ww = w[window - len(seg):]
        m = ~np.isnan(seg)
        if m.any():
            out[i] = float(np.sum(seg[m] * ww[m]) / np.sum(ww[m]))
    return out


def _prior_ratio(num: np.ndarray, den: np.ndarray, halflife: float, window: int) -> tuple[np.ndarray, np.ndarray]:
    """Weighted ratio-of-sums over prior games: (Σw·num, Σw·den)."""
    n = len(num)
    sn, sd = np.full(n, np.nan), np.full(n, np.nan)
    w = 0.5 ** (np.arange(window)[::-1] / halflife)
    for i in range(1, n):
        lo = max(0, i - window)
        a, b = num[lo:i], den[lo:i]
        ww = w[window - len(a):]
        m = ~(np.isnan(a) | np.isnan(b))
        if m.any():
            sn[i] = float(np.sum(a[m] * ww[m]))
            sd[i] = float(np.sum(b[m] * ww[m]))
    return sn, sd


def _prior_stat(x: np.ndarray, window: int, fn) -> np.ndarray:
    n = len(x)
    out = np.full(n, np.nan)
    for i in range(1, n):
        seg = x[max(0, i - window):i]
        seg = seg[~np.isnan(seg)]
        if len(seg):
            out[i] = fn(seg)
    return out


def _ess(x: np.ndarray, halflife: float, window: int) -> np.ndarray:
    n = len(x)
    out = np.full(n, 0.0)
    w = 0.5 ** (np.arange(window)[::-1] / halflife)
    for i in range(1, n):
        seg = x[max(0, i - window):i]
        ww = w[window - len(seg):][~np.isnan(seg)]
        if len(ww):
            out[i] = float(ww.sum() ** 2 / (ww ** 2).sum())
    return out


# ── schedule ───────────────────────────────────────────────────────────────

def schedule_frame(sched: pd.DataFrame) -> pd.DataFrame:
    s = sched[sched.get("game_type", "REG").astype(str).eq("REG")] if "game_type" in sched.columns else sched
    s = s.drop_duplicates("game_id").copy()
    s["kickoff_utc"] = [
        _eastern_to_utc(str(d)[:10], t) if pd.notna(d) else pd.NaT for d, t in zip(s["gameday"], s["gametime"])
    ]
    s["kickoff_utc"] = pd.to_datetime(s["kickoff_utc"], utc=True)
    return s


def team_games(s: pd.DataFrame) -> pd.DataFrame:
    """One row per (team, game) with opponent, home flag, rest and tz."""
    home = pd.DataFrame({"game_id": s["game_id"], "season": s["season"], "week": s["week"],
                         "team": s["home_team"], "opponent": s["away_team"], "is_home": 1,
                         "rest_days": s.get("home_rest"), "opp_rest": s.get("away_rest"),
                         "kickoff_utc": s["kickoff_utc"], "location": s.get("location")})
    away = pd.DataFrame({"game_id": s["game_id"], "season": s["season"], "week": s["week"],
                         "team": s["away_team"], "opponent": s["home_team"], "is_home": 0,
                         "rest_days": s.get("away_rest"), "opp_rest": s.get("home_rest"),
                         "kickoff_utc": s["kickoff_utc"], "location": s.get("location")})
    tg = pd.concat([home, away], ignore_index=True)
    venue = np.where(tg["is_home"] == 1, tg["team"], tg["opponent"])
    tz_team = tg["team"].map(TEAM_TZ)
    tz_venue = pd.Series(venue).map(TEAM_TZ)
    tg["tz_diff"] = (tz_team - tz_venue).abs().where(tg["location"].astype(str).ne("Neutral"), 0.0).fillna(0.0)
    tg["rest_days"] = pd.to_numeric(tg["rest_days"], errors="coerce").fillna(7.0)
    tg["opp_rest"] = pd.to_numeric(tg["opp_rest"], errors="coerce").fillna(7.0)
    tg["rest_diff"] = tg["rest_days"] - tg["opp_rest"]
    return tg.sort_values(["team", "kickoff_utc"]).reset_index(drop=True)


# ── builder ────────────────────────────────────────────────────────────────

def build_table(frames: dict, cfg: V6Config, targets: pd.DataFrame | None = None) -> pd.DataFrame:
    """Feature table: one row per (player_id, game_id).

    ``targets`` (optional): upcoming rows with player_id, game_id, team,
    as_of_utc (and optionally position). Historical rows get
    ``as_of_utc = kickoff - 2h`` (the training prediction time).
    """
    sched = schedule_frame(frames["schedules"])
    tgames = team_games(sched)
    st = frames["stats"]
    keep = ["player_id", "player_display_name", "position", "season", "week", "game_id", "team",
            "attempts", "completions", "passing_yards", "carries", "rushing_yards", "targets", "receptions",
            "receiving_yards", "receiving_air_yards"]
    st = st[[c for c in keep if c in st.columns]].copy()
    st = st[st["game_id"].isin(set(sched["game_id"])) & st["position"].isin(["QB", "RB", "WR", "TE", "FB"])]
    if targets is not None and len(targets):
        t = targets.copy()
        if "position" not in t.columns:
            last_pos = st.sort_values(["season", "week"]).groupby("player_id")["position"].last()
            t["position"] = t["player_id"].map(last_pos)
        # A target for a game already in the stats frame (backtesting a
        # historical row) keeps its stats and only takes the target's as_of;
        # appending it would delete the game's stats for every later row.
        key = st[["player_id", "game_id"]].astype(str).agg("|".join, axis=1)
        tkey = t[["player_id", "game_id"]].astype(str).agg("|".join, axis=1)
        known = tkey.isin(set(key))
        st = st.assign(_is_target=False)
        if known.any():
            asof_map = dict(zip(tkey[known], pd.to_datetime(t.loc[known, "as_of_utc"], utc=True)))
            st["as_of_utc"] = key.map(asof_map)
            st["_backtest_row"] = key.isin(set(asof_map))
        new = t[~known].copy()
        new["_is_target"] = True
        st = pd.concat([st, new[[c for c in new.columns if c in keep + ["_is_target", "as_of_utc"]]]], ignore_index=True)
    else:
        st["_is_target"] = False
    tgames["_team_prev_kick"] = tgames.groupby("team")["kickoff_utc"].shift(1)
    tgames["_team_game_n"] = tgames.sort_values("kickoff_utc").groupby("team").cumcount()
    st = st.merge(tgames[["game_id", "team", "kickoff_utc", "opponent", "is_home", "rest_days", "rest_diff", "tz_diff",
                          "_team_prev_kick", "_team_game_n"]], on=["game_id", "team"], how="inner")
    if "as_of_utc" not in st.columns:
        st["as_of_utc"] = pd.NaT
    st["as_of_utc"] = pd.to_datetime(st["as_of_utc"], utc=True)
    st["as_of_utc"] = st["as_of_utc"].fillna(st["kickoff_utc"] - pd.Timedelta(hours=2))
    for c in ("attempts", "completions", "passing_yards", "carries", "rushing_yards", "targets", "receptions",
              "receiving_yards", "receiving_air_yards"):
        if c in st.columns:
            st[c] = pd.to_numeric(st[c], errors="coerce")

    # Team totals per game (shares) — from the same stats frame.
    tt = st.groupby(["game_id", "team"])[["targets", "receiving_air_yards", "carries"]].sum(min_count=1)
    tt = tt.rename(columns=lambda c: f"team_{c}").reset_index()
    st = st.merge(tt, on=["game_id", "team"], how="left")

    # Snaps (GSIS-joined), rz/gl carries (pbp).
    sn = frames.get("snaps")
    if sn is not None and len(sn):
        s2 = sn.dropna(subset=["gsis_id"])[["game_id", "gsis_id", "offense_pct"]].drop_duplicates(["game_id", "gsis_id"])
        st = st.merge(s2.rename(columns={"gsis_id": "player_id", "offense_pct": "_snap_share"}),
                      on=["game_id", "player_id"], how="left")
    else:
        st["_snap_share"] = np.nan
    pp = frames.get("player_pbp")
    if pp is not None and len(pp):
        st = st.merge(pp[["game_id", "player_id", "rz_carries", "gl_carries"]].drop_duplicates(["game_id", "player_id"]),
                      on=["game_id", "player_id"], how="left")
    else:
        st["rz_carries"] = st["gl_carries"] = np.nan
    tp = frames.get("team_pbp")
    if tp is not None and len(tp):
        st = st.merge(tp[["game_id", "team", "rz_carries", "gl_carries"]].rename(
            columns={"rz_carries": "team_rz", "gl_carries": "team_gl"}), on=["game_id", "team"], how="left")
    else:
        st["team_rz"] = st["team_gl"] = np.nan
    played = ~st["_is_target"]
    st.loc[played, "rz_carries"] = st.loc[played, "rz_carries"].fillna(0.0)
    st.loc[played, "gl_carries"] = st.loc[played, "gl_carries"].fillna(0.0)

    st = st.sort_values(["player_id", "kickoff_utc"]).reset_index(drop=True)
    st = _player_rolling(st, carry_post=cfg.carry_vacated_source != "none")
    st = st.merge(_team_rolling(tgames, tp), on=["game_id", "team"], how="left")
    st = _opponent(st)
    st = _depth(st, frames.get("depth"), cfg)
    st = _injury(st, frames.get("injuries"), cfg)
    st["_avail_schedule"] = pd.to_datetime(st["season"].astype(int).astype(str) + "-03-01", utc=True)
    if cfg.ftn_features:
        st = _ftn(st, tgames, frames.get("ftn_team"))
    if cfg.weather_features or cfg.market_features:
        st = _game_env(st, sched, frames.get("game_weather"), cfg)
    return st


def _player_rolling(st: pd.DataFrame, carry_post: bool = False) -> pd.DataFrame:
    out = []
    for pid, g in st.groupby("player_id", sort=False):
        g = g.copy()
        a = lambda c: g[c].to_numpy(dtype=float) if c in g else np.full(len(g), np.nan)  # noqa: E731
        att, tgt, car = a("attempts"), a("targets"), a("carries")
        pos = str(g["position"].dropna().iloc[-1]) if g["position"].notna().any() else ""
        vol_col = START_PROXY.get(pos, ("targets", 3.0))
        vol = a(vol_col[0])
        g["vol_attempts_ewm8"] = _prior_wmean(att, 8, 8)
        g["vol_targets_ewm8"] = _prior_wmean(tgt, 8, 8)
        g["vol_carries_ewm8"] = _prior_wmean(car, 8, 8)
        g["vol_sd8"] = _prior_stat(vol, 8, lambda s: float(np.std(s, ddof=1)) if len(s) > 1 else np.nan)
        g["ess_volume"] = _ess(vol, 8, 8)
        g["games_in_window"] = _prior_stat(vol, 8, lambda s: float(len(s)))
        starts = np.where(np.isnan(vol), np.nan, (vol >= vol_col[1]).astype(float))
        g["role_starter_prior"] = _prior_stat(starts, 8, np.mean)
        g["role_uncertain"] = ((g["role_starter_prior"] < 0.25) & (g["games_in_window"] >= 3)).astype(float)
        share = a("_snap_share")
        g["snap_share_ewm4"] = _prior_wmean(share, 4, 6)
        g["snap_share_sd4"] = _prior_stat(share, 4, lambda s: float(np.std(s, ddof=1)) if len(s) > 1 else np.nan)
        g["snap_share_delta4"] = _prior_wmean(share, 2, 6) - _prior_wmean(share, 8, 10)
        prev_share = np.concatenate([[np.nan], share[:-1]])
        g["snap_missing"] = np.isnan(prev_share).astype(float)
        g["route_participation_ewm4"] = g["snap_share_ewm4"]
        g["route_source_is_proxy"] = 1.0
        tshare = tgt / np.where(a("team_targets") > 0, a("team_targets"), np.nan)
        g["target_share_ewm8"] = _prior_wmean(tshare, 8, 10)
        # Same EWM but THROUGH this game: what the player's share feature would be
        # at his next game. Only ever read for a LATER game he sits out (_vacated).
        g["_ts_post"] = _prior_wmean(np.append(tshare, np.nan), 8, 10)[1:]
        g["air_yards_share_ewm8"] = _prior_wmean(a("receiving_air_yards") / np.where(np.abs(a("team_receiving_air_yards")) > 0,
                                                                                    a("team_receiving_air_yards"), np.nan), 8, 10)
        cshare = car / np.where(a("team_carries") > 0, a("team_carries"), np.nan)
        g["carry_share_ewm8"] = _prior_wmean(cshare, 8, 10)
        if carry_post:   # opt-in (carry_vacated_source): carry counterpart of _ts_post
            g["_cs_post"] = _prior_wmean(np.append(cshare, np.nan), 8, 10)[1:]
        rz_n, rz_d = _prior_ratio(a("rz_carries"), a("team_rz"), 12, 12)
        gl_n, gl_d = _prior_ratio(a("gl_carries"), a("team_gl"), 12, 12)
        # EB(n=team red-zone carries, k=5) toward a neutral 1/3 share.
        g["rz_carry_share_ewm8"] = (rz_n + 5 * (1 / 3)) / (rz_d + 5)
        g["gl_carry_share_ewm8"] = (gl_n + 5 * (1 / 3)) / (gl_d + 5)
        for stat, (num, den, _) in STAT_PLAN.items():
            if num is None:
                continue
            sn_, sd_ = _prior_ratio(a(num), a(den), 10, 16)
            g[f"_effnum_{stat}"], g[f"_effden_{stat}"] = sn_, sd_
        # Returning from absence: the team played a game since the player's last one.
        g["_prev_kick"] = g["kickoff_utc"].shift(1)
        played = ~g["_is_target"].to_numpy(bool)
        g["_last_played_kick"] = g["kickoff_utc"].where(pd.Series(played, index=g.index)).shift(1).ffill()
        g["_avail_player_roll"] = g["_last_played_kick"] + STATS_AVAILABLE_AFTER
        # Missed the team's previous game (injury / scratch / benching) and is back.
        g["role_returning_from_absence"] = ((g["_last_played_kick"].notna()) & g["_team_prev_kick"].notna()
                                            & (g["_last_played_kick"] < g["_team_prev_kick"])).astype(float)
        out.append(g)
    st = pd.concat(out, ignore_index=True)
    return st


def _team_rolling(tgames: pd.DataFrame, tp: pd.DataFrame | None) -> pd.DataFrame:
    t = tgames[["team", "game_id", "kickoff_utc"]].copy()
    if tp is not None and len(tp):
        t = t.merge(tp[["game_id", "team", "plays", "neutral_plays", "neutral_pass", "pass_oe_neutral_mean",
                        "sec_per_play"]], on=["game_id", "team"], how="left")
    else:
        for c in ("plays", "neutral_plays", "neutral_pass", "pass_oe_neutral_mean", "sec_per_play"):
            t[c] = np.nan
    rows = []
    for team, g in t.sort_values(["team", "kickoff_utc"]).groupby("team", sort=False):
        g = g.copy()
        g["team_plays_ewm8"] = _prior_wmean(g["plays"].to_numpy(float), 8, 8)
        n, d = _prior_ratio(g["neutral_pass"].to_numpy(float), g["neutral_plays"].to_numpy(float), 8, 8)
        g["team_pass_rate_neutral_ewm8"] = n / np.where(d > 0, d, np.nan)
        g["team_pass_oe_ewm8"] = _prior_wmean(g["pass_oe_neutral_mean"].to_numpy(float), 8, 8)
        g["team_seconds_per_play_ewm8"] = _prior_wmean(g["sec_per_play"].to_numpy(float), 8, 8)
        has = g["plays"].notna().to_numpy()
        g["_avail_team_roll"] = g["kickoff_utc"].where(pd.Series(has, index=g.index)).shift(1).ffill() + STATS_AVAILABLE_AFTER
        rows.append(g)
    out = pd.concat(rows, ignore_index=True)
    return out[["game_id", "team", "team_plays_ewm8", "team_pass_rate_neutral_ewm8", "team_pass_oe_ewm8",
                "team_seconds_per_play_ewm8", "_avail_team_roll"]]


def _opponent(st: pd.DataFrame) -> pd.DataFrame:
    """EB per-opportunity rate allowed by the opponent over its prior 8 games,
    ratio to the previous season's league rate (available at season start)."""
    for stat, (num, den, positions) in STAT_PLAN.items():
        if num is None:
            continue
        rows = st[st["position"].isin(positions) & ~st["_is_target"]]
        d = rows.groupby(["opponent", "game_id"]).agg(y=(num, "sum"), n=(den, "sum"),
                                                      kick=("kickoff_utc", "first"), season=("season", "first")).reset_index()
        league = d.groupby("season").apply(lambda x: x["y"].sum() / max(x["n"].sum(), 1), include_groups=False)
        # League rate of the PREVIOUS season only (available at season start).
        # With no previous season the factor is missing — falling back to the
        # same season's rate would include the target game (caught by
        # tests/test_v6_leakage.py).
        prev_mu = {s: league.get(s - 1, np.nan) for s in league.index}
        # Opponent schedule incl. target games (rows with no stats).
        sched_opp = st[["opponent", "game_id", "kickoff_utc", "season"]].drop_duplicates(["opponent", "game_id"])
        d = sched_opp.merge(d[["opponent", "game_id", "y", "n"]], on=["opponent", "game_id"], how="left")
        res = []
        for opp, g in d.sort_values(["opponent", "kickoff_utc"]).groupby("opponent", sort=False):
            g = g.copy()
            sy, _ = _prior_ratio(g["y"].to_numpy(float), np.ones(len(g)), 1e9, 8)
            sn_, _ = _prior_ratio(g["n"].to_numpy(float), np.ones(len(g)), 1e9, 8)
            mu = g["season"].map(prev_mu).astype(float).to_numpy()
            mu = np.where(mu > 0, mu, np.nan)
            k = 250.0
            rate = (sy + k * mu) / (sn_ + k)
            g[f"_opp_rate_{stat}"] = rate / mu
            g[f"_opp_games_{stat}"] = _prior_stat(g["n"].to_numpy(float), 8, lambda s: float(len(s)))
            has = g["n"].notna().to_numpy()
            g[f"_avail_opp_{stat}"] = g["kickoff_utc"].where(pd.Series(has, index=g.index)).shift(1).ffill() + STATS_AVAILABLE_AFTER
            res.append(g[["opponent", "game_id", f"_opp_rate_{stat}", f"_opp_games_{stat}", f"_avail_opp_{stat}"]])
        st = st.merge(pd.concat(res, ignore_index=True), on=["opponent", "game_id"], how="left")
    return st


def _depth(st: pd.DataFrame, depth: pd.DataFrame | None, cfg: V6Config) -> pd.DataFrame:
    st["depth_rank"] = np.nan
    st["_avail_depth"] = pd.Series(pd.NaT, index=st.index, dtype="datetime64[ns, UTC]")
    st["_snap_dt"] = pd.Series(pd.NaT, index=st.index, dtype="datetime64[ns, UTC]")
    if depth is None or depth.empty:
        st["depth_rank_missing"], st["is_listed_starter"] = 1.0, 0.0
        st["_avail_depth"] = st["as_of_utc"]
        return st
    skill = depth[depth["pos"].astype(str).str.upper().str.replace(r"\d", "", regex=True).isin(["QB", "RB", "WR", "TE", "FB", "HB"])]
    wk = skill[skill["schema"] == "weekly"].groupby(["season", "week", "team", "gsis_id"])["rank"].min().reset_index()
    wk = wk.rename(columns={"gsis_id": "player_id", "rank": "_rank_w"})
    st = st.merge(wk, on=["season", "week", "team", "player_id"], how="left")
    lag = pd.Timedelta(hours=cfg.depth_weekly_lag_hours)
    m = st["_rank_w"].notna()
    st.loc[m, "depth_rank"] = st.loc[m, "_rank_w"]
    st.loc[m, "_avail_depth"] = st.loc[m, "kickoff_utc"] - lag
    ts = skill[skill["schema"] == "timestamped"]
    if len(ts):
        NS = "datetime64[ns, UTC]"
        snaps = ts.groupby(["team", "dt", "gsis_id"])["rank"].min().reset_index()
        snaps["dt"] = pd.to_datetime(snaps["dt"], utc=True).astype(NS)
        keys = snaps[["team", "dt"]].drop_duplicates().sort_values("dt")
        q = st[["team", "as_of_utc"]].reset_index()
        q["as_of_utc"] = q["as_of_utc"].astype(NS)
        q = q.sort_values("as_of_utc")
        q = q[q["as_of_utc"].notna()]
        hit = pd.merge_asof(q, keys.rename(columns={"dt": "_snap_dt"}), left_on="as_of_utc", right_on="_snap_dt",
                            by="team", allow_exact_matches=True, direction="backward")
        st["_snap_dt"] = hit.set_index("index")["_snap_dt"].reindex(st.index)
        st["_snap_dt"] = pd.to_datetime(st["_snap_dt"], utc=True).astype(NS)
        st = st.merge(snaps.rename(columns={"dt": "_snap_dt", "gsis_id": "player_id", "rank": "_rank_t"}),
                      on=["team", "_snap_dt", "player_id"], how="left")
        mt = st["_rank_t"].notna()
        st.loc[mt, "depth_rank"] = st.loc[mt, "_rank_t"]
        st.loc[mt, "_avail_depth"] = st.loc[mt, "_snap_dt"]
    st["_avail_depth"] = pd.to_datetime(st["_avail_depth"], utc=True)
    # A weekly chart (pre-2025) that would only be public after as_of is not admitted.
    late = st["_avail_depth"].notna() & (st["_avail_depth"] > st["as_of_utc"])
    st.loc[late, "depth_rank"] = np.nan
    st["depth_rank_missing"] = st["depth_rank"].isna().astype(float)
    st["is_listed_starter"] = (st["depth_rank"] == 1).astype(float)
    st["_avail_depth"] = st["_avail_depth"].where(st["depth_rank"].notna(), st["as_of_utc"])
    return st


def _friday_1600_et(kick: pd.Series) -> pd.Series:
    et = kick - pd.Timedelta(hours=5)
    dow = et.dt.weekday  # Mon=0 .. Fri=4
    back = ((dow - 4) % 7).astype(int)
    fri = (et.dt.normalize() - pd.to_timedelta(back, unit="D")) + pd.Timedelta(hours=16)
    return (fri + pd.Timedelta(hours=5)).dt.tz_convert("UTC") if fri.dt.tz is not None else fri


def _injury(st: pd.DataFrame, inj: pd.DataFrame | None, cfg: V6Config) -> pd.DataFrame:
    st["injury_status"] = 0.0
    st["practice_participation"] = 0.0
    st["injury_missing"] = 1.0
    if cfg.injury_policy == "kickoff_minus_2h":
        rep = st["kickoff_utc"] - pd.Timedelta(hours=2)
    else:
        rep = _friday_1600_et(st["kickoff_utc"])
        rep = rep.where(rep < st["kickoff_utc"], st["kickoff_utc"] - pd.Timedelta(hours=2))
    st["_avail_injury"] = rep
    if inj is not None and len(inj):
        i = inj.copy()
        i["injury_status_v"] = i["report_status"].astype(str).str.lower().map(INJURY_ORD).fillna(0.0)
        i["practice_v"] = i["practice_status"].astype(str).str.lower().map(PRACTICE_ORD).fillna(0.0)
        i = i.sort_values(["season", "week"]).drop_duplicates(["season", "week", "gsis_id"], keep="last")
        st = st.merge(i[["season", "week", "gsis_id", "injury_status_v", "practice_v"]].rename(columns={"gsis_id": "player_id"}),
                      on=["season", "week", "player_id"], how="left")
        usable = st["injury_status_v"].notna() & (st["_avail_injury"] <= st["as_of_utc"])
        st.loc[usable, "injury_status"] = st.loc[usable, "injury_status_v"]
        st.loc[usable, "practice_participation"] = st.loc[usable, "practice_v"]
        st.loc[usable, "injury_missing"] = 0.0
        if cfg.vacated_source == "injury_report":
            st = _vacated(st, i)
            report_known = st["_avail_injury"] <= st["as_of_utc"]
            freed = (st["_vacated"] - st["_self_vacated"]).where(report_known, 0.0).clip(lower=0.0)
            st["target_share_vacated_adj"] = st["target_share_ewm8"] / (1.0 - freed).clip(lower=0.2)
        else:
            # "game_rows": what the frozen models were trained on. It sums over
            # the game's own rows, where an Out player never appears, so it is
            # effectively plain target share. Kept verbatim; see _vacated.
            outs = st[usable & (st["injury_status"] >= 3)]
            vac = outs.groupby(["game_id", "team"])["target_share_ewm8"].sum().rename("_vacated").reset_index()
            st = st.merge(vac, on=["game_id", "team"], how="left")
            st["_vacated"] = st["_vacated"].fillna(0.0)
            self_out = (st["injury_status"] >= 3).astype(float) * st["target_share_ewm8"].fillna(0.0)
            denom = (1.0 - (st["_vacated"] - self_out)).clip(lower=0.2)
            st["target_share_vacated_adj"] = st["target_share_ewm8"] / denom
        if cfg.carry_vacated_source == "injury_report":
            st = _vacated(st, i, share="_cs_post", total="_cvacated", own="_self_cvacated")
            report_known = st["_avail_injury"] <= st["as_of_utc"]
            freed = (st["_cvacated"] - st["_self_cvacated"]).where(report_known, 0.0).clip(lower=0.0)
            st["carry_vacated_freed"] = freed
            st["carry_share_vacated_adj"] = st["carry_share_ewm8"] / (1.0 - freed).clip(lower=0.2)
    else:
        st["target_share_vacated_adj"] = st["target_share_ewm8"]
    if cfg.carry_vacated_source != "none" and "carry_share_vacated_adj" not in st.columns:
        st["carry_vacated_freed"] = 0.0
        st["carry_share_vacated_adj"] = st["carry_share_ewm8"]
    st["_avail_injury"] = st["_avail_injury"].where(st["injury_missing"] == 0, st["as_of_utc"])
    return st


def _vacated(st: pd.DataFrame, i: pd.DataFrame, share: str = "_ts_post", total: str = "_vacated",
             own: str = "_self_vacated") -> pd.DataFrame:
    """Target share freed by teammates this week's report rules Out/Doubtful.

    ``vacated_source="injury_report"`` (opt-in; the frozen models use the legacy
    "game_rows"). A player who is Out has NO stats row for the game, so the
    share has to come from the report joined to his last game played (the legacy
    path sums over rows of the game itself and fires in 0.01 % of rows). The share
    is his EWM through that last game (``_ts_post``, strictly before this
    kickoff). Only recent absences count — at most VACATED_MAX_MISSED team games
    already missed, decayed, because teammates' own shares absorb a long one.
    Adds ``_vacated`` (team total) and ``_self_vacated`` (the row's own part).
    The carry counterpart (``carry_vacated_source``) calls it with
    share="_cs_post", total="_cvacated", own="_self_cvacated".
    """
    played = st.loc[~st["_is_target"].astype(bool) & st[share].notna(),
                    ["player_id", "season", "week", "team", share, "_team_game_n"]]
    outs = i.loc[i["injury_status_v"] >= 2, ["season", "week", "gsis_id"]].rename(columns={"gsis_id": "player_id"})
    outs = outs.dropna().drop_duplicates()
    m = outs.merge(played, on=["player_id", "season"], suffixes=("", "_last"))
    m = m[m["week_last"] < m["week"]].sort_values("week_last").drop_duplicates(["player_id", "season", "week"], keep="last")
    games = st[["game_id", "team", "season", "week", "_team_game_n"]].drop_duplicates(["game_id", "team"])
    m = m.merge(games, on=["team", "season", "week"], suffixes=("_last", ""))
    missed = m["_team_game_n"] - m["_team_game_n_last"] - 1
    m = m[(missed >= 0) & (missed <= VACATED_MAX_MISSED)].copy()
    m[own] = m[share] * VACATED_DECAY ** missed[m.index]
    team = m.groupby(["game_id", "team"])[own].sum().rename(total).reset_index()
    st = st.merge(team, on=["game_id", "team"], how="left")
    st = st.merge(m[["game_id", "player_id", own]], on=["game_id", "player_id"], how="left")
    st[total] = st[total].fillna(0.0)
    st[own] = st[own].fillna(0.0)
    return st


FTN_RATES = (  # feature, numerator, denominator (per team-game FTN counts, sources.ftn_team_games)
    ("team_play_action_rate_ewm8", "pa", "ftn_dropbacks"),
    ("team_screen_rate_ewm8", "screen", "ftn_dropbacks"),
    ("team_rpo_rate_ewm8", "rpo", "ftn_plays"),
    ("team_motion_rate_ewm8", "motion", "ftn_plays"),
    ("team_blitz_faced_rate_ewm8", "blitz_faced", "ftn_dropbacks"),
)


def _ftn(st: pd.DataFrame, tgames: pd.DataFrame, ftn: pd.DataFrame | None) -> pd.DataFrame:
    """Opt-in (``ftn_features``): the team's FTN-charted tendencies and the
    opponent defence's blitz rate, ratio-of-sums over the prior 8 team games
    (half-life 8), strictly earlier games only. FTN starts in 2022, so earlier
    rows are NaN (``ftn_missing`` = 1). Stamp: kickoff of the most recent game
    used + 48 h (nflverse publishes charting within 48 h)."""
    cols = [f for f, _, _ in FTN_RATES]
    t = tgames[["team", "game_id", "kickoff_utc"]].copy()
    need = ["ftn_plays", "ftn_dropbacks", "pa", "screen", "rpo", "motion", "blitz_faced", "def_dropbacks", "def_blitz"]
    if ftn is not None and len(ftn):
        t = t.merge(ftn[["game_id", "team"] + need], on=["game_id", "team"], how="left")
    else:
        for c in need:
            t[c] = np.nan
    rows = []
    for _, g in t.sort_values(["team", "kickoff_utc"]).groupby("team", sort=False):
        g = g.copy()
        for f, num, den in FTN_RATES:
            n, d = _prior_ratio(g[num].to_numpy(float), g[den].to_numpy(float), 8, 8)
            g[f] = n / np.where(d > 0, d, np.nan)
        n, d = _prior_ratio(g["def_blitz"].to_numpy(float), g["def_dropbacks"].to_numpy(float), 8, 8)
        g["_def_blitz_rate"] = n / np.where(d > 0, d, np.nan)
        has = g["ftn_plays"].notna().to_numpy()
        g["_avail_ftn_off"] = g["kickoff_utc"].where(pd.Series(has, index=g.index)).shift(1).ffill() + FTN_AVAILABLE_AFTER
        rows.append(g)
    r = pd.concat(rows, ignore_index=True)
    st = st.merge(r[["game_id", "team", "_avail_ftn_off"] + cols], on=["game_id", "team"], how="left")
    opp = r[["game_id", "team", "_def_blitz_rate", "_avail_ftn_off"]].rename(
        columns={"team": "opponent", "_def_blitz_rate": "opp_def_blitz_rate_ewm8", "_avail_ftn_off": "_avail_ftn_def"})
    st = st.merge(opp, on=["game_id", "opponent"], how="left")
    st["ftn_missing"] = st["team_play_action_rate_ewm8"].isna().astype(float)
    st["_avail_ftn"] = st[["_avail_ftn_off", "_avail_ftn_def"]].max(axis=1)
    return st.drop(columns=["_avail_ftn_off", "_avail_ftn_def"])


def _game_env(st: pd.DataFrame, sched: pd.DataFrame, weather: pd.DataFrame | None, cfg: V6Config) -> pd.DataFrame:
    """Opt-in kickoff environment from the schedule (+ gamebook weather text).

    weather_features: wind (mph; 0 indoors), temperature, indoor flag, Covers'
    wind bins (16-25, 25+), precipitation words. market_features: the team's
    implied total, spread (positive = team favoured) and the game total.

    APPROXIMATION (documented in docs/v6/FEATURES_2026-12.md): historical
    schedules carry the CLOSING line and the OBSERVED kickoff weather; both
    stand in for what was public at kickoff - 2 h (``GAME_ENV_POLICY``). A row
    whose as_of is earlier than that gets NaN rather than a later value. For
    target rows the stamp is as_of: whatever the schedule pull holds then.
    Upcoming games have no observed weather (NaN) — serving the weather block
    needs a forecast source, see the doc.
    """
    s = sched.reindex(columns=["game_id", "roof", "temp", "wind", "spread_line", "total_line"]).copy()
    s = s.rename(columns={"temp": "_s_temp", "wind": "_s_wind"})
    st = st.merge(s, on="game_id", how="left")
    target = st["_is_target"].astype(bool)
    stamp = (st["kickoff_utc"] - GAME_ENV_POLICY).where(~target, st["as_of_utc"])
    late = stamp > st["as_of_utc"]
    names = []
    if cfg.weather_features:
        if weather is not None and len(weather):
            st = st.merge(weather[["game_id", "wind_text", "temp_text", "precip"]], on="game_id", how="left")
        else:
            st["wind_text"] = st["temp_text"] = st["precip"] = np.nan
        indoor = st["roof"].astype(str).str.lower().isin(["dome", "closed"])
        wind = pd.to_numeric(st["_s_wind"], errors="coerce").fillna(st["wind_text"])
        temp = pd.to_numeric(st["_s_temp"], errors="coerce").fillna(st["temp_text"])
        st["is_indoor"] = indoor.astype(float).where(st["roof"].notna())
        st["wind_mph"] = wind.where(~indoor, 0.0)
        st["temp_f"] = temp.where(~indoor, 68.0)
        st["precip"] = st["precip"].where(~indoor, 0.0)
        st["wind_16_25"] = ((st["wind_mph"] >= 16) & (st["wind_mph"] < 25)).astype(float).where(st["wind_mph"].notna())
        st["wind_25_plus"] = (st["wind_mph"] >= 25).astype(float).where(st["wind_mph"].notna())
        st = st.drop(columns=["wind_text", "temp_text"])
        names += ["wind_mph", "temp_f", "is_indoor", "wind_16_25", "wind_25_plus", "precip"]
    if cfg.market_features:
        sp = pd.to_numeric(st["spread_line"], errors="coerce")       # nflverse: positive = home favoured
        tot = pd.to_numeric(st["total_line"], errors="coerce")
        st["team_spread"] = np.where(st["is_home"] == 1, sp, -sp)
        st["game_total"] = tot
        st["team_implied_total"] = (tot + st["team_spread"]) / 2.0
        names += ["team_implied_total", "team_spread", "game_total"]
    st.loc[late, names] = np.nan
    st["_avail_game_env"] = stamp.where(~late, st["as_of_utc"])
    return st.drop(columns=["roof", "_s_temp", "_s_wind", "spread_line", "total_line"])


def matrix(table: pd.DataFrame, stat: str, cfg: V6Config) -> pd.DataFrame:
    """Per-stat feature matrix with the 39 INITIAL_FEATURES names."""
    t = table.copy()
    num, den, _ = STAT_PLAN[stat]
    eff_stat = stat if num is not None else {"passing_attempts": "passing_yards", "carries": "rushing_yards",
                                             "targets": "receiving_yards"}[stat]
    k = EB_K.get(eff_stat, 50.0)
    sn_, sd_ = t[f"_effnum_{eff_stat}"], t[f"_effden_{eff_stat}"]
    # EB prior = PREVIOUS season's league per-opportunity rate at the stat's
    # positions (available at season start). A table-wide rate would include
    # future games (caught by tests/test_v6_leakage.py).
    enum, eden, positions = STAT_PLAN[eff_stat]
    played = t[~t["_is_target"].astype(bool) & t["position"].isin(positions)]
    per = played.groupby("season").apply(lambda x: x[enum].sum() / max(x[eden].sum(), 1e-9), include_groups=False)
    lg = t["season"].map(lambda s: per.get(s - 1, np.nan)).astype(float)
    shrunk = (sn_ + k * lg) / (sd_ + k)
    t["eff_rate_ewm16"] = shrunk.where(lg.notna(), sn_ / sd_.where(sd_ > 0))
    t["eff_shrink_weight"] = sd_ / (sd_ + k)
    t["opp_rate_allowed_eb"] = t[f"_opp_rate_{eff_stat}"]
    t["opp_games"] = t[f"_opp_games_{eff_stat}"]
    t["_avail_opp_roll"] = t[f"_avail_opp_{eff_stat}"]
    return t


def assert_pregame(row: pd.Series | dict, features=None) -> pd.Timestamp:
    """Raise LeakageError when any admitted feature group's stamp is after
    ``as_of_utc`` or missing. Returns the max stamp (audit field)."""
    get = row.get if isinstance(row, dict) else row.get
    as_of = pd.Timestamp(get("as_of_utc"))
    groups = sorted({FEATURE_TO_GROUP[f] for f in (features or INITIAL_FEATURES)})
    latest = pd.Timestamp("1970-01-01", tz="UTC")
    for g in groups:
        col = f"_avail_{'injury' if g == 'carry_vacated' else g}"
        v = get(col)
        if v is None or (isinstance(v, float) and np.isnan(v)) or pd.isna(v):
            if g in ("player_roll", "team_roll", "opp_roll", "ftn"):
                continue  # no prior games at all -> the feature values are NaN (refused by the model)
            raise LeakageError(f"feature group {g}: no available_at stamp")
        v = pd.Timestamp(v)
        if v > as_of:
            raise LeakageError(f"feature group {g}: available_at={v} > as_of={as_of}")
        latest = max(latest, v)
    return latest
