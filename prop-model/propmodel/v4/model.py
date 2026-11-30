"""V4 projection engine: opportunity x efficiency with empirical-Bayes shrinkage
and a stat-appropriate predictive distribution.

    mean   = E[volume] x script_factor  x  E[efficiency] x opponent_factor

- **Volume** (attempts / carries / targets) is the recency-weighted mean of the
  player's own recent games (``volume_games``, ``volume_halflife``); a
  pregame-named starter with a relief-only sample takes the position starter
  prior (``role.expected_opportunities``, shared with V3).
- **Efficiency** (yards per opportunity, catch / completion rate, TD / INT per
  opportunity) is a *ratio of sums* over the longer ``history_games`` window,
  shrunk toward the league per-opportunity rate at the player's position with
  ``eff_prior_opps`` pseudo-opportunities:
  ``(sum w*y + k*mu) / (sum w*n + k)``. Ratio-of-sums weights each game by its
  volume (V3 averaged per-game ratios, so a 1-target 40-yard game counted as
  much as a 10-target game).
- **Opponent** adjusts *efficiency only* (yards allowed per opportunity vs the
  league), shrunk by the opportunities the defense has faced. V3 scaled the
  whole projection by total yards allowed, which mixes the defense's
  efficiency with how often opponents chose to pass/run against it (largely
  game script) and then applied game script again on top.
- **Game script** adjusts *volume only*, with one consistent pass-volume
  weight for QBs and pass-catchers.
- **Uncertainty** is a compound variance,
  ``Var(Y) = E[N] g2 + Var(N) e^2 + E[N]^2 Var(e_hat)``, with the player's
  volume variance shrunk toward the position's pooled CV^2, then a
  per-stat calibration scale. The outcome distribution is a gamma/normal blend for yards,
  NB-thinned-by-binomial for receptions/completions, and negative binomial
  for TDs/INTs/attempts (see :mod:`.distributions`).

Pure function of strictly-prior inputs: callers cut ``rows`` and the league
``ctx`` at the projection cutoff before calling.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from ..data_pipeline import COL_GAMEDAY, COL_SEASON, COL_WEEK, PlayerHistory
from ..model import FullProjection, reliability_score
from ..role import STATUS_OUT, STATUS_QUESTIONABLE, RoleInfo, expected_opportunities
from ..stats import get_stat
from . import distributions as D
from .config import MODEL_VERSION, V4Config
from .league import STAT_PLAN, LeagueContext, opportunities, successes

LEAGUE_AVG_TEAM_TOTAL = 22.0


def player_rows(weekly: pd.DataFrame, player_id: str, n: int,
                cutoff_date=None, before: tuple[int, int] | None = None) -> pd.DataFrame:
    """The player's last ``n`` PLAYED games strictly before the cutoff.

    ``cutoff_date`` is an inclusive last-usable gameday (CLI as-of convention);
    ``before`` is an exclusive (season, week) bound (walk-forward harness).
    """
    rows = weekly[weekly["player_id"].astype(str) == str(player_id)]
    if before is not None:
        s, w = before
        rows = rows[(rows[COL_SEASON] < s) | ((rows[COL_SEASON] == s) & (rows[COL_WEEK] < w))]
    if cutoff_date is not None and COL_GAMEDAY in rows.columns:
        gd = pd.to_datetime(rows[COL_GAMEDAY], errors="coerce")
        rows = rows[gd.isna() | (gd <= pd.Timestamp(cutoff_date))]
    if "games" in rows.columns:
        rows = rows[pd.to_numeric(rows["games"], errors="coerce").fillna(1) >= 1]
    rows = rows.drop_duplicates(subset=[COL_SEASON, COL_WEEK], keep="last")
    return rows.sort_values([COL_SEASON, COL_WEEK], kind="stable").tail(n)


def _decay(n: int, halflife: float) -> np.ndarray:
    """Unnormalized recency weights, most recent game = 1.0."""
    if n <= 0:
        return np.zeros(0)
    age = np.arange(n - 1, -1, -1, dtype=float)
    return 0.5 ** (age / max(halflife, 1e-6))


def _wmean_var(x: np.ndarray, w: np.ndarray) -> tuple[float, float, float]:
    """Weighted mean, unbiased-ish weighted variance and Kish ESS."""
    sw = float(w.sum())
    if sw <= 0 or len(x) == 0:
        return 0.0, 0.0, 0.0
    m = float((w * x).sum() / sw)
    ess = sw * sw / float((w * w).sum())
    v = float((w * (x - m) ** 2).sum() / sw)
    if ess > 1:
        v *= ess / (ess - 1.0)
    return m, max(v, 0.0), ess


def _winsor(x: np.ndarray, mult: float = 3.5) -> np.ndarray:
    if len(x) < 3:
        return x
    med = np.median(x)
    mad = np.median(np.abs(x - med)) or (np.std(x) or 1.0)
    return np.clip(x, med - mult * mad, med + mult * mad)


@dataclass
class V4Result:
    projection: FullProjection
    v4: dict = field(default_factory=dict)


def _refusal(name: str, stat_key: str, reason: str, n: int, cfg: V4Config, flags=None) -> V4Result:
    spec = get_stat(stat_key)
    fp = FullProjection(
        player_name=name, stat=spec, projection=None, baseline=None, pred_sd=None,
        low=None, high=None, p10=None, p25=None, p50=None, p75=None, p90=None,
        confidence="low", confidence_score=0.0, n_games=n, refused_reason=reason,
        warnings=[], reliability_score=0,
    )
    return V4Result(fp, {"model_version": MODEL_VERSION, "config_hash": cfg.config_hash(),
                         "flags": list(flags or []), "dist": None})


def project_v4(
    history: PlayerHistory,
    rows: pd.DataFrame,
    ctx: LeagueContext,
    cfg: V4Config,
    opponent: str = "",
    implied_total: float | None = None,
    role_info: RoleInfo | None = None,
    starter_prior: float | None = None,
    prior: float | None = None,
) -> V4Result:
    stat_key = history.stat.key
    spec = history.stat
    name = history.player_name
    pos = str(history.position or "").upper()
    if stat_key not in STAT_PLAN:
        return _refusal(name, stat_key, f"UNSUPPORTED_MARKET_V4: {stat_key}", 0, cfg)
    _, _, kind = STAT_PLAN[stat_key]
    flags: list[str] = []
    warnings: list[str] = []
    for f in history.flags:
        if f.code == "STALE_DATA_WINDOW":
            flags.append("stale_data")
            warnings.append(f"{f.code}: {f.message}")

    if role_info is not None and role_info.status == STATUS_OUT:
        return _refusal(name, stat_key,
                        "AVAILABILITY_OUT: pregame availability marks this player out — no projection",
                        len(rows), cfg)

    G = len(rows)
    pctx = ctx.position(pos)
    if G == 0 and prior is None:
        return _refusal(name, stat_key, "NO_HISTORY_V4: no played games before the cutoff", 0, cfg)

    if G < cfg.min_games_playable:
        flags.append("thin_history")

    n_all = opportunities(rows, stat_key).to_numpy(dtype=float) if G else np.zeros(0)
    y_all = successes(rows, stat_key).to_numpy(dtype=float) if G else np.zeros(0)
    if cfg.winsorize and G:
        n_all, y_all = _winsor(n_all), _winsor(y_all)

    # Thin history with an explicit prior line: wide prior-centred distribution.
    if G < cfg.min_games and prior is not None:
        mean = max(float(prior), 0.1)
        dist = _dist_from_moments(kind, stat_key, mean, (0.6 * mean) ** 2, None, None, cfg)
        return _finish(history, name, spec, stat_key, dist, mean, G, 0.0, flags + ["prior_fallback"],
                       warnings + ["prior_fallback: thin history — projection is the supplied prior"],
                       cfg, {"source": "prior"}, role_info)
    if G < cfg.min_games:
        return _refusal(name, stat_key, f"INSUFFICIENT_HISTORY_V4: {G} played games (< {cfg.min_games})",
                        G, cfg, flags)

    # ── volume ──────────────────────────────────────────────────────────
    nv = n_all[-cfg.volume_games:]
    wv = _decay(len(nv), cfg.volume_halflife)
    vol, vol_var_own, ess_v = _wmean_var(nv, wv)
    cv2 = pctx.vol_cv2 if pctx.vol_cv2 is not None else 0.15
    pooled_var = cv2 * vol * vol
    vol_var = (ess_v * vol_var_own + 4.0 * pooled_var) / (ess_v + 4.0) if ess_v > 0 else pooled_var
    vol_source = "history"

    if cfg.use_role and role_info is not None and spec.opportunity_columns and kind != "rate_count" or \
            (cfg.use_role and role_info is not None and stat_key in ("passing_tds", "interceptions")):
        try:
            exp = expected_opportunities(history, role_info, spec, starter_prior=starter_prior)
        except Exception:  # noqa: BLE001 — role layer is advisory
            exp = None
        if exp is not None and exp.source == "role_starter_prior" and exp.value:
            vol = float(exp.value)
            vol_var = max(vol_var, cv2 * vol * vol) * 1.5
            vol_source = "role_starter_prior"
            warnings.append(exp.note or "backup_to_starter: starter volume prior")
        if role_info.uncertain:
            vol_var *= 1.5625
            flags.append("role_uncertain")
    if role_info is not None and role_info.status == STATUS_QUESTIONABLE:
        vol_var *= cfg.questionable_var_mult
        flags.append("availability_doubtful")

    # Relief-only sample (no start-proxy games) is a role problem, not noise.
    first_col = STAT_PLAN[stat_key][0][0]
    proxy = {"attempts": 15.0, "carries": 8.0, "targets": 3.0}.get(first_col)
    if proxy is not None and stat_key not in ("tds",) and vol_source == "history":
        if G >= 3 and int((nv >= proxy).sum()) < 2:
            flags.append("role_uncertain")
            vol_var *= 2.25
            warnings.append("relief_duty_history: sample is backup/mop-up volume")

    # ── game script on volume ───────────────────────────────────────────
    f_script = 1.0
    if cfg.use_game_script and implied_total is not None and implied_total > 0:
        w_s = float(cfg.script_weight.get(stat_key, 0.0))
        lo, hi = cfg.script_factor_bounds
        f_script = min(hi, max(lo, 1.0 + w_s * (implied_total / LEAGUE_AVG_TEAM_TOTAL - 1.0)))

    # ── efficiency ──────────────────────────────────────────────────────
    eff = eff_prior = None
    eff_var = 0.0
    shrink_w = None
    f_opp = 1.0
    if kind != "volume":
        we = _decay(G, cfg.efficiency_halflife)
        s_n = float((we * n_all).sum())
        s_y = float((we * y_all).sum())
        eff_prior = pctx.rate
        k = float(cfg.eff_prior_opps.get(f"{stat_key}:{pos}", cfg.eff_prior_opps.get(stat_key, 0.0)))             if cfg.use_efficiency_shrinkage else 0.0
        if eff_prior is None:
            k = 0.0
        denom = s_n + k
        if denom <= 0:
            return _refusal(name, stat_key, "NO_OPPORTUNITIES_V4: zero recorded opportunities", G, cfg, flags)
        eff = (s_y + k * (eff_prior or 0.0)) / denom
        shrink_w = s_n / denom
        g2 = pctx.gain_var
        if g2 is None:
            g2 = float(np.mean((y_all - n_all * eff) ** 2 / np.maximum(n_all, 1.0)))
        eff_var = g2 / denom

        d = ctx.defense.get(str(opponent or "").upper())
        if cfg.use_opponent and d is not None and ctx.league_def_rate:
            sh = d.opps / (d.opps + cfg.opp_prior_opps)
            lo, hi = cfg.opp_factor_bounds
            f_opp = min(hi, max(lo, 1.0 + cfg.opponent_weight * sh * (d.rate / ctx.league_def_rate - 1.0)))

    if not cfg.use_decomposition or stat_key in cfg.no_decomposition_stats:
        # Ablation: recency-weighted per-game mean of the stat itself.
        yv = y_all[-cfg.volume_games:]
        m0, v0, e0 = _wmean_var(yv, _decay(len(yv), cfg.volume_halflife))
        mean = max(m0 * f_script * f_opp, 0.05)
        var = v0 * (1.0 + 1.0 / max(e0, 1.0))
        dist = _dist_from_moments(kind, stat_key, mean, var, None, None, cfg)
        return _finish(history, name, spec, stat_key, dist, mean, G, e0, flags, warnings, cfg,
                       {"source": "per_game_mean", "opponent_factor": f_opp, "script_factor": f_script},
                       role_info)

    n_mean = vol * f_script
    n_var = vol_var * f_script * f_script
    if kind == "volume":
        mean = n_mean
        var = n_var + n_var / max(ess_v, 1.0)
        dist = _dist_from_moments(kind, stat_key, mean, var, None, None, cfg)
    elif kind == "yards":
        e = eff * f_opp
        g2 = eff_var * denom  # per-opportunity gain variance (league, or own fallback)
        mean = n_mean * e
        var = n_mean * g2 + n_var * e * e + n_mean * n_mean * eff_var + n_var * eff_var
        dist = _dist_from_moments(kind, stat_key, mean, var, None, None, cfg)
    elif kind == "thinned":
        p = min(0.98, max(0.02, eff * f_opp))
        mean = n_mean * p
        var = None
        dist = _dist_from_moments(kind, stat_key, mean, None, (n_mean, n_var + n_var / max(ess_v, 1.0)), p, cfg)
    else:  # rate_count
        r = eff * f_opp
        lam = n_mean * r
        rel = (n_var / max(n_mean * n_mean, 1e-9)) + (eff_var / max(eff * eff, 1e-12))
        mean = lam
        var = lam + lam * lam * rel
        dist = _dist_from_moments(kind, stat_key, mean, var, None, None, cfg)

    info = {
        "source": vol_source,
        "expected_volume": n_mean,
        "volume_sd": math.sqrt(max(n_var, 0.0)),
        "efficiency": eff,
        "efficiency_prior": eff_prior,
        "efficiency_shrink_weight": shrink_w,
        "opponent_factor": f_opp,
        "script_factor": f_script,
    }
    return _finish(history, name, spec, stat_key, dist, mean, G, ess_v, flags, warnings, cfg, info, role_info)


def _dist_from_moments(kind: str, stat_key: str, mean: float, var: float | None,
                       trials: tuple[float, float] | None, p: float | None, cfg: V4Config) -> dict:
    scale = float(cfg.sd_scale.get(stat_key, 1.0))
    if kind == "yards":
        return D.mix_from_moments(mean, math.sqrt(max(var, 1e-6)) * scale,
                                  float(cfg.yards_gamma_weight.get(stat_key, 1.0)))
    if kind == "thinned" and trials is not None and p is not None:
        n_mean, n_var = trials
        n_var = max(n_var * scale * scale, 1e-6)
        k_max = int(math.ceil(n_mean + 10.0 * math.sqrt(n_var) + 10))
        return D.pmf_dist(D.thinned_pmf(D.negbin_pmf(n_mean, n_var, k_max), p))
    v = max((var if var is not None else mean) * scale * scale, mean * 0.5 if kind == "volume" else mean)
    k_max = int(math.ceil(mean + 12.0 * math.sqrt(max(v, 1e-6)) + 6))
    return D.pmf_dist(D.negbin_pmf(mean, v, k_max))


def _finish(history, name, spec, stat_key, dist, mean, G, ess, flags, warnings, cfg, info, role_info) -> V4Result:
    flags = sorted(set(f for f in flags if f))
    q = {p: D.quantile(dist, p / 100.0) for p in (10, 16, 25, 50, 75, 84, 90)}
    sd = D.sd_of(dist)
    blocking = [f for f in flags if cfg.rule_on(f)]
    confidence = "low" if blocking or G < cfg.min_games_playable else "medium"
    stale = "stale_data" in flags
    rel = reliability_score(G, True, info.get("opponent_factor") is not None, stale, cfg.min_games,
                            ess=ess, role_stable="role_uncertain" not in flags)
    fp = FullProjection(
        player_name=name, stat=spec,
        projection=float(mean), baseline=float(mean),
        pred_sd=float(sd),
        low=q[16], high=q[84], p10=q[10], p25=q[25], p50=q[50], p75=q[75], p90=q[90],
        confidence=confidence, confidence_score=0.0, n_games=G, effective_sample_size=float(ess or 0.0),
        opponent_factor=round(float(info.get("opponent_factor", 1.0)), 3),
        script_factor=round(float(info.get("script_factor", 1.0)), 3),
        refused_reason=None, note="V4 opportunity x efficiency",
        warnings=warnings, reliability_score=rel,
        expected_volume=info.get("expected_volume"),
        expected_volume_source=info.get("source"),
        role=role_info.to_dict() if role_info is not None else {},
    )
    v4 = {
        "model_version": MODEL_VERSION,
        "config_hash": cfg.config_hash(),
        "dist": dist,
        "flags": flags,
        "blocking_flags": blocking,
        **{k: (round(v, 4) if isinstance(v, float) else v) for k, v in info.items()},
    }
    return V4Result(fp, v4)
