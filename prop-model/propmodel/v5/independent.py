"""V5 independent statistical projection.

The engine is V4's (``propmodel.v4.model.project_v4``); V5 adds, behind
switches:

1. **Adaptive efficiency** (``adaptive_efficiency='changepoint'``). The V4
   efficiency estimate pools 16 games (half-life 10), which reacts slowly to a
   real change (new team, new scheme, injury-limited stretch). V5 tests the
   most recent ``changepoint_recent`` games' per-opportunity rate against the
   older games' with a two-sample z statistic using the league per-opportunity
   noise variance (or p(1-p) for rate stats); above ``changepoint_z`` the
   efficiency half-life drops to ``adaptive_halflife``. A team change drops
   pre-trade games when at least ``min_games`` remain. This is a CUSUM-style
   two-window test (Page 1954), not a fitted change-point model.
2. **Passing diagnostics** — every intermediate of a QB projection is emitted
   so errors can be attributed to attempts vs efficiency vs adjustments.

Everything is a pure function of strictly-prior rows (the CLI cuts the frame
before calling; see propmodel/schedule.available_before).
"""

from __future__ import annotations

import math
from dataclasses import replace

import numpy as np
import pandas as pd

from ..v4.league import STAT_PLAN, LeagueContext, opportunities, successes
from ..v4.model import V4Result, project_v4
from .config import MODEL_VERSION, V5Config

PASSING_STATS = ("passing_yards", "completions", "passing_attempts", "passing_tds", "interceptions")


def changepoint_z(n: np.ndarray, y: np.ndarray, recent: int, noise_var: float | None) -> float | None:
    """z for 'recent per-opportunity rate differs from the older games'."""
    if len(n) < recent + 3:
        return None
    nr, yr = n[-recent:].sum(), y[-recent:].sum()
    no, yo = n[:-recent].sum(), y[:-recent].sum()
    if nr <= 0 or no <= 0:
        return None
    rr, ro = yr / nr, yo / no
    if noise_var is None or noise_var <= 0:
        pbar = (yr + yo) / (nr + no)
        noise_var = max(pbar * (1 - pbar), 1e-6)
    se = math.sqrt(noise_var / nr + noise_var / no)
    return (rr - ro) / se if se > 0 else None


def _team_col(rows: pd.DataFrame) -> str | None:
    for c in ("recent_team", "team"):
        if c in rows.columns:
            return c
    return None


def project_v5(history, rows: pd.DataFrame, ctx: LeagueContext, cfg: V5Config, opponent: str = "",
               implied_total: float | None = None, role_info=None, starter_prior=None, prior=None,
               team_context: dict | None = None) -> V4Result:
    stat_key = history.stat.key
    pos = str(history.position or "").upper()
    eff_cfg = cfg
    adapt: dict = {"mode": cfg.adaptive_efficiency}
    use_rows = rows
    if cfg.adaptive_efficiency == "changepoint" and stat_key in STAT_PLAN and STAT_PLAN[stat_key][2] != "volume" \
            and len(rows) >= cfg.min_games:
        tc = _team_col(rows)
        if cfg.team_change_reset and tc:
            current = str(rows[tc].iloc[-1])
            same = rows[rows[tc].astype(str) == current]
            if len(same) < len(rows) and len(same) >= cfg.min_games:
                use_rows = same
                adapt["team_change"] = True
        n = opportunities(use_rows, stat_key).to_numpy(float)
        y = successes(use_rows, stat_key).to_numpy(float)
        kind = STAT_PLAN[stat_key][2]
        noise = ctx.position(pos).gain_var if kind == "yards" else None
        z = changepoint_z(n, y, cfg.changepoint_recent, noise)
        adapt["z"] = None if z is None else round(z, 3)
        if z is not None and abs(z) >= cfg.changepoint_z:
            eff_cfg = replace(cfg, efficiency_halflife=cfg.adaptive_halflife)
            adapt["shift_detected"] = True

    res = project_v4(history, use_rows, ctx, eff_cfg, opponent=opponent, implied_total=implied_total,
                     role_info=role_info, starter_prior=starter_prior, prior=prior)
    v = dict(res.v4)
    v["model_version"] = MODEL_VERSION
    v["config_hash"] = cfg.config_hash()
    v["adaptive"] = adapt
    if (cfg.qb_role_mixture and stat_key in PASSING_STATS and res.projection.projection is not None
            and team_context and team_context.get("was_team_last_starter") is False
            and not (role_info is not None and role_info.expected_starter is True) and v.get("dist")):
        res, v = _apply_qb_role_mixture(res, v, cfg)
    if stat_key in PASSING_STATS and res.projection.projection is not None:
        v["passing_diagnostics"] = passing_diagnostics(use_rows, v, res, team_context, role_info)
    return V4Result(res.projection, v)


def mixture_pmf(components: list[tuple[float, dict]]) -> dict:
    """Integer-valued mixture of V4 distributions as an explicit PMF."""
    from ..v4 import distributions as D
    k_max = int(max(D.quantile(d, 0.999999) for _, d in components)) + 1
    pmf = [0.0] * (k_max + 1)
    for w, d in components:
        prev = 0.0
        for k in range(k_max + 1):
            c = D.cdf_int(d, k)
            pmf[k] += w * max(c - prev, 0.0)
            prev = c
    return D.pmf_dist(pmf)


def _apply_qb_role_mixture(res: V4Result, v: dict, cfg: V5Config):
    from ..v4 import distributions as D
    from .market import shift_distribution
    start = v["dist"]
    m = D.mean_of(start)
    relief = shift_distribution(start, max(m * cfg.qb_relief_ratio, 0.05))
    if relief.get("kind") in ("mix", "gamma"):
        sd = D.sd_of(start) * max(cfg.qb_relief_ratio, 0.05) ** 0.5
        relief = D.mix_from_moments(max(m * cfg.qb_relief_ratio, 0.05), sd, relief.get("w", 1.0))
    dist = mixture_pmf([(1 - cfg.qb_relief_prob, start), (cfg.qb_relief_prob, relief)])
    fp = res.projection
    q = {pp: D.quantile(dist, pp / 100.0) for pp in (10, 16, 25, 50, 75, 84, 90)}
    fp.projection = D.mean_of(dist)
    fp.baseline = fp.projection
    fp.pred_sd = D.sd_of(dist)
    fp.low, fp.high, fp.p10, fp.p25, fp.p50, fp.p75, fp.p90 = q[16], q[84], q[10], q[25], q[50], q[75], q[90]
    fp.warnings = list(fp.warnings or []) + [
        f"qb_role_mixture: not the team's attempts leader last game — {cfg.qb_relief_prob:.0%} relief-volume "
        "component mixed in (pregame role uncertainty)"]
    v = {**v, "dist": dist, "flags": sorted(set((v.get("flags") or []) + ["role_uncertain", "qb_not_last_starter"])),
         "qb_role_mixture": {"relief_prob": cfg.qb_relief_prob, "relief_ratio": cfg.qb_relief_ratio,
                             "start_mean": round(m, 3)}}
    return V4Result(fp, v), v


def passing_diagnostics(rows: pd.DataFrame, v: dict, res: V4Result, team_context: dict | None,
                        role_info) -> dict:
    """Intermediate components of a QB projection (all pregame)."""
    att = pd.to_numeric(rows.get("attempts"), errors="coerce").fillna(0).to_numpy(float)
    cmp_ = pd.to_numeric(rows.get("completions"), errors="coerce").fillna(0).to_numpy(float)
    yds = pd.to_numeric(rows.get("passing_yards"), errors="coerce").fillna(0).to_numpy(float)

    def ratio(a, b):
        return float(a.sum() / b.sum()) if b.sum() > 0 else None
    d = {
        "projected_attempts": v.get("expected_volume"),
        "attempts_sd": v.get("volume_sd"),
        "historical_completion_pct": ratio(cmp_, att),
        "recent4_completion_pct": ratio(cmp_[-4:], att[-4:]),
        "projected_efficiency": v.get("efficiency"),          # stat-specific per-attempt rate after shrinkage
        "efficiency_prior_league": v.get("efficiency_prior"),
        "efficiency_own_weight": v.get("efficiency_shrink_weight"),
        "historical_ypa_window": ratio(yds, att),
        "recent4_ypa": ratio(yds[-4:], att[-4:]),
        "yards_per_completion": ratio(yds, cmp_),
        "opponent_factor": v.get("opponent_factor"),
        "game_environment_factor": v.get("script_factor"),
        "role_uncertain": "role_uncertain" in (v.get("flags") or []),
        "starts_last8": int((att[-8:] >= 15).sum()),
        "games_in_window": int(len(att)),
        "efficiency_shift_z": (v.get("adaptive") or {}).get("z"),
        "qb_role_mixture": v.get("qb_role_mixture"),
        "final_projection": res.projection.projection,
    }
    if role_info is not None:
        d["pregame_role"] = role_info.role
        d["pregame_status"] = role_info.status
        d["returning_from_absence"] = bool(role_info.returning)
    if team_context:
        d.update({k: team_context.get(k) for k in ("team_plays_per_game", "team_pass_rate",
                                                     "was_team_last_starter", "team_qb_changes_last8")})
    return d


def team_context_for(prior_frame: pd.DataFrame, team: str, player_id: str, n: int = 8) -> dict:
    """Pregame team context from strictly-prior rows: offensive plays proxy
    (team pass attempts + carries per game), pass rate, whether this QB was the
    team's attempts leader in its most recent game, and QB changes in the
    last ``n`` games."""
    tc = "recent_team" if "recent_team" in prior_frame.columns else "team"
    t = prior_frame[prior_frame[tc].astype(str).str.upper() == str(team).upper()]
    if t.empty:
        return {}
    a = pd.to_numeric(t.get("attempts"), errors="coerce").fillna(0)
    c = pd.to_numeric(t.get("carries"), errors="coerce").fillna(0)
    g = t.assign(_a=a, _c=c).groupby(["season", "week"])
    games = g.agg(att=("_a", "sum"), car=("_c", "sum")).sort_index().tail(n)
    leaders = t.assign(_a=a).sort_values("_a").groupby(["season", "week"]).tail(1).set_index(["season", "week"])
    leaders = leaders.loc[leaders.index.isin(games.index)].sort_index()
    ids = leaders["player_id"].astype(str).tolist()
    plays = (games["att"] + games["car"])
    return {
        "team_plays_per_game": float(plays.mean()) if len(plays) else None,
        "team_pass_rate": float(games["att"].sum() / plays.sum()) if plays.sum() > 0 else None,
        "was_team_last_starter": bool(ids and ids[-1] == str(player_id)),
        "team_qb_changes_last8": int(sum(1 for i in range(1, len(ids)) if ids[i] != ids[i - 1])),
    }
