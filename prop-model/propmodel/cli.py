"""STAGE 6 — CLI: run the pipeline end-to-end, cron-safe.

Examples
--------
    # Single player:
    python -m propmodel.cli --player "C.J. Stroud" --stat passing_yards --team HOU --opponent LV

    # Batch from a JSON file, offline weekly data, static lines, JSON output:
    python -m propmodel.cli --input batch.json --weekly weekly.csv --lines-json lines.json --output out.json

    # Batch input format:
    #   [{"player": "C.J. Stroud", "stat": "passing_yards", "team": "HOU", "opponent": "LV"},
    #    {"player": "Nico Collins", "stat": "receiving_yards", "team": "HOU", "opponent": "LV"}]

Exits 0 on success, 1 on a hard failure (e.g. weekly data can't load), 2 on
bad arguments. Individual players who can't be projected are logged and
returned with ``projection: null`` rather than aborting the batch — so a cron
job notices failures in the log without losing the rest of the run.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from datetime import date, timedelta
from pathlib import Path

import pandas as pd

from .data_pipeline import (
    COL_GAMEDAY,
    COL_POSITION,
    PlayerHistory,
    QualityFlag,
    data_vintage,
    default_seasons,
    fetch_player_history,
    _stat_value,
    normalize_weekly,
    validate_weekly,
    weekly_is_usable,
)
from .game_script import GameLines, OddsApiLineProvider, StaticLineProvider, script_adjustment
from .model import FullProjection, ModelWeights, Projection, position_guard_reason, project
from .opponent import defense_allowed, opponent_factor
from .role import (
    STATUS_OUT,
    RoleInfo,
    expected_opportunities,
    load_depth_chart,
    resolve_role,
    starter_volume_prior,
)
from .output import projections_table, write_table
from .players import normalized_names, resolve_player_id
from .reliability import DiskCache, cached_fetcher, setup_logging
from .stats import StatSpec, get_stat
from .teams import normalize_team_code, team_codes_in_frame

logger = logging.getLogger(__name__)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="NFL/NBA player prop projection pipeline")
    p.add_argument("--sport", choices=["nfl", "nba"], default="nfl", help="league to project (default nfl). nba = ESPN box-score minutes x rate model (propmodel/nba); stats points/rebounds/assists/threes; --seasons are ESPN season years (2026 = 2025-26)")
    p.add_argument("--player", help="player display name (single-run mode)")
    p.add_argument("--stat", help="stat key: passing_yards, rushing_yards, receiving_yards, receptions, tds")
    p.add_argument("--team", help="player's 3-letter team code (e.g. HOU)")
    p.add_argument("--opponent", help="upcoming opponent 3-letter team code (e.g. LV)")
    p.add_argument("--input", help="batch JSON file: list of {player, stat, team, opponent}")
    p.add_argument("--n-games", type=int, default=8, help="recent games to model (default 8)")
    p.add_argument("--seasons", nargs="*", type=int, help="seasons to pull, e.g. 2025 2026")
    p.add_argument("--weekly", help="offline weekly file (csv/pkl/parquet) instead of nfl_data_py")
    p.add_argument("--data-source", choices=["nflverse", "espn"], default="nflverse", help="history source: nflverse (nfl_data_py) or espn (scoreboard+summaries, dashboard-native)")
    p.add_argument("--lines-json", help="static Vegas lines JSON {'HOU': {total, spread, favorite}}")
    p.add_argument("--depth-chart", help="timestamped pregame depth-chart/availability file (JSON list or CSV). Only rows effective on/before --as-of are used.")
    p.add_argument("--weights-json", help="ModelWeights override JSON (halflife, opponent, game_script, min_games)")
    p.add_argument("--preseason", action="store_true", help="scale projections to preseason playing time (starters play a fraction of snaps)")
    p.add_argument("--as-of", help="project an event happening on this date (YYYY-MM-DD): uses only data played strictly before it, so same-week games never leak in. Enables walk-forward evaluation.")
    p.add_argument("--warm-cache", action="store_true", help="load (and cache) the weekly data, then exit — used by server warm-up")
    p.add_argument("--output", help="output path (.json or .csv); default: JSON to stdout")
    p.add_argument("--cache-dir", default="cache", help="disk cache directory (default ./cache)")
    p.add_argument("--no-cache", action="store_true", help="skip the disk cache")
    p.add_argument("--verbose", action="store_true", help="debug logging")
    p.add_argument("--as-of-ts", help="prediction timestamp (ISO, UTC if no offset). Stricter than --as-of: a game's stats are usable only from kickoff + 4h (needs the schedule's kickoff times; unknown kickoffs fall back to the previous calendar day). Overrides --as-of.")
    p.add_argument("--no-schedule-fetch", action="store_true", help="never download the nflverse schedule (use the cached copy, else conservative week-end dates)")
    p.add_argument("--model-version", choices=["v3", "v4", "v5", "v6", "both", "all"], default="v3",
                   help="NFL model version: v3 (default, unchanged), v4 (opportunity x efficiency, "
                        "distributional), or both (each target emitted once per version)")
    p.add_argument("--v4-config", help="V4 config override JSON (see propmodel/v4/config.py; unknown keys are rejected)")
    p.add_argument("--v6-config", help="V6 config override JSON (propmodel/v6/config.py)")
    p.add_argument("--v5-config", help="V5 config override JSON (see propmodel/v5/config.py and presets/v5/)")
    p.add_argument("--calibration", help="fitted calibration map (fanspot-calibration/1 JSON from calibrate.py); V5 reports raw AND calibrated probabilities")
    return p


def _targets_from_args(args) -> list[dict]:
    if args.input:
        path = Path(args.input)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise ValueError(f"{path} is not valid JSON: {e}") from e
        if not isinstance(raw, list):
            raise ValueError(f"{path} must contain a JSON list of targets, got {type(raw).__name__}")
        out = []
        for i, t in enumerate(raw):
            if not isinstance(t, dict):
                raise ValueError(f"{path}: target {i + 1} must be an object, got {type(t).__name__}")
            for key in ("player", "stat", "team"):
                if not t.get(key):
                    raise ValueError(f"{path}: target {i + 1} is missing required field '{key}'")
            out.append({
                "player": str(t["player"]),
                "stat": str(t["stat"]),
                "team": str(t["team"]),
                "opponent": str(t.get("opponent") or args.opponent or ""),
                # Optional ESPN-style prior line: used when the player has no
                # usable NFL history (rookie / barely played) so we project
                # instead of refusing.
                "prior": t.get("prior"),
                # Optional source-native id (gsis for nflverse, ESPN athlete
                # id for --data-source espn): beats any name heuristic.
                "player_id": None if t.get("player_id") in (None, "") else str(t.get("player_id")),
                # Optional role hint (named_starter | backup | unknown).
                # Production batches usually omit it; when present it sharpens
                # the FIRST_START wording for relief-history samples.
                "role": None if t.get("role") in (None, "") else str(t.get("role")),
                # Optional availability hint (active | questionable | out).
                "status": None if t.get("status") in (None, "") else str(t.get("status")),
                # Optional posted prop line: used ONLY to raise a
                # market_disagreement diagnostic — never to move the projection.
                "line": None if t.get("line") in (None, "") else float(t.get("line")),
                # Optional DraftKings American prices for the posted line (V4
                # uses them for EV / pick side; never used by the projection).
                "over_odds": None if t.get("over_odds") in (None, "") else float(t.get("over_odds")),
                "under_odds": None if t.get("under_odds") in (None, "") else float(t.get("under_odds")),
                # Optional book market stat when it differs from the model stat
                # (e.g. QB "tds" priced on a passing_tds market).
                "market_stat": None if t.get("market_stat") in (None, "") else str(t.get("market_stat")),
                # V6 only: scheduled kickoff (ISO UTC).
                "kickoff_utc": t.get("kickoff_utc") or None,
            })
        return out
    if args.player and args.stat and args.team:
        return [{"player": args.player, "stat": args.stat, "team": args.team, "opponent": args.opponent or ""}]
    return []


def _load_weekly(args) -> pd.DataFrame:
    if args.weekly:
        path = Path(args.weekly)
        try:
            if path.suffix.lower() == ".csv":
                df = pd.read_csv(path)
            elif path.suffix.lower() in (".pkl", ".pickle"):
                df = pd.read_pickle(path)
            elif path.suffix.lower() == ".parquet":
                df = pd.read_parquet(path)
            else:
                raise ValueError(f"Unsupported weekly file type: {path.suffix} (use .csv/.pkl/.parquet)")
        except ValueError:
            raise
        except Exception as e:  # noqa: BLE001 — name the file that failed to parse
            raise ValueError(f"Could not read weekly file {path}: {e}") from e
        # A wrong-schema file (different export, renamed columns) used to sail
        # through and read as "every player missing". Fail here with the cause.
        return validate_weekly(normalize_weekly(df), source=f"Weekly file {path}")
    if getattr(args, "data_source", "nflverse") == "espn":
        from .espn_fetcher import fetch_weekly_espn_cached

        seasons = args.seasons or default_seasons()
        # ESPN needs at least one full season; default_seasons already spans 4 years.
        df = fetch_weekly_espn_cached(seasons, cache_dir=args.cache_dir)
        if df.empty:
            raise ValueError(f"ESPN fetch for seasons {seasons} returned 0 rows — scoreboard/summary may be down or seasons not started")
        return validate_weekly(normalize_weekly(df), source="ESPN weekly data")
    # Live pull via nfl_data_py, wrapped in the disk cache + retry. Validation
    # runs *before* the frame is cached so a bad pull never poisons the cache,
    # and cached hits are re-checked so a stale/garbage entry triggers a
    # refetch instead of silently projecting nobody.
    from .data_pipeline import _fetch_weekly_nflverse

    seasons = args.seasons or default_seasons()
    fetch_validated = lambda s: validate_weekly(  # noqa: E731
        normalize_weekly(_fetch_weekly_nflverse(s)), source="nflverse weekly data"
    )
    if args.no_cache:
        return fetch_validated(seasons)
    # Normalize again after a cache hit: entries written by older versions may
    # predate schema normalization (e.g. no synthesized gameday), and callers
    # like the freshness stamp need the normalized shape.
    return normalize_weekly(
        cached_fetcher(fetch_validated, DiskCache(args.cache_dir), validator=weekly_is_usable)(seasons)
    )


def _lines_provider(args, known_codes: set[str] | None = None):
    if args.lines_json:
        path = Path(args.lines_json)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise ValueError(f"{path} is not valid JSON: {e}") from e
        try:
            # Keys are spelled by the caller (often fantasy codes like LAR);
            # normalize them to nflverse spellings so lookups after team-code
            # normalization still hit.
            lines = {normalize_team_code(team, known_codes): GameLines(**cfg) for team, cfg in raw.items()}
        except (TypeError, AttributeError) as e:
            raise ValueError(f"{path} must be an object of {{team: {{total, spread, favorite}}}}: {e}") from e
        return StaticLineProvider(lines)
    if os.environ.get("ODDS_API_KEY"):
        return OddsApiLineProvider()
    return None


def _weights(args) -> ModelWeights:
    if args.weights_json:
        path = Path(args.weights_json)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise ValueError(f"{path} is not valid JSON: {e}") from e
        keys = (
            "halflife", "opponent", "game_script", "min_games",
            "prior_strength", "opp_shrink", "sd_mult_continuous", "sd_mult_count",
            "halflife_count", "opponent_count", "prior_strength_count",
            "factor_clamp_lo", "factor_clamp_hi",
        )
        try:
            return ModelWeights(**{k: raw[k] for k in keys if k in raw})
        except TypeError as e:
            raise ValueError(f"Bad weights override in {path}: {e}") from e
    return ModelWeights()


def position_prior(weekly: pd.DataFrame, stat: str | StatSpec) -> float | None:
    """Position-level per-player-game average for a stat, from the weekly frame.

    This is the prior thin histories shrink toward (STAGE 4). It is the plain
    league-at-position mean — the value an uninformed projection would carry —
    computed from every recorded player-week at the stat's positions. Returns
    None when the frame has no usable rows at those positions.
    """
    spec = get_stat(stat)
    if COL_POSITION not in weekly.columns:
        return None
    rows = weekly[weekly[COL_POSITION].isin(spec.positions)]
    if rows.empty:
        return None
    vals = rows.apply(lambda r: _stat_value(r, spec), axis=1)
    vals = vals.dropna().astype(float)
    if vals.empty:
        return None
    return float(vals.mean())


def _apply_factors(value: float, opp: dict, gs: dict, weights: ModelWeights) -> float:
    """Scale a raw line by the opponent and game-script factors."""
    return value * (float(opp.get("factor", 1.0)) ** weights.opponent) * (
        float(gs.get("factor", 1.0)) ** weights.game_script
    )


def _out_projection(
    player: str, stat: str, team: str, opp: dict, gs: dict,
    role_info: RoleInfo, weights: ModelWeights, n_games: int = 0,
) -> FullProjection:
    """Abstention row for a player the pregame feed marks OUT.

    An explicit refusal (projection null + named reason) is the honest answer
    when availability says the player will not play — the history-based
    projection would describe a game that isn't happening.
    """
    from .model import reliability_score
    spec = get_stat(stat)
    return FullProjection(
        player_name=player, stat=spec,
        projection=None, baseline=None, low=None, high=None,
        p10=None, p25=None, p50=None, p75=None, p90=None, pred_sd=None,
        confidence="low", confidence_score=0.0, n_games=n_games,
        opponent_factor=round(float(opp.get("factor", 1.0)), 3),
        script_factor=round(float(gs.get("factor", 1.0)), 3),
        refused_reason="AVAILABILITY_OUT: pregame availability marks this player out — no projection",
        note="abstained: availability=out (pregame)",
        warnings=["availability_out: no projection issued for an unavailable player"],
        role=role_info.to_dict(),
        reliability_score=reliability_score(n_games, False, bool(opp.get("factor")), False, weights.min_games, 0, 1),
    )


def _prior_projection(
    player: str, stat: str, prior: float, hist: PlayerHistory | None,
    opp: dict, gs: dict, weights: ModelWeights,
    source: str = "ESPN prior",
    role_info: RoleInfo | None = None,
) -> FullProjection:
    """Project from an ESPN-style prior line when NFL history is missing/thin.

    The prior is adjusted for matchup and game context like any other
    projection, and any observed games are blended in weighted against the
    prior's pseudo-games — a raw unadjusted prior would silently ignore both.
    The band stays a wide ±50%: honest uncertainty, not false precision.
    """
    from .model import build_distribution, reliability_score
    spec = get_stat(stat)
    if hist is not None:
        guard = position_guard_reason(
            hist.position, spec, history=hist, min_games=weights.min_games,
        )
        if guard:
            n = hist.n_games
            return FullProjection(
                player_name=player, stat=spec,
                projection=None, baseline=None, low=None, high=None,
                p10=None, p25=None, p50=None, p75=None, p90=None, pred_sd=None,
                confidence="low", n_games=n,
                opponent_factor=round(float(opp.get("factor", 1.0)), 3),
                script_factor=round(float(gs.get("factor", 1.0)), 3),
                refused_reason=guard,
                reliability_score=reliability_score(n, False, bool(opp.get("factor")), False, 3, 0, 1),
            )
    n = hist.n_games if hist is not None else 0
    if n > 0:
        m = max(weights.prior_strength, 1.0)
        player_mean = float(hist.games["value"].mean())
        blended = (n * player_mean + m * prior) / (n + m)
        center = _apply_factors(blended, opp, gs, weights)
        note = f"{source} — blended with thin NFL history"
        rel = reliability_score(n, hist.ok, bool(opp.get("factor")), any(f.code == "STALE" for f in hist.flags), weights.min_games, 1, 1)
    else:
        center = _apply_factors(prior, opp, gs, weights)
        note = f"{source} — no NFL history (rookie)"
        rel = reliability_score(0, False, bool(opp.get("factor")), False, 3, 1, 1)
    # Prior path has no empirical residuals — use a wide distribution
    pred_sd = center * 0.5 if center else None
    dist = build_distribution(center, pred_sd, spec.kind, max(n, 1), 1.0) if pred_sd else {}
    return FullProjection(
        player_name=player, stat=get_stat(stat),
        projection=center, baseline=center,
        low=round(center * 0.5, 1), high=round(center * 1.5, 1),
        p10=dist.get("p10"), p25=dist.get("p25"), p50=dist.get("p50"),
        p75=dist.get("p75"), p90=dist.get("p90"),    pred_sd=pred_sd, confidence="low", confidence_score=0.15,
        n_games=n,
        opponent_factor=round(float(opp.get("factor", 1.0)), 3),
        script_factor=round(float(gs.get("factor", 1.0)), 3),
        refused_reason=None,
        note=note,
        role=role_info.to_dict() if role_info is not None else {},
        expected_volume_source="prior",
        inputs={"prior_source": source, "prior": round(float(prior), 2)},
        reliability_score=rel,
    )


def _failed_projection(target: dict, exc: Exception) -> FullProjection:
    """A refusal row for a target whose projection raised (e.g. unknown stat).

    One bad target must not abort the batch — it becomes an explicit failure
    row (projection null + reason naming the error) while the rest still run.
    """
    stat_key = str(target.get("stat") or "")
    return FullProjection(
        player_name=str(target.get("player") or "?"),
        stat=StatSpec(
            key=stat_key or "?", label=stat_key or "?", unit="",
            columns=(), positions=(), kind="continuous",
        ),
        projection=None, baseline=None, low=None, high=None,
        p10=None, p25=None, p50=None, p75=None, p90=None, pred_sd=None,
        confidence="low", confidence_score=0.0,
        n_games=0,
        opponent_factor=None, script_factor=None,
        refused_reason=f"{type(exc).__name__}: {exc}",
        note="target failed — see logs",
        reliability_score=0,
    )


class RunMemo:
    """Per-run caches so a batch never repeats identical whole-frame work (F11).

    - ``pids``: player-id resolution results per (player, team).
    - ``name_index``: normalized candidate names for the weekly frame, built
      lazily once and shared by every resolution (one ~50 ms scan per run
      instead of one per target).
    - ``rates``: league-wide defense rates per stat, filtered views per
      matchup (see :func:`_defense_rates_for`).

    Pure caching — nothing here changes any computed value.
    """

    def __init__(self) -> None:
        self.pids: dict[tuple, str | None] = {}
        self.rates: dict = {}
        self.starter_priors: dict = {}
        self._name_index = None
        self.frame_max_gameday: pd.Timestamp | None = None
        self._frame_stale_checked = False

    def name_index(self, weekly: pd.DataFrame):
        if self._name_index is None:
            self._name_index = normalized_names(weekly)
        return self._name_index


def _resolve_pid(
    memo: RunMemo | None,
    weekly: pd.DataFrame,
    player: str,
    team: str,
    player_id: str | None = None,
    positions: tuple[str, ...] | None = None,
) -> str | None:
    """Player-id resolution, memoized per run via the shared name index.

    ``positions`` (the stat's valid positions) drops off-position namesakes;
    ``player_id`` (when the target carries one) wins over any name match.
    """
    pos = tuple(positions) if positions else None
    if memo is None:
        return resolve_player_id(weekly, player, team, player_id=player_id, positions=pos)
    key = (player, team, player_id, pos)
    if key not in memo.pids:
        memo.pids[key] = resolve_player_id(
            weekly, player, team, name_index=memo.name_index(weekly),
            player_id=player_id, positions=pos,
        )
    return memo.pids[key]


def _defense_rates_for(
    rates_cache: dict | None,
    weekly: pd.DataFrame,
    stat: str | StatSpec,
    seasons: list[int],
    window: int,
    shrink_games: float,
    teams: list[str],
    as_of=None,
) -> pd.DataFrame:
    """:func:`defense_allowed` for ``teams``, memoized per run.

    ``defense_allowed`` computes league-wide rates and only then filters to the
    requested teams, so within a run the expensive per-stat scan of the weekly
    frame (row-wise apply, ~70 ms) can be shared by every target with the same
    stat; only the cheap row filter repeats per matchup. The full table is
    cached keyed by everything that can vary inside one run (stat, seasons,
    window, shrinkage, as-of), and filtered views keyed additionally by the
    teams-set — results are byte-identical to calling ``defense_allowed``
    directly.
    """
    if rates_cache is None:
        return defense_allowed(
            stat, seasons=seasons, teams=teams,
            window=window, fetcher=lambda s: weekly,
            shrink_games=shrink_games, as_of=as_of,
        )

    spec_key = get_stat(stat).key
    cutoff_key = str(as_of) if as_of is not None else None
    full_key = (
        spec_key, tuple(sorted(int(s) for s in seasons)),
        int(window), float(shrink_games), cutoff_key,
    )
    full = rates_cache.get(full_key)
    if full is None:
        full = defense_allowed(
            stat, seasons=seasons, teams=None,
            window=window, fetcher=lambda s: weekly,
            shrink_games=shrink_games, as_of=as_of,
        )
        rates_cache[full_key] = full

    wanted = tuple(sorted({str(t).upper() for t in teams}))
    filter_key = full_key + (wanted,)
    filtered = rates_cache.get(filter_key)
    if filtered is None:
        # Same filter defense_allowed applies for teams=[...] before its final reset_index.
        filtered = full[full["team"].isin(wanted)].reset_index(drop=True)
        rates_cache[filter_key] = filtered
    return filtered


def _starter_prior_for(
    memo: RunMemo | None,
    weekly: pd.DataFrame,
    stat: str | StatSpec,
    as_of=None,
    player_position: str | None = None,
) -> float | None:
    """Position's typical *starter* opportunity volume, memoized per run.

    Used when a pregame depth chart names a relief-history player the starter:
    the model projects starter volume rather than a mop-up mean (the
    Bagent-class miss). Cached keyed by (stat, cutoff, position) so a batch
    computes it once. For stats spanning multiple positions (receiving: WR/TE/RB)
    the prior is filtered to the *player's* position when that slice is fully
    populated — a promoted RB is taking a pass-catching RB role, not WR1 volume —
    and falls back to the all-positions prior otherwise.
    """
    spec_key = get_stat(stat).key
    cutoff_key = str(as_of) if as_of is not None else None
    key = (spec_key, cutoff_key, player_position)
    if memo is None:
        value, n = starter_volume_prior(weekly, stat, as_of=as_of, position=player_position)
        if value is None or n < 30:  # thin position slice: fall back to the stat-wide prior
            value, _ = starter_volume_prior(weekly, stat, as_of=as_of)
        return value
    if key not in memo.starter_priors:
        value, n = starter_volume_prior(weekly, stat, as_of=as_of, position=player_position)
        if value is None or n < 30:
            value, _ = starter_volume_prior(weekly, stat, as_of=as_of)
        memo.starter_priors[key] = value
    return memo.starter_priors[key]


def _project_one(
    target: dict, weekly: pd.DataFrame, lines_provider, weights: ModelWeights, args,
    priors: dict[str, float] | None = None,
    memo: RunMemo | None = None,
    known_codes: set[str] | None = None,
    history_cutoff=None,
    depth_entries=None,
) -> FullProjection:
    player, stat = target["player"], target["stat"]
    # Normalize fantasy/broadcast spellings (LAR→LA, JAX→JAC, …) at the
    # boundary so resolution and rate lookups see nflverse codes.
    team = normalize_team_code(target["team"], known_codes)
    opponent = normalize_team_code(target.get("opponent") or "", known_codes)
    seasons = args.seasons or default_seasons()

    pid = _resolve_pid(
        memo, weekly, player, team,
        player_id=target.get("player_id"), positions=get_stat(stat).positions,
    )
    prior = target.get("prior")
    lines = lines_provider.fetch(team, opponent) if lines_provider else None
    gs = script_adjustment(team, opponent, lines, stat_key=stat)
    rates = _defense_rates_for(
        memo.rates if memo is not None else None, weekly, stat, seasons=seasons,
        window=args.n_games, shrink_games=weights.opp_shrink,
        teams=[team, opponent], as_of=history_cutoff,
    )
    opp = opponent_factor(opponent, rates)

    def _get_prior() -> float | None:
        if prior is None:
            return None
        return float(prior)

    def _role_for(position: str, missed: int) -> RoleInfo:
        return resolve_role(
            depth_entries or [], player, team, position,
            as_of=str(history_cutoff) if history_cutoff is not None else None,
            batch_role=target.get("role"), batch_status=target.get("status"),
            missed_games=missed,
        )

    if pid is None:
        # No NFL history at all (rookie, or a name we can't match). If the
        # caller gave us an ESPN-style prior line, project that with a clear
        # note instead of refusing — a number beats a wall of refusals, and
        # the note keeps it honest.
        role_info0 = _role_for("", 0)
        if role_info0.status == STATUS_OUT:
            return _out_projection(player, stat, team, opp, gs, role_info0, weights)
        p = _get_prior()
        if p is not None:
            return _prior_projection(player, stat, p, None, opp, gs, weights, role_info=role_info0)
        empty = pd.DataFrame(columns=["season", "week", "game_id", "date", "opponent", "value"])
        hist = PlayerHistory(
            stat=get_stat(stat), player_id="", player_name=player, position="?",
            team=team, n_requested=args.n_games, games=empty, missed_games=empty,
            flags=[QualityFlag("NO_DATA", "error", f"Player '{player}' ({team}) not found in weekly data")],
        )
        return project(hist, opp, gs, weights, role_info=role_info0,
                       market_line=target.get("line"))

    hist = fetch_player_history(
        pid, stat, n_games=args.n_games, seasons=seasons, fetcher=lambda s: weekly,
        as_of=history_cutoff,
    )

    # Frame-freshness diagnostic: an as-of cutoff for THIS event whose cached
    # frame ends many days earlier means the most recent completed week(s) are
    # missing from the data — the model then silently prices every player off
    # an older sample while the sportsbook has already moved its lines to last
    # week's results (the stale-board failure mode). Surface it per row, loudly,
    # instead of letting projections and lines disagree by a silent week.
    if history_cutoff is not None and COL_GAMEDAY in weekly.columns:
        if memo is not None and memo._frame_stale_checked:
            frame_max = memo.frame_max_gameday
        else:
            gd = pd.to_datetime(weekly[COL_GAMEDAY], errors="coerce")
            frame_max = gd.max() if gd.notna().any() else None
            if memo is not None:
                memo.frame_max_gameday = frame_max
                memo._frame_stale_checked = True
        if frame_max is None or (pd.Timestamp(history_cutoff) - frame_max).days > 8:
            days_lag = "unknown" if frame_max is None else f"{(pd.Timestamp(history_cutoff) - frame_max).days} day(s)"
            hist.flags.append(QualityFlag(
                "STALE_DATA_WINDOW", "warn",
                "cached weekly frame ends before the projection cutoff — "
                f"most recent gameday {frame_max} vs cutoff {history_cutoff} "
                f"({days_lag} of missing weeks); projections are priced off an "
                "older sample than the lines",
            ))

    role_info = _role_for(getattr(hist, "position", ""), len(hist.missed_games))
    if role_info.status == STATUS_OUT:
        return _out_projection(player, stat, team, opp, gs, role_info, weights, n_games=hist.n_games)

    pos_prior = None
    if priors is not None:
        key = get_stat(stat).key
        if key not in priors:
            # The prior must respect the as-of cut too — a walk-forward
            # projection can't lean on position averages that include the
            # future.
            prior_frame = weekly
            if history_cutoff is not None and COL_GAMEDAY in weekly.columns:
                gd = pd.to_datetime(weekly[COL_GAMEDAY], errors="coerce")
                prior_frame = weekly[gd.isna() | (gd <= pd.Timestamp(history_cutoff))]
            priors[key] = position_prior(prior_frame, stat)
        pos_prior = priors[key]

    # Player exists but has fewer than min_games of usable history. Prefer an
    # explicit ESPN-style prior; otherwise fall back to the position-level
    # average so a thin-history player still projects (wide band, low
    # confidence) instead of vanishing as an INSUFFICIENT_HISTORY refusal —
    # 433/4,007 targets (10.8%) were lost this way in the season backtest.
    starter_prior = _starter_prior_for(
        memo, weekly, stat, as_of=history_cutoff,
        player_position=getattr(hist, "position", None),
    )

    if not hist.ok:
        if prior is not None:
            return _prior_projection(player, stat, float(prior), hist, opp, gs, weights,
                                     role_info=role_info)
        if pos_prior is not None:
            return _prior_projection(
                player, stat, float(pos_prior), hist, opp, gs, weights,
                source="position-prior fallback (thin history)", role_info=role_info,
            )

    proj = project(
        hist, opp, gs, weights, position_prior=pos_prior, espn_prior=_get_prior(),
        role=target.get("role"), role_info=role_info,
        starter_volume_prior=starter_prior, market_line=target.get("line"),
    )
    if proj.player_name != player:
        # Keep the caller's display name (the dashboard built targets from full
        # names like "C.J. Stroud"; the nflverse file abbreviates to "C.Stroud",
        # which breaks the panel's name-based ESPN-line lookup).
        proj.player_name = player
    if args.preseason and proj.projection is not None:
        # Preseason games: starters play a fraction of snaps, so scale the
        # regular-season-calibrated projection down (same 0.4 factor the
        # /api/props ESPN lines use, keeping both on the same scale).
        f = 0.4
        # Scale distribution percentiles too
        def _s(v):
            return v * f if v is not None else None
        proj = FullProjection(
            player_name=proj.player_name, stat=proj.stat,
            projection=_s(proj.projection),
            baseline=_s(proj.baseline),
            low=_s(proj.low), high=_s(proj.high),
            p10=_s(proj.p10), p25=_s(proj.p25), p50=_s(proj.p50), p75=_s(proj.p75), p90=_s(proj.p90),
            pred_sd=_s(proj.pred_sd),
            confidence=proj.confidence, confidence_score=proj.confidence_score,
            n_games=proj.n_games, effective_sample_size=proj.effective_sample_size,
            opponent_factor=proj.opponent_factor, script_factor=proj.script_factor,
            role_factor=proj.role_factor, recent_form_factor=proj.recent_form_factor,
            refused_reason=proj.refused_reason,
            note=(proj.note + " · " if proj.note else "") + "preseason-adjusted",
            warnings=proj.warnings, inputs=proj.inputs,
            expected_volume=proj.expected_volume,
            expected_volume_source=proj.expected_volume_source,
            role=proj.role,
            reliability_score=proj.reliability_score,
        )

    if proj.confidence == "low":
        logger.warning(
            "Low confidence: %s (%s) — %s",
            player, stat, proj.refused_reason or "thin/weak inputs",
        )
    return proj



def _project_one_v4(
    target: dict, weekly: pd.DataFrame, lines_provider, cfg, args,
    memo: "RunMemo", known_codes: set[str] | None = None,
    history_cutoff=None, depth_entries=None, version: str = "v4", calibration: dict | None = None,
):
    """V4 projection for one target (see propmodel/v4). Returns (FullProjection, v4 dict)."""
    from .v4.league import build_context
    from .v4.model import player_rows, project_v4
    from .v4.selection import select_pick

    player, stat = target["player"], target["stat"]
    spec = get_stat(stat)
    team = normalize_team_code(target["team"], known_codes)
    opponent = normalize_team_code(target.get("opponent") or "", known_codes)
    seasons = args.seasons or default_seasons()
    pid = _resolve_pid(memo, weekly, player, team, player_id=target.get("player_id"),
                       positions=spec.positions)
    lines = lines_provider.fetch(team, opponent) if lines_provider else None
    implied = script_adjustment(team, opponent, lines).get("implied_total")
    prior_frame = weekly
    if history_cutoff is not None and COL_GAMEDAY in weekly.columns:
        gd = pd.to_datetime(weekly[COL_GAMEDAY], errors="coerce")
        prior_frame = weekly[gd.isna() | (gd <= pd.Timestamp(history_cutoff))]
    ctx_key = ("v4ctx", spec.key, str(history_cutoff))
    if ctx_key not in memo.rates:
        memo.rates[ctx_key] = build_context(prior_frame, spec.key, spec.positions)
    ctx = memo.rates[ctx_key]

    if pid is None:
        empty = pd.DataFrame(columns=["season", "week", "game_id", "date", "opponent", "value"])
        hist = PlayerHistory(stat=spec, player_id="", player_name=player, position="?", team=team,
                             n_requested=cfg.history_games, games=empty, missed_games=empty, flags=[])
        rows = empty
    else:
        hist = fetch_player_history(pid, spec, n_games=cfg.history_games, seasons=seasons,
                                    fetcher=lambda s: weekly, as_of=history_cutoff)
        rows = player_rows(weekly, pid, cfg.history_games, cutoff_date=history_cutoff)
        if history_cutoff is not None and COL_GAMEDAY in weekly.columns:
            gd = pd.to_datetime(weekly[COL_GAMEDAY], errors="coerce")
            frame_max = gd.max() if gd.notna().any() else None
            if frame_max is None or (pd.Timestamp(history_cutoff) - frame_max).days > 8:
                hist.flags.append(QualityFlag("STALE_DATA_WINDOW", "warn",
                                              f"cached weekly frame ends {frame_max} vs cutoff {history_cutoff}"))
    role_info = resolve_role(
        depth_entries or [], player, team, getattr(hist, "position", ""),
        as_of=str(history_cutoff) if history_cutoff is not None else None,
        batch_role=target.get("role"), batch_status=target.get("status"),
        missed_games=len(hist.missed_games),
    )
    starter = _starter_prior_for(memo, weekly, stat, as_of=history_cutoff,
                                 player_position=getattr(hist, "position", None))
    prior_arg = None if target.get("prior") is None else float(target["prior"])
    if version == "v5":
        from .v5.independent import PASSING_STATS, project_v5, team_context_for
        tctx = team_context_for(weekly, team, pid) if (pid and spec.key in PASSING_STATS) else None
        res = project_v5(hist, rows, ctx, cfg, opponent=opponent, implied_total=implied,
                         role_info=role_info, starter_prior=starter, prior=prior_arg, team_context=tctx)
    else:
        res = project_v4(hist, rows, ctx, cfg, opponent=opponent, implied_total=implied,
                         role_info=role_info, starter_prior=starter, prior=prior_arg)
    res.projection.player_name = player
    v4 = dict(res.v4)
    line = target.get("line")
    if line and v4.get("dist"):
        mismatch = False
        if target.get("market_stat"):
            try:
                mismatch = get_stat(target["market_stat"]).key != spec.key
            except ValueError:
                mismatch = True
        if version == "v5":
            from .v5.selection import select_pick_v5
            v4["market"] = select_pick_v5(v4["dist"], float(line), target.get("over_odds"),
                                          target.get("under_odds"), cfg, row_flags=v4.get("flags"),
                                          market_stat_mismatch=mismatch, calibration=calibration,
                                          stat=spec.key)
        else:
            pick = select_pick(v4["dist"], float(line), target.get("over_odds"), target.get("under_odds"),
                               cfg, row_flags=v4.get("flags"), market_stat_mismatch=mismatch)
            v4["market"] = pick.to_dict()
    v4["team"] = team
    v4["opponent"] = opponent
    return res.projection, v4


def _run_v6(args, targets: list[dict], cutoff_ts) -> int:
    """V6 batch path (propmodel/v6). ``--as-of-ts`` is REQUIRED: V6 never
    falls back to a calendar-date cutoff."""
    if cutoff_ts is None:
        logger.error("--model-version v6 requires --as-of-ts (the prediction timestamp, UTC)")
        return 2
    from .tracker import norm_name
    from .v6 import sources as S6
    from .v6.api import V6Target, project_batch
    from .v6.config import V6Config, load_config as load_v6

    try:
        cfg = load_v6(json.loads(Path(args.v6_config).read_text(encoding="utf-8")) if getattr(args, "v6_config", None) else None)
    except (ValueError, OSError) as e:
        logger.error("Bad --v6-config: %s", e)
        return 2
    y = cutoff_ts.year if cutoff_ts.month >= 3 else cutoff_ts.year - 1
    frames = S6.load_all(list(range(y - 2, y + 1)), args.cache_dir)
    st = frames["stats"]
    name_col = "player_display_name" if "player_display_name" in st.columns else "player_name"
    st = st.assign(_n=st[name_col].map(norm_name))
    out_targets, refused = [], []
    for t in targets:
        pid = t.get("player_id")
        if not pid:
            hit = st[(st["_n"] == norm_name(t["player"])) & (st["team"].astype(str).str.upper() == str(t["team"]).upper())]
            ids = hit["player_id"].dropna().unique()
            if len(ids) != 1:
                refused.append({"player": t["player"], "stat": t["stat"], "model_version": "v6",
                                "refused_reason": "PLAYER_UNRESOLVED" if len(ids) == 0 else "PLAYER_AMBIGUOUS"})
                continue
            pid = str(ids[0])
        if not t.get("kickoff_utc"):
            refused.append({"player": t["player"], "stat": t["stat"], "model_version": "v6",
                            "refused_reason": "KICKOFF_REQUIRED: v6 targets need kickoff_utc"})
            continue
        out_targets.append((t, V6Target(player_id=pid, stat=t["stat"], team=str(t["team"]).upper(),
                                        opponent=str(t.get("opponent") or "").upper(),
                                        kickoff_utc=pd.Timestamp(t["kickoff_utc"]), as_of_utc=cutoff_ts,
                                        line=t.get("line"), over_odds=t.get("over_odds"),
                                        under_odds=t.get("under_odds"))))
    calibration = None
    if args.calibration:
        from .v5.calibration import load as load_calibration
        calibration = load_calibration(args.calibration)
        if calibration.get("trained_through") and str(calibration["trained_through"]) > cutoff_ts.isoformat():
            logger.error("calibration trained past the cutoff — refusing")
            return 2
    res = project_batch([v for _, v in out_targets], cfg, frames, calibration=calibration)
    for (t, _), r in zip(out_targets, res):
        r["player"] = t["player"]
    results = res + refused
    text = json.dumps(results, indent=2, default=str)
    if args.output:
        Path(args.output).write_text(text, encoding="utf-8")
        logger.info("Wrote %d V6 rows to %s", len(results), args.output)
    else:
        print(text)
    return 0

def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    setup_logging(logging.DEBUG if args.verbose else logging.INFO)

    if args.sport == "nba":
        from .nba.runner import run_nba

        return run_nba(args)

    try:
        targets = _targets_from_args(args)
    except ValueError as e:
        logger.error("Bad batch input: %s", e)
        return 2
    warm_only = args.warm_cache
    if not targets and not warm_only:
        print("Nothing to project: pass --player/--stat/--team/--opponent, or --input", file=sys.stderr)
        return 2

    history_cutoff = None
    if args.as_of:
        try:
            event_date = date.fromisoformat(str(args.as_of))
        except ValueError:
            logger.error("--as-of must be an ISO date (YYYY-MM-DD), got %r", args.as_of)
            return 2
        # Strictly-before semantics: an event on DATE may not use games played
        # on/after DATE (same-week early games leaking into later ones).
        history_cutoff = event_date - timedelta(days=1)
    cutoff_ts = None
    if getattr(args, "as_of_ts", None):
        try:
            cutoff_ts = pd.Timestamp(args.as_of_ts)
            cutoff_ts = cutoff_ts.tz_localize("UTC") if cutoff_ts.tzinfo is None else cutoff_ts.tz_convert("UTC")
        except (ValueError, TypeError):
            logger.error("--as-of-ts must be an ISO timestamp, got %r", args.as_of_ts)
            return 2
        history_cutoff = cutoff_ts.tz_convert(None).date()

    if args.model_version == "v6":
        return _run_v6(args, targets, cutoff_ts)

    # Real game dates (nflverse schedule) BEFORE the weekly frame is
    # normalized, so no row carries a synthesized date (see propmodel/schedule).
    from .schedule import available_before, load_schedule
    load_schedule(args.cache_dir, fetch=not getattr(args, "no_schedule_fetch", False))

    try:
        weekly = normalize_weekly(_load_weekly(args))
    except Exception as e:  # noqa: BLE001 — a hard data failure must stop the run
        logger.error("Failed to load weekly data: %s", e)
        return 1
    if warm_only:
        logger.info("Warm-up complete: %d weekly rows available", len(weekly))
        return 0
    if history_cutoff is not None or cutoff_ts is not None:
        # Single choke point: every feature source (player history, opponent
        # rates, position / starter priors, V4/V5 league context) reads THIS
        # frame, which holds only games whose stats existed before the cutoff.
        before = len(weekly)
        weekly = weekly[available_before(weekly, cutoff_date=history_cutoff, cutoff_ts=cutoff_ts)]
        logger.info("as-of cutoff %s%s: %d of %d weekly rows usable", history_cutoff,
                    f" / ts {cutoff_ts}" if cutoff_ts is not None else "", len(weekly), before)

    known_codes = team_codes_in_frame(weekly)
    try:
        lines_provider = _lines_provider(args, known_codes)
        weights = _weights(args)
    except ValueError as e:
        logger.error("Bad input file: %s", e)
        return 2

    # Per-target isolation: one bad target (unknown stat, bad prior, …) becomes
    # an explicit failure row instead of aborting the batch — the documented
    # contract of this CLI. The failure names its cause in refused_reason.
    # Pregame depth chart / availability (timestamped). Unknown path or a
    # missing file is not fatal — role uncertainty is surfaced per target.
    depth_entries = None
    if getattr(args, "depth_chart", None):
        try:
            depth_entries = load_depth_chart(args.depth_chart, as_of=history_cutoff)
            logger.info("Loaded %d pregame depth-chart rows (as-of %s)", len(depth_entries), history_cutoff)
        except Exception as e:  # noqa: BLE001 — a bad feed must not kill the batch
            logger.warning("Could not load depth chart %s: %s", args.depth_chart, e)
            depth_entries = None

    projections: list[FullProjection] = []
    versions: list[str] = []
    v4_blocks: list[dict | None] = []
    priors: dict[str, float] = {}
    memo = RunMemo()
    run_v3 = args.model_version in ("v3", "both", "all")
    run_v4 = args.model_version in ("v4", "both", "all")
    run_v5 = args.model_version in ("v5", "all")
    v4_cfg = None
    if run_v4:
        from .v4.config import load_config
        try:
            raw = json.loads(Path(args.v4_config).read_text(encoding="utf-8")) if args.v4_config else None
            v4_cfg = load_config(raw)
        except (ValueError, OSError) as e:
            logger.error("Bad --v4-config: %s", e)
            return 2
    v5_cfg = None
    calibration = None
    if run_v5:
        from .v5.calibration import load as load_calibration
        from .v5.config import load_config as load_v5
        try:
            raw5 = json.loads(Path(args.v5_config).read_text(encoding="utf-8")) if args.v5_config else None
            v5_cfg = load_v5(raw5)
            calibration = load_calibration(args.calibration) if args.calibration else None
            if calibration and history_cutoff is not None and calibration.get("trained_through") \
                    and str(calibration["trained_through"])[:10] > str(history_cutoff):
                logger.error("calibration trained through %s is later than the cutoff %s — refusing "
                             "(future outcomes would enter the calibration)", calibration["trained_through"],
                             history_cutoff)
                return 2
        except (ValueError, OSError) as e:
            logger.error("Bad --v5-config/--calibration: %s", e)
            return 2
    for t in (targets if run_v3 else []):
        try:
            result = _project_one(
                t, weekly, lines_provider, weights, args, priors,
                memo=memo, known_codes=known_codes, history_cutoff=history_cutoff,
                depth_entries=depth_entries,
            )
            projections.append(result)
        except Exception as e:  # noqa: BLE001 — keep the batch alive
            logger.error(
                "Target (%s, %s) failed: %s",
                t.get("player"), t.get("stat"), e,
            )
            projections.append(_failed_projection(t, e))
        versions.append("v3")
        v4_blocks.append(None)

    v4_rows: list[tuple[int, dict]] = []
    for t in (targets if run_v4 else []):
        try:
            fp, block = _project_one_v4(
                t, weekly, lines_provider, v4_cfg, args, memo,
                known_codes=known_codes, history_cutoff=history_cutoff,
                depth_entries=depth_entries,
            )
        except Exception as e:  # noqa: BLE001 — keep the batch alive
            logger.error("V4 target (%s, %s) failed: %s", t.get("player"), t.get("stat"), e)
            fp, block = _failed_projection(t, e), {"model_version": "v4", "flags": [], "dist": None}
        projections.append(fp)
        versions.append("v4")
        v4_blocks.append(block)
        v4_rows.append((len(projections) - 1, block))

    v5_rows: list[tuple[int, dict]] = []
    for t in (targets if run_v5 else []):
        try:
            fp, block = _project_one_v4(
                t, weekly, lines_provider, v5_cfg, args, memo,
                known_codes=known_codes, history_cutoff=history_cutoff,
                depth_entries=depth_entries, version="v5", calibration=calibration,
            )
        except Exception as e:  # noqa: BLE001 — keep the batch alive
            logger.error("V5 target (%s, %s) failed: %s", t.get("player"), t.get("stat"), e)
            fp, block = _failed_projection(t, e), {"model_version": "v5", "flags": [], "dist": None}
        projections.append(fp)
        versions.append("v5")
        v4_blocks.append(block)
        v5_rows.append((len(projections) - 1, block))
    if v5_rows:
        from .v5.selection import headlines_v5
        cands = []
        for idx, b in v5_rows:
            m = b.get("market")
            if not m:
                continue
            game = "|".join(sorted([str(b.get("team") or ""), str(b.get("opponent") or "")]))
            cands.append({"id": idx, "player": projections[idx].player_name, "team": b.get("team"),
                          "game": game, "stat": projections[idx].stat.key, "side": m["side"],
                          "ev": m.get("ev_cal"), "p_win": m.get("p_win_cal") or 0, "playable": m.get("playable")})
        heads, status = headlines_v5(cands, v5_cfg, calibrated=bool(calibration and calibration.get("method") != "identity"))
        for idx, b in v5_rows:
            if b.get("market"):
                b["market"]["headline"] = idx in set(heads)
                b["market"]["headline_status"] = status

    # V4 headline picks across the batch (only rows priced in the batch).
    if v4_rows:
        from .v4.selection import select_headlines
        cands = []
        for idx, b in v4_rows:
            m = b.get("market")
            if not m:
                continue
            game = "|".join(sorted([str(b.get("team") or ""), str(b.get("opponent") or "")]))
            cands.append({"id": idx, "player": projections[idx].player_name, "team": b.get("team"),
                          "game": game, "stat": projections[idx].stat.key, "side": m["side"],
                          "ev": m.get("ev"), "p_win": m.get("p_win"), "playable": m.get("playable")})
        heads = set(select_headlines(cands, v4_cfg))
        for idx, b in v4_rows:
            if b.get("market"):
                b["market"]["headline"] = idx in heads

    # Phase 8: Team-level volume guard — sum same-team same-stat projections and warn if exceeds realistic team total
    from collections import defaultdict
    team_stat_totals: dict[tuple[str, str], float] = defaultdict(float)
    team_stat_counts: dict[tuple[str, str], int] = defaultdict(int)
    for p in projections:
        if p.projection is not None and p.refused_reason is None:
            key = (p.stat.key, str(getattr(p, 'stat', '') and getattr(p, 'team', '')))
            # Use the target team if available — look up from original targets list
            team = ""
            for t in targets:
                if t.get("player") == p.player_name and t.get("stat") == p.stat.key:
                    team = str(t.get("team") or "").upper()
                    break
            if team:
                k = (team, p.stat.key)
                team_stat_totals[k] += float(p.projection)
                team_stat_counts[k] += 1
    # Realistic caps (generous — only flag extreme impossible aggregates)
    _TEAM_CAPS = {"receiving_yards": 380, "receptions": 30, "rushing_yards": 220, "passing_yards": 420, "tds": 6}
    for (team, stat_key), total in team_stat_totals.items():
        cap = _TEAM_CAPS.get(stat_key)
        if cap and total > cap:
            warn_msg = f"team_volume_high: {team} {stat_key} total {total:.1f} exceeds realistic team cap {cap}"
            for p in projections:
                for t in targets:
                    if t.get("player") == p.player_name and t.get("stat") == p.stat.key and str(t.get("team") or "").upper() == team:
                        if not p.warnings:
                            p.warnings = []
                        if warn_msg not in p.warnings:
                            p.warnings.append(warn_msg)
                        break

    if args.output:
        write_table(projections_table(projections, data_through=data_vintage(weekly),
                                      versions=versions, v4_blocks=v4_blocks), args.output)
        logger.info("Wrote %d projections to %s", len(projections), args.output)
    else:
        # Reliability is computed once, inside project() — FullProjection
        # carries it and to_dict() emits it. The old stdout path recomputed it
        # here with a hardcoded min_games=3, so the same projection could report
        # two different reliability numbers depending on the output format.
        results = []
        for p, ver, blk in zip(projections, versions, v4_blocks):
            d = p.to_dict()
            d["model_version"] = ver
            if blk is not None:
                d["v4"] = blk
            results.append(d)
        print(json.dumps(results, indent=2, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
