"""NBA simulated betting tracker (SIMULATION ONLY — nothing here places a bet).

Same contract as the NFL tracker (``propmodel/tracker.py``): a pick is a
hypothetical flat-stake straight bet on one model prediction at the DraftKings
line + American price recorded *before tip-off*; ids are
``sha256(version|game|player|stat)`` so re-locks never duplicate, locked fields
never change, settlement is deterministic and idempotent.

Differences from NFL, and why
-----------------------------
* **Picks do not depend on a page view.** The NFL tracker locks the pre-game
  snapshot NextGamePanel saved; most NBA games are never opened, so the NBA
  tracker projects every DK-priced player itself, from the ESPN box-score frame
  cut at the day before the game (``cutoff = game date - 1``: no same-day data).
* **Both engines are locked at the same prices** — ``nba-v1`` (original knobs,
  raw EV side, every priced pick playable) and ``nba-v2`` (walk-forward-tuned
  knobs + market-anchored selection, EV threshold). The comparison is apples to
  apples by construction.
* **Settlement** reads the official ESPN box-score frame by athlete id: played
  => the stat; listed DNP / not dressed (team in the box score, player absent)
  => ``void`` (DraftKings voids props for players who do not play).
* **Compact store**: ``tracker/tracker-nba.json.gz`` keeps only the fields the
  UI and settlement need (no per-pick audit blobs, nothing unpriced). A full
  season is ~1-2 MB on disk.

Origins: ``live`` = locked by the hourly refresh before tip (prediction time =
lock time); ``backfill`` = replayed from banked pre-tip DK captures (prediction
time = that capture, data cut at the day before). Both are leakage-free; the UI
labels them.

``nba-unders`` is the no-model baseline (NFL ``unders``): the UNDER at the under
price on every nba-v1 pick's prop, from the identical capture (same line, same
oddsAt/predictionAt), with both prices stored (``ov``/``un``). Live locks are
verified; ``backfill-unders`` replays it for picks locked before it existed as
``origin=backfill`` + ``integrity=historical_simulation`` (excluded from
verified totals, never prospective).
"""

from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable, Optional

from ..ledger import parse_iso, read_ledger, utcnow_iso
from ..tracker import (
    DEFAULT_STAKE, SETTLED_STATUSES, STATUS_AWAITING, STATUS_LOST, STATUS_PENDING, STATUS_PUSH, STATUS_VOID,
    STATUS_WON, _FileLock, _is_dk, _num, norm_name, outcome,
)
from ..v6.odds import american_payout, devig

SPORT = "NBA"
TRACKED = ("points", "rebounds", "assists", "threes")
STAT_COL = {"points": "pts", "rebounds": "reb", "assists": "ast", "threes": "fg3m"}
VERSIONS = ("nba-v1", "nba-v2")
# Shadow policies (2026-12 research, prop-model/docs/EDGE_RESEARCH_2026-12.md):
# hypotheses tracked on the same prices, never the board pick.
#   nba-ast      assists only; v1 P(over) stacked on the de-vigged price
#                (coefficients fitted on 2026-11-10..11-30), EV >= 0.04.
#   nba-starter  OVER points/threes for a player ESPN confirms in tonight's
#                starting five while the v2 model still treats him as a bench
#                player; priced from a capture taken AFTER lineups are posted
#                (late lock only, never backfilled).
#   nba-v3       nba-v2 with the pregame-injury-report minutes model
#                (docs/nba/MINUTES.md): same prices, same nba-v2 selection rule.
#                Live locks only (its inputs are fetched at lock time and are
#                not recoverable point-in-time for past games), so every v3
#                pick is out of sample; skipped, with a reason, when the report
#                or the ESPN pregame line is unavailable.
SHADOW_VERSIONS = ("nba-ast", "nba-starter", "nba-v3")
V3_VERSION = "nba-v3"
# No-model baseline: the under on every nba-v1 prop at the identical capture.
UNDERS_VERSION = "nba-unders"
UNDERS_SOURCE = "nba-v1"
BASELINE_VERSIONS = (UNDERS_VERSION,)
INTEGRITY_HISTORICAL = "historical_simulation"
ALL_VERSIONS = VERSIONS + SHADOW_VERSIONS + BASELINE_VERSIONS
AST_COEF = (0.097, 0.299, 0.974)   # a + b*logit(p_v1_over) + c*logit(p_market_over)
AST_MIN_EV = 0.04
# Everything up to here was seen while the shadow rules were chosen.
DISCOVERY_END = datetime(2026, 12, 14, 12, 0, tzinfo=timezone.utc)
INTEGRITY_IN_SAMPLE = "in_sample_discovery"
STARTER_STATS = ("points", "threes")
LATE_WINDOW = timedelta(minutes=60)        # late lock only this close to tip-off
LATE_PRICE_MAX_AGE = timedelta(minutes=20)  # ...and only from a fresh capture
MAX_LOG = 500
# A live lock prices off the newest capture at most this old.
LIVE_PRICE_MAX_AGE = timedelta(hours=12)


# ── store ──────────────────────────────────────────────────────────────────

def tracker_path(base: Optional[Path] = None) -> Path:
    if base is not None:
        return Path(base)
    return Path(__file__).resolve().parents[2] / "tracker" / "tracker-nba.json.gz"


def read_tracker(path: Optional[Path] = None) -> dict:
    path = tracker_path(path)
    try:
        opener = gzip.open if str(path).endswith(".gz") else open
        with opener(path, "rt", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("picks"), dict):
            data.setdefault("byGame", {})
            data.setdefault("games", {})
            data.setdefault("log", [])
            return data
    except (FileNotFoundError, json.JSONDecodeError, OSError, EOFError):
        pass
    return {"version": 2, "sport": SPORT, "games": {}, "picks": {}, "byGame": {}, "log": []}


def expand_pick(data: dict, pid: str) -> dict:
    """Compact record -> the shared TrackerPick shape (same as NFL)."""
    p = data["picks"][pid]
    g = data["games"].get(p["g"]) or {}
    k = parse_iso(g.get("kickoff"))
    st = p.get("set") or {}
    return {
        "id": pid, "modelVersion": p["v"], "sport": SPORT, "season": nba_season(k) if k else None,
        "week": None, "weekStart": week_start(k) if k else None, "gameKey": p["g"], "teams": g.get("teams"),
        "kickoff": g.get("kickoff"), "player": p["player"], "playerId": p.get("pid"), "team": p.get("team"),
        "stat": p["stat"], "projection": p["proj"], "side": p["side"], "line": p["line"], "odds": p["odds"],
        "book": "DraftKings", "predictionAt": p.get("pa") or g.get("predictionAt"), "oddsAt": p.get("oa") or g.get("oddsAt"),
        "overOdds": p.get("ov"), "underOdds": p.get("un"),
        "lockedAt": p.get("la") or g.get("lockedAt"), "stake": DEFAULT_STAKE,
        "confidence": {"pWin": p.get("pw"), "ev": p.get("ev")},
        "playable": not p.get("bad"), "invalidReasons": p.get("bad") or [], "headline": False,
        "origin": p.get("o") or g.get("origin"), "excluded": None, "integrity": p.get("ig") or "verified",
        "status": p["status"], "actual": p.get("actual"), "settledAt": st.get("at"),
        "settlement": {"source": st.get("src"), "note": st.get("note")} if st else None,
    }


def write_tracker(data: dict, path: Optional[Path] = None) -> Path:
    path = tracker_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tracker-nba-", suffix=".tmp", dir=str(path.parent))
    try:
        raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as f:
            f.write(gzip.compress(raw, 6) if str(path).endswith(".gz") else raw)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path


def _log(data: dict, event: str, **kw) -> None:
    data["log"].append({"at": utcnow_iso(), "event": event, **kw})
    if len(data["log"]) > MAX_LOG:
        data["log"] = data["log"][-MAX_LOG:]


def pick_id(version: str, game_key: str, player: str, stat: str) -> str:
    return hashlib.sha256(f"{version}|{game_key}|{norm_name(player)}|{stat}".encode()).hexdigest()[:20]


# ── calendar helpers ───────────────────────────────────────────────────────

def et_date(ts: datetime) -> date:
    """US/Eastern calendar date (UTC-5 approximation; tips are 12pm-10:30pm ET)."""
    return (ts - timedelta(hours=5)).date()


def week_start(ts: datetime) -> str:
    d = et_date(ts)
    return (d - timedelta(days=d.weekday())).isoformat()  # Monday


def nba_season(ts: datetime) -> int:
    d = et_date(ts)
    return d.year + 1 if d.month >= 8 else d.year


# ── probabilities + selection ──────────────────────────────────────────────

def _nb_cdf(k: int, mean: float, phi: float) -> float:
    if k < 0:
        return 0.0
    mean = max(float(mean), 1e-6)
    phi = max(float(phi), 1.0)
    tot = 0.0
    if phi <= 1.0 + 1e-6:
        for i in range(k + 1):
            tot += math.exp(i * math.log(mean) - mean - math.lgamma(i + 1))
    else:
        r = mean / (phi - 1.0)
        lp, lq, lr = math.log(1.0 / phi), math.log1p(-1.0 / phi), math.lgamma(r)
        for i in range(k + 1):
            tot += math.exp(math.lgamma(i + r) - lr - math.lgamma(i + 1) + r * lp + i * lq)
    return min(1.0, tot)


def line_probs(mean: float, sd: Optional[float], line: float) -> tuple[float, float]:
    """(P(over | no push), P(push)) under the model's negative binomial
    (var = sd^2). Conditional on no push, like V6's ``line_probabilities``,
    because ``_ev`` multiplies by (1 - push)."""
    phi = (sd * sd) / mean if sd and mean > 0 else 1.0
    if float(line).is_integer():
        k = int(line)
        below = _nb_cdf(k - 1, mean, phi)
        at = max(0.0, _nb_cdf(k, mean, phi) - below)
        over = max(0.0, 1.0 - below - at)
        return (over / (1.0 - at) if at < 1.0 else 0.5), at
    return max(0.0, 1.0 - _nb_cdf(int(math.floor(line)), mean, phi)), 0.0


def _ev(p: float, push: float, odds) -> Optional[float]:
    pay = american_payout(odds)
    if pay is None:
        return None
    win = p * (1.0 - push)
    return win * pay - (1.0 - win - push)


def _logit(p: float) -> float:
    p = min(max(p, 1e-4), 1 - 1e-4)
    return math.log(p / (1 - p))


# Selection policies. nba-v1 is "follow the model": best-EV side, every priced
# pick playable. nba-v2 anchors the model to the de-vigged market (logit blend)
# and only plays a side whose blended EV clears the threshold: the NFL board
# (2,514 real DK rows, weeks 6-13 2026) showed raw model probabilities carry
# little information beyond the price, and that the gain comes from not
# betting the noise (docs/nba/V2.md).
POLICIES = {
    "nba-v1": {"blend": 0.0, "min_ev": None},
    "nba-v2": {"blend": 0.5, "min_ev": 0.02},
}
POLICIES["nba-v3"] = POLICIES["nba-v2"]  # v3 differs from v2 only in its minutes forecast


def select(version: str, p_over: float, push: float, over_odds, under_odds) -> Optional[dict]:
    pol = POLICIES[version]
    if american_payout(over_odds) is None or american_payout(under_odds) is None:
        return None
    p_mkt = devig(over_odds, under_odds, "power")[0]
    p = p_over
    if pol["blend"]:
        p = 1.0 / (1.0 + math.exp(-((1 - pol["blend"]) * _logit(p_over) + pol["blend"] * _logit(p_mkt))))
    ev_o, ev_u = _ev(p, push, over_odds), _ev(1 - p, push, under_odds)
    side = "over" if ev_o > ev_u else "under"  # exact ties -> under (V6 convention)
    ev = ev_o if side == "over" else ev_u
    reasons = []
    if pol["min_ev"] is not None and ev < pol["min_ev"]:
        reasons.append("below_ev_threshold")
    return {"side": side, "ev": round(ev, 4), "pWin": round(p if side == "over" else 1 - p, 4),
            "pModelOver": round(p_over, 4), "pMarketOver": round(p_mkt, 4),
            "playable": not reasons, "reasons": reasons}


def select_assists(p_v1_over: float, push: float, over_odds, under_odds) -> Optional[dict]:
    """nba-ast shadow rule: frozen stack of the v1 probability on the price."""
    if american_payout(over_odds) is None or american_payout(under_odds) is None:
        return None
    p_mkt = devig(over_odds, under_odds, "power")[0]
    a, b, c = AST_COEF
    p = 1.0 / (1.0 + math.exp(-(a + b * _logit(p_v1_over) + c * _logit(p_mkt))))
    ev_o, ev_u = _ev(p, push, over_odds), _ev(1 - p, push, under_odds)
    side = "over" if ev_o > ev_u else "under"
    ev = ev_o if side == "over" else ev_u
    reasons = [] if ev >= AST_MIN_EV else ["below_ev_threshold"]
    return {"side": side, "ev": round(ev, 4), "pWin": round(p if side == "over" else 1 - p, 4),
            "playable": not reasons, "reasons": reasons}


def fetch_confirmed_starters(event_id: Optional[str], timeout: float = 20.0) -> Optional[set]:
    """ESPN athlete ids flagged ``starter`` in the event summary, or None when
    both starting fives are not posted yet (or the network is off / fails).
    Never guesses: fewer than 10 flagged starters => None."""
    if not event_id or os.environ.get("PROPMODEL_NO_NETWORK"):
        return None
    try:
        import urllib.request
        url = f"https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event={int(event_id)}"
        req = urllib.request.Request(url, headers={"User-Agent": "Fanspot-tracker/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            s = json.load(r)
    except Exception:  # noqa: BLE001 — a missing feed just means no late picks
        return None
    ids: set = set()
    teams = 0
    for t in (s.get("boxscore") or {}).get("players") or []:
        n = 0
        for grp in t.get("statistics") or []:
            for a in grp.get("athletes") or []:
                if a.get("starter") and (a.get("athlete") or {}).get("id"):
                    ids.add(str(a["athlete"]["id"]))
                    n += 1
        teams += n >= 5
    return ids if teams >= 2 and len(ids) >= 10 else None


# ── prices ─────────────────────────────────────────────────────────────────

def _snapshots_before(game: dict, until: datetime) -> list[tuple[datetime, dict]]:
    out = []
    for s in game.get("lines") or []:
        ts = parse_iso(s.get("recordedAt")) if isinstance(s, dict) else None
        if ts is not None and ts < until:
            out.append((ts, s))
    out.sort(key=lambda t: t[0])
    return out


def snapshot_prices(snap: dict) -> dict:
    """(norm player, stat) -> {player, line, over, under}; ambiguous lines dropped."""
    seen: dict = {}
    for r in snap.get("lines") or []:
        if not isinstance(r, dict):
            continue
        stat = str(r.get("stat") or "").lower()
        if stat not in TRACKED or not _is_dk(r.get("book") or "DraftKings"):
            continue
        line, over, under = _num(r.get("line")), _num(r.get("over")), _num(r.get("under"))
        if not (line and line > 0) or over is None or under is None or not r.get("player"):
            continue
        key = (norm_name(r["player"]), stat)
        seen.setdefault(key, []).append({"player": str(r["player"]), "line": line, "over": over, "under": under})
    return {k: v[0] for k, v in seen.items() if len({x["line"] for x in v}) == 1}


def game_is_nba(game: dict) -> bool:
    meta = ((game.get("pre") or {}).get("meta") or {})
    if str(meta.get("sport") or game.get("sport") or "").upper() == SPORT:
        return True
    for s in (game.get("lines") or [])[-3:]:
        for r in (s.get("lines") or []) if isinstance(s, dict) else []:
            if str((r or {}).get("stat") or "").lower() in ("rebounds", "threes"):
                return True
    return False


# ── lock ───────────────────────────────────────────────────────────────────

def _game_teams(game_key: str) -> list[str]:
    from .teams import normalize_nba_team
    parts = game_key.split("|")
    return sorted(normalize_nba_team(p) for p in parts[1:3])


def lock_game(data: dict, game_key: str, game: dict, frame, now: Optional[datetime] = None,
              origin: str = "live", stake: float = DEFAULT_STAKE, ctx_cache: Optional[dict] = None,
              v3_inputs=None) -> dict:
    """Project + lock every DK-priced player/stat of one NBA game, both versions
    (+ the shadow lines). ``v3_inputs`` = callable(game_key, gday, teams, now,
    history) -> {"availability", "lines", "skip", ...} (default: live fetch,
    :class:`propmodel.nba.v3_inputs.LiveV3Inputs`)."""
    from .model import NBA_VERSIONS, NBAContext, project_nba
    from .players import NameIndex, resolve_nba_player

    now = now or datetime.now(timezone.utc)
    summary = {"gameKey": game_key, "created": 0, "existing": 0, "skipped": None}
    kickoff = parse_iso(game.get("kickoff")) or parse_iso(((game.get("pre") or {}).get("meta") or {}).get("kickoff"))
    if kickoff is None:
        summary["skipped"] = "kickoff_unknown"
        return summary
    if origin == "live":
        if now >= kickoff:
            summary["skipped"] = "after_tipoff"
            return summary
        snaps = [(ts, s) for ts, s in _snapshots_before(game, now + timedelta(seconds=1))
                 if now - ts <= LIVE_PRICE_MAX_AGE]
        predicted_at = now
    else:
        snaps = _snapshots_before(game, kickoff)
        predicted_at = snaps[-1][0] if snaps else None
    if not snaps:
        summary["skipped"] = "no_pre_tip_prices"
        return summary
    odds_at, snap = snaps[-1]
    prices = snapshot_prices(snap)
    if not prices:
        summary["skipped"] = "no_tracked_markets"
        return summary

    gday = et_date(kickoff)
    cutoff = gday - timedelta(days=1)
    ckey = cutoff.isoformat()
    if ctx_cache is not None and ckey in ctx_cache:
        ctx, index = ctx_cache[ckey]
    else:
        ctx = NBAContext(frame, cutoff=cutoff)
        index = NameIndex(ctx.history)
        if ctx_cache is not None:
            ctx_cache.clear()  # keep one cutoff in memory
            ctx_cache[ckey] = (ctx, index)
    teams = _game_teams(game_key)
    created = []
    resolved = []  # (stat, price, resolution, team, opp) for the nba-v3 pass
    for (nkey, stat), pr in sorted(prices.items()):
        res = resolve_nba_player(index, pr["player"], None)
        if res.player_id is None or res.last_team not in teams:
            continue  # unknown / ambiguous / not on either roster: never guessed
        team = res.last_team
        opp = teams[1] if teams[0] == team else teams[0]
        resolved.append((stat, pr, res, team, opp))
        for version in VERSIONS:
            pid = pick_id(version, game_key, pr["player"], stat)
            if pid in data["picks"]:
                summary["existing"] += 1
                continue
            proj = project_nba(ctx, res.player_id, pr["player"], stat, team, opp,
                               event_date=gday, w=NBA_VERSIONS[version])
            if proj.projection is None:
                continue
            p_over, push = line_probs(proj.projection, proj.pred_sd, pr["line"])
            sel = select(version, p_over, push, pr["over"], pr["under"])
            if sel is None:
                continue
            # Essentials only: per-game fields live once in data["games"][key]
            # (expanded by expand_pick / the API route); defaults are omitted.
            rec = {
                "v": version, "g": game_key, "player": pr["player"], "pid": res.player_id,
                "team": team, "stat": stat, "proj": round(float(proj.projection), 2),
                "side": sel["side"], "line": pr["line"],
                "odds": pr["over"] if sel["side"] == "over" else pr["under"],
                "ev": sel["ev"], "pw": sel["pWin"], "status": STATUS_PENDING,
            }
            if not sel["playable"]:
                rec["bad"] = sel["reasons"]
            g0 = data["games"].get(game_key)
            if g0 is not None and g0.get("oddsAt") != odds_at.isoformat(timespec="seconds"):
                # added by a later lock: keep this pick's own capture/prediction time
                rec["oa"] = odds_at.isoformat(timespec="seconds")
                rec["pa"] = predicted_at.isoformat(timespec="seconds")
            data["picks"][pid] = rec
            data["byGame"].setdefault(game_key, []).append(pid)
            created.append(pid)
        if stat == "assists":
            pid = pick_id("nba-ast", game_key, pr["player"], stat)
            if pid in data["picks"]:
                summary["existing"] += 1
                continue
            proj = project_nba(ctx, res.player_id, pr["player"], stat, team, opp,
                               event_date=gday, w=NBA_VERSIONS["nba-v1"])
            if proj.projection is None:
                continue
            p_over, push = line_probs(proj.projection, proj.pred_sd, pr["line"])
            sel = select_assists(p_over, push, pr["over"], pr["under"])
            if sel is None:
                continue
            rec = {"v": "nba-ast", "g": game_key, "player": pr["player"], "pid": res.player_id,
                   "team": team, "stat": stat, "proj": round(float(proj.projection), 2),
                   "side": sel["side"], "line": pr["line"],
                   "odds": pr["over"] if sel["side"] == "over" else pr["under"],
                   "ev": sel["ev"], "pw": sel["pWin"], "status": STATUS_PENDING}
            if not sel["playable"]:
                rec["bad"] = sel["reasons"]
            if kickoff <= DISCOVERY_END:
                rec["ig"] = INTEGRITY_IN_SAMPLE
            g0 = data["games"].get(game_key)
            if g0 is not None and g0.get("oddsAt") != odds_at.isoformat(timespec="seconds"):
                rec["oa"] = odds_at.isoformat(timespec="seconds")
                rec["pa"] = predicted_at.isoformat(timespec="seconds")
            data["picks"][pid] = rec
            data["byGame"].setdefault(game_key, []).append(pid)
            created.append(pid)
    # nba-v3 shadow pass: after (never interleaved with) v1/v2/ast, so their
    # records and store order are exactly what they were without it.
    summary["v3"] = _lock_v3(data, game_key, resolved, teams, gday, ctx, odds_at, predicted_at,
                             now, origin, v3_inputs, created)
    # nba-unders baseline: last, from the nba-v1 picks and their own captures,
    # so every earlier record (and the store order before it) is unchanged.
    if origin == "live":
        summary["unders"] = lock_unders(data, game_key, game, now, origin="live", created=created,
                                        current_odds_at=odds_at.isoformat(timespec="seconds"))
    summary["created"] = len(created)
    if created and game_key not in data["games"]:
        data["games"][game_key] = {
            "kickoff": kickoff.isoformat(), "teams": teams, "origin": origin,
            "predictionAt": predicted_at.isoformat(timespec="seconds"),
            "oddsAt": odds_at.isoformat(timespec="seconds"), "lockedAt": now.isoformat(timespec="seconds"),
        }
    if created:
        _log(data, "lock", gameKey=game_key, created=len(created), origin=origin)
    return summary


def _lock_v3(data: dict, game_key: str, resolved: list, teams: list, gday: date, ctx, odds_at: datetime,
             predicted_at: datetime, now: datetime, origin: str, v3_inputs, created: list) -> dict:
    """Lock nba-v3 for every resolved priced player/stat (same price, nba-v2
    selection rule, same compact record). Never raises: any failure becomes a
    skip reason so the v1/v2 lock is unaffected."""
    from .model import NBA_VERSIONS, project_nba
    out: dict = {"created": 0, "existing": 0, "skipped": None}
    if origin != "live":
        out["skipped"] = "live_only"  # inputs are not recoverable point-in-time for past games
        return out
    todo = [r for r in resolved if pick_id(V3_VERSION, game_key, r[1]["player"], r[0]) not in data["picks"]]
    out["existing"] = len(resolved) - len(todo)
    if not todo:
        return out
    try:
        if v3_inputs is None:
            from .v3_inputs import LiveV3Inputs
            v3_inputs = LiveV3Inputs()
        inp = v3_inputs(game_key, gday, teams, now, ctx.history) or {}
        out["report"], out["line"] = inp.get("report") or {}, inp.get("line") or {}
        if inp.get("skip") or inp.get("availability") is None or inp.get("lines") is None:
            out["skipped"] = inp.get("skip") or "v3_inputs_unavailable"
            return out
        av, lines = inp["availability"], inp["lines"]
        stamp = odds_at.isoformat(timespec="seconds")
        g0 = data["games"].get(game_key)
        for stat, pr, res, team, opp in todo:
            proj = project_nba(ctx, res.player_id, pr["player"], stat, team, opp, lines=lines,
                               event_date=gday, w=NBA_VERSIONS[V3_VERSION], availability=av)
            if proj.projection is None:
                continue
            p_over, push = line_probs(proj.projection, proj.pred_sd, pr["line"])
            sel = select(V3_VERSION, p_over, push, pr["over"], pr["under"])
            if sel is None:
                continue
            rec = {
                "v": V3_VERSION, "g": game_key, "player": pr["player"], "pid": res.player_id,
                "team": team, "stat": stat, "proj": round(float(proj.projection), 2),
                "side": sel["side"], "line": pr["line"],
                "odds": pr["over"] if sel["side"] == "over" else pr["under"],
                "ev": sel["ev"], "pw": sel["pWin"], "status": STATUS_PENDING,
            }
            if not sel["playable"]:
                rec["bad"] = sel["reasons"]
            if g0 is not None and g0.get("oddsAt") != stamp:
                rec["oa"] = stamp
                rec["pa"] = predicted_at.isoformat(timespec="seconds")
            pid = pick_id(V3_VERSION, game_key, pr["player"], stat)
            data["picks"][pid] = rec
            data["byGame"].setdefault(game_key, []).append(pid)
            created.append(pid)
            out["created"] += 1
    except Exception as e:  # noqa: BLE001 — a shadow line must never break the lock
        out["skipped"] = f"v3_error:{type(e).__name__}"
    return out


def _same_second(ts: datetime, stamp: datetime) -> bool:
    return ts.replace(microsecond=0) == stamp.replace(microsecond=0)


def capture_price(game: dict, stamp: Optional[str], player: str, stat: str) -> tuple[Optional[dict], Optional[str]]:
    """Price of (player, stat) in the ledger capture recorded at ``stamp``
    (second precision, as ``oddsAt`` is stored). Returns (price, None) or
    (None, reason). Several captures in the same second must agree."""
    want = parse_iso(stamp)
    if want is None:
        return None, "no_odds_time"
    snaps = [s for ts, s in _snapshots_before(game or {}, datetime.max.replace(tzinfo=timezone.utc))
             if _same_second(ts, want)]
    if not snaps:
        return None, "capture_missing"
    found = {json.dumps(pr, sort_keys=True): pr for s in snaps
             for pr in [snapshot_prices(s).get((norm_name(player), stat))] if pr}
    if len(found) != 1:
        return None, "price_missing" if not found else "capture_ambiguous"
    return next(iter(found.values())), None


def lock_unders(data: dict, game_key: str, game: dict, now: datetime, origin: str = "live",
                created: Optional[list] = None, current_odds_at: Optional[str] = None) -> dict:
    """``nba-unders`` for every nba-v1 pick of one game that has none yet.

    Same prop, same capture and timestamps as the nba-v1 pick (its ``oa`` /
    the game's ``oddsAt``, or ``current_odds_at`` while the game record is
    being created in this lock), UNDER at that capture's under price, both
    prices stored. The capture is re-read from the ledger and must reproduce
    the v1 pick's line and price, else the prop is skipped (counted).

    ``origin="live"``: called by :func:`lock_game` before tip — verified.
    ``origin="backfill"``: historical simulation (``o``/``ig`` on the pick) —
    excluded from verified totals and from the prospective period."""
    out = {"created": 0, "existing": 0, "skipped": {}}
    created = created if created is not None else []
    g0 = data["games"].get(game_key)
    for pid in list(data["byGame"].get(game_key, [])):
        v1 = data["picks"].get(pid)
        if not v1 or v1.get("v") != UNDERS_SOURCE:
            continue
        uid = pick_id(UNDERS_VERSION, game_key, v1["player"], v1["stat"])
        if uid in data["picks"]:
            out["existing"] += 1
            continue
        stamp = v1.get("oa") or (g0 or {}).get("oddsAt") or current_odds_at
        pr, why = capture_price(game, stamp, v1["player"], v1["stat"])
        if pr is None or pr["line"] != v1["line"] or v1.get("odds") != pr.get(v1.get("side")):
            why = why or "capture_mismatch"
            out["skipped"][why] = out["skipped"].get(why, 0) + 1
            continue
        if american_payout(pr["under"]) is None or american_payout(pr["over"]) is None:
            out["skipped"]["unpriced"] = out["skipped"].get("unpriced", 0) + 1
            continue
        rec = {"v": UNDERS_VERSION, "g": game_key, "player": v1["player"], "pid": v1.get("pid"),
               "team": v1.get("team"), "stat": v1["stat"], "proj": v1.get("proj"), "side": "under",
               "line": pr["line"], "odds": pr["under"], "ov": pr["over"], "un": pr["under"],
               "status": STATUS_PENDING}
        for k in ("oa", "pa"):
            if k in v1:
                rec[k] = v1[k]
        if g0 is not None:
            rec["la"] = now.isoformat(timespec="seconds")  # locked after the game record
        if origin != "live":
            if (g0 or {}).get("origin") != origin:
                rec["o"] = origin
            rec["ig"] = INTEGRITY_HISTORICAL
        data["picks"][uid] = rec
        data["byGame"].setdefault(game_key, []).append(uid)
        created.append(uid)
        out["created"] += 1
    return out


def backfill_unders(data: dict, ledger: dict, now: Optional[datetime] = None,
                    game_keys: Optional[list[str]] = None) -> dict:
    """Historical simulation of ``nba-unders`` from the props/captures already
    used by nba-v1 picks, for games that have tipped (pre-tip games are left
    to the live lock). Mutates ``data``; the caller decides whether to write."""
    now = now or datetime.now(timezone.utc)
    games = ledger.get("games") or {}
    keys = sorted(game_keys or data["byGame"])
    res = {"games": 0, "created": 0, "existing": 0, "skipped": {}, "byGame": {}, "notTipped": 0, "noLedgerGame": 0}
    for key in keys:
        g = data["games"].get(key) or {}
        kick = parse_iso(g.get("kickoff"))
        if not any((data["picks"].get(i) or {}).get("v") == UNDERS_SOURCE for i in data["byGame"].get(key, [])):
            continue
        if kick is None or kick > now:
            res["notTipped"] += 1
            continue
        if key not in games:
            res["noLedgerGame"] += 1
        r = lock_unders(data, key, games.get(key) or {}, now, origin="backfill")
        res["games"] += 1
        res["created"] += r["created"]
        res["existing"] += r["existing"]
        for why, n in r["skipped"].items():
            res["skipped"][why] = res["skipped"].get(why, 0) + n
        if r["created"]:
            res["byGame"][key] = r["created"]
    if res["created"]:
        _log(data, "backfill_unders", created=res["created"], games=len(res["byGame"]))
    return res


def run_backfill_unders(ledger_file=None, tracker_file=None, dry_run: bool = True,
                        now: Optional[datetime] = None, game_keys: Optional[list[str]] = None) -> dict:
    """CLI entry: ``--dry-run`` computes on an in-memory copy and writes nothing."""
    led = read_ledger(ledger_file)
    tpath = tracker_path(tracker_file)
    with _FileLock(tpath):
        data = read_tracker(tpath)
        res = backfill_unders(data, led, now=now, game_keys=game_keys)
        if res["created"] and not dry_run:
            write_tracker(data, tpath)
    return {"ok": True, "dryRun": dry_run, "tracker": str(tpath), "integrity": INTEGRITY_HISTORICAL,
            "origin": "backfill", **{k: v for k, v in res.items() if k != "byGame"},
            "gamesWithNewPicks": len(res["byGame"])}


def lock_late(data: dict, game_key: str, game: dict, frame, starters: Optional[set],
              now: Optional[datetime] = None, ctx_cache: Optional[dict] = None) -> dict:
    """nba-starter shadow picks for one game, from a capture taken after the
    starting lineups were posted. Live only; a no-op unless (a) tip-off is
    within LATE_WINDOW, (b) ESPN has both starting fives, and (c) a DK capture
    no older than LATE_PRICE_MAX_AGE exists."""
    from .model import NBA_VERSIONS, NBAContext, project_nba
    from .players import NameIndex, resolve_nba_player

    now = now or datetime.now(timezone.utc)
    summary = {"gameKey": game_key, "created": 0, "existing": 0, "skipped": None, "late": True}
    kickoff = parse_iso(game.get("kickoff")) or parse_iso(((game.get("pre") or {}).get("meta") or {}).get("kickoff"))
    if kickoff is None:
        summary["skipped"] = "kickoff_unknown"
        return summary
    if now >= kickoff:
        summary["skipped"] = "after_tipoff"
        return summary
    if kickoff - now > LATE_WINDOW:
        summary["skipped"] = "too_early"
        return summary
    if not starters:
        summary["skipped"] = "lineups_not_posted"
        return summary
    snaps = [(ts, s) for ts, s in _snapshots_before(game, now + timedelta(seconds=1))
             if now - ts <= LATE_PRICE_MAX_AGE]
    if not snaps:
        summary["skipped"] = "no_fresh_prices"
        return summary
    odds_at, snap = snaps[-1]
    prices = snapshot_prices(snap)
    gday = et_date(kickoff)
    cutoff = gday - timedelta(days=1)
    ckey = cutoff.isoformat()
    if ctx_cache is not None and ckey in ctx_cache:
        ctx, index = ctx_cache[ckey]
    else:
        ctx = NBAContext(frame, cutoff=cutoff)
        index = NameIndex(ctx.history)
        if ctx_cache is not None:
            ctx_cache.clear()
            ctx_cache[ckey] = (ctx, index)
    teams = _game_teams(game_key)
    created = []
    for (nkey, stat), pr in sorted(prices.items()):
        if stat not in STARTER_STATS or american_payout(pr["over"]) is None:
            continue
        res = resolve_nba_player(index, pr["player"], None)
        if res.player_id is None or res.last_team not in teams or str(res.player_id) not in starters:
            continue
        pid = pick_id("nba-starter", game_key, pr["player"], stat)
        if pid in data["picks"]:
            summary["existing"] += 1
            continue
        team = res.last_team
        opp = teams[1] if teams[0] == team else teams[0]
        proj = project_nba(ctx, res.player_id, pr["player"], stat, team, opp,
                           event_date=gday, w=NBA_VERSIONS["nba-v2"])
        if proj.projection is None or (proj.inputs or {}).get("is_starter") is not False:
            continue  # only players the model still treats as bench
        data["picks"][pid] = {
            "v": "nba-starter", "g": game_key, "player": pr["player"], "pid": res.player_id, "team": team,
            "stat": stat, "proj": round(float(proj.projection), 2), "side": "over", "line": pr["line"],
            "odds": pr["over"], "status": STATUS_PENDING,
            "oa": odds_at.isoformat(timespec="seconds"), "pa": now.isoformat(timespec="seconds"),
        }
        data["byGame"].setdefault(game_key, []).append(pid)
        created.append(pid)
    summary["created"] = len(created)
    if created and game_key not in data["games"]:
        data["games"][game_key] = {
            "kickoff": kickoff.isoformat(), "teams": teams, "origin": "live",
            "predictionAt": now.isoformat(timespec="seconds"),
            "oddsAt": odds_at.isoformat(timespec="seconds"), "lockedAt": now.isoformat(timespec="seconds"),
        }
    if created:
        _log(data, "lock_late", gameKey=game_key, created=len(created))
    return summary


# ── settle ─────────────────────────────────────────────────────────────────

def box_for_game(frame, kickoff: datetime, teams: Iterable[str]):
    """Rows of the official ESPN box score for this game (None when not in yet)."""
    import pandas as pd
    if frame is None or frame.empty:
        return None
    day = pd.Timestamp(et_date(kickoff))
    tset = set(teams)
    g = frame[(frame["game_date"] == day) & frame["team"].isin(tset) & frame["opponent"].isin(tset)]
    if g.empty or g["team"].nunique() < 2:
        return None
    return g


def settle_pick(pick: dict, box, kickoff: Optional[datetime], now: datetime,
                game_status: Optional[str] = None) -> bool:
    """Settle one compact pick in place (``status``/``actual``/``set``)."""
    before = json.dumps([pick.get("status"), pick.get("actual"), pick.get("set")], sort_keys=True)
    if (pick.get("set") or {}).get("src") == "manual":
        return False
    status, actual, st = STATUS_PENDING, None, None
    gs = (game_status or "").lower()
    if gs in ("canceled", "cancelled"):
        status, st = STATUS_VOID, {"src": "game_status", "note": "game canceled"}
    elif gs == "postponed":
        status, st = STATUS_AWAITING, {"src": "game_status", "note": "game postponed — verify DraftKings rules"}
    elif box is not None:
        rows = box[box["player_id"].astype(str) == str(pick.get("pid"))]
        mins = _num(rows.iloc[0]["minutes"]) if not rows.empty else None
        played_stats = not rows.empty and any(_num(rows.iloc[0][c]) for c in STAT_COL.values())
        if rows.empty:
            # Not in the box score at all: participation unverified (NFL contract) —
            # never auto-voided, never counted. Resolve manually if needed.
            status, st = STATUS_AWAITING, {"src": "espn_box_score",
                                           "note": "player not in the box score — participation unverified"}
        elif bool(rows.iloc[0]["dnp"]) or not ((mins or 0) > 0 or (mins is None and played_stats)):
            status, st = STATUS_VOID, {"src": "espn_box_score", "note": "did not play — DraftKings voids the prop"}
        else:
            val = _num(rows.iloc[0][STAT_COL[pick["stat"]]])
            if val is None:
                status, st = STATUS_AWAITING, {"src": "espn_box_score", "note": "stat missing from the box score"}
            else:
                actual = val
                status = outcome(pick["side"], float(pick["line"]), val)  # routine: no metadata stored
    elif kickoff is not None and now > kickoff + timedelta(hours=48):
        status, st = STATUS_AWAITING, {"note": "no final box score 48h after tip-off"}
    if pick.get("status") in SETTLED_STATUSES and status not in SETTLED_STATUSES and gs != "postponed":
        return False  # an incomplete source never un-settles a pick (same rule as the NFL tracker)
    pick["status"] = status
    if actual is None:
        pick.pop("actual", None)
    else:
        pick["actual"] = actual
    if st:
        pick["set"] = st
    else:
        pick.pop("set", None)
    return before != json.dumps([pick.get("status"), pick.get("actual"), pick.get("set")], sort_keys=True)


def settle_game(data: dict, game_key: str, frame, now: Optional[datetime] = None,
                game_status: Optional[str] = None) -> dict:
    now = now or datetime.now(timezone.utc)
    ids = data["byGame"].get(game_key, [])
    changed = 0
    if ids:
        g = data["games"].get(game_key) or {}
        kick = parse_iso(g.get("kickoff"))
        box = box_for_game(frame, kick, g.get("teams") or []) if kick else None
        for pid in ids:
            p = data["picks"].get(pid)
            if not p or (box is None and not game_status and p["status"] not in (STATUS_PENDING, STATUS_AWAITING)):
                continue  # a settled pick is only ever re-checked against a box score
            if settle_pick(p, box, kick, now, game_status=game_status):
                changed += 1
    if changed:
        _log(data, "settle", gameKey=game_key, changed=changed)
    return {"gameKey": game_key, "changed": changed}


# ── frame + high-level ops ─────────────────────────────────────────────────

def load_frame(cache_dir: Path, seasons: Iterable[int], fetch: bool = True):
    """ESPN NBA box-score frame for ``seasons`` (cached; fetch=False reads cache only)."""
    import pandas as pd
    if fetch and not os.environ.get("PROPMODEL_NO_NETWORK"):
        from .fetcher import load_nba_frame
        f = load_nba_frame(sorted(set(seasons)), cache_dir=cache_dir)
    else:
        frames = []
        for s in sorted(set(seasons)):
            p = Path(cache_dir) / "nba" / f"frame_{s}.pkl"
            if p.exists():
                b = pd.read_pickle(p)
                frames.append(b["frame"] if isinstance(b, dict) else b)
        f = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame()
    if not f.empty:
        f = f.drop_duplicates(subset=["game_id", "player_id"], keep="last").reset_index(drop=True)
        f["game_date"] = pd.to_datetime(f["game_date"])
    return f


def _seasons_for(keys: Iterable[str]) -> list[int]:
    out = set()
    for k in keys:
        d = datetime.strptime(k.split("|")[0], "%Y%m%d").date()
        s = d.year + 1 if d.month >= 8 else d.year
        out.update({s - 1, s})  # previous season feeds the player prior
    return sorted(out)


def run_lock_late(game_key: str, event_id: Optional[str], ledger_file=None, tracker_file=None,
                  cache_dir: Optional[Path] = None, now: Optional[datetime] = None, fetch: bool = True,
                  starters: Optional[set] = None) -> dict:
    """Late (post-lineup) lock of one NBA game. Cheap no-op when it is too
    early, too late, or lineups are not posted."""
    led = read_ledger(ledger_file)
    game = led["games"].get(game_key)
    if not game:
        return {"ok": True, "results": [{"gameKey": game_key, "skipped": "no_ledger_game", "late": True}]}
    now = now or datetime.now(timezone.utc)
    kickoff = parse_iso(game.get("kickoff"))
    if kickoff is None or now >= kickoff or kickoff - now > LATE_WINDOW:
        return {"ok": True, "results": [{"gameKey": game_key, "skipped": "outside_late_window", "late": True}]}
    if starters is None:
        starters = fetch_confirmed_starters(event_id)
    if not starters:
        return {"ok": True, "results": [{"gameKey": game_key, "skipped": "lineups_not_posted", "late": True}]}
    tpath = tracker_path(tracker_file)
    frame = load_frame(cache_dir or Path(__file__).resolve().parents[2] / "cache", _seasons_for([game_key]), fetch=fetch)
    with _FileLock(tpath):
        data = read_tracker(tpath)
        res = lock_late(data, game_key, game, frame, starters, now=now)
        if res.get("created"):
            write_tracker(data, tpath)
    return {"ok": True, "results": [res]}


def run_lock(game_keys: Optional[list[str]] = None, origin: str = "live", ledger_file=None,
             tracker_file=None, cache_dir: Optional[Path] = None, now: Optional[datetime] = None,
             fetch: bool = True, event_id: Optional[str] = None) -> dict:
    led = read_ledger(ledger_file)
    keys = game_keys or sorted(k for k, g in led["games"].items() if game_is_nba(g))
    keys = [k for k in keys if k in led["games"]]
    tpath = tracker_path(tracker_file)
    results = []
    if not keys:
        return {"ok": True, "results": results}
    frame = load_frame(cache_dir or Path(__file__).resolve().parents[2] / "cache", _seasons_for(keys), fetch=fetch)
    v3_inputs = None
    if origin == "live":
        from .v3_inputs import LiveV3Inputs
        v3_inputs = LiveV3Inputs(cache_dir, event_ids={keys[0]: event_id} if event_id and len(keys) == 1 else None)
    with _FileLock(tpath):
        data = read_tracker(tpath)
        ctx_cache: dict = {}
        for key in sorted(keys):  # date order => one context per cutoff
            results.append(lock_game(data, key, led["games"][key], frame, now=now, origin=origin,
                                     ctx_cache=ctx_cache, v3_inputs=v3_inputs))
        if any(r.get("created") for r in results):
            write_tracker(data, tpath)
    return {"ok": True, "results": results}


def run_settle(game_keys: Optional[list[str]] = None, tracker_file=None, cache_dir: Optional[Path] = None,
               now: Optional[datetime] = None, fetch: bool = True, game_status: Optional[dict] = None) -> dict:
    tpath = tracker_path(tracker_file)
    data = read_tracker(tpath)
    keys = game_keys or sorted(k for k, ids in data["byGame"].items()
                               if any((data["picks"].get(i) or {}).get("status") in (STATUS_PENDING, STATUS_AWAITING)
                                      for i in ids))
    keys = [k for k in keys if k in data["byGame"]]
    if not keys:
        return {"ok": True, "results": []}
    frame = load_frame(cache_dir or Path(__file__).resolve().parents[2] / "cache", _seasons_for(keys), fetch=fetch)
    with _FileLock(tpath):
        data = read_tracker(tpath)
        results = [settle_game(data, k, frame, now=now, game_status=(game_status or {}).get(k)) for k in keys]
        if any(r["changed"] for r in results):
            write_tracker(data, tpath)
    return {"ok": True, "results": results}


def summary(data: dict, version: Optional[str] = None, pool: str = "playable",
            integrity: Optional[str] = None) -> dict:
    """Totals for one version. Historical-simulation picks are never part of
    them; pass ``integrity=INTEGRITY_HISTORICAL`` to total those alone."""
    picks = [p for p in data["picks"].values() if (not version or p["v"] == version)
             and (p.get("ig") == INTEGRITY_HISTORICAL) == (integrity == INTEGRITY_HISTORICAL)]
    if pool == "playable":
        picks = [p for p in picks if not p.get("bad")]
    settled = [p for p in picks if p["status"] in (STATUS_WON, STATUS_LOST, STATUS_PUSH)]
    prof = 0.0
    for p in settled:
        if p["status"] == STATUS_WON:
            pay = american_payout(p["odds"])
            prof += (pay or 0) * DEFAULT_STAKE
        elif p["status"] == STATUS_LOST:
            prof -= DEFAULT_STAKE
    staked = sum(DEFAULT_STAKE for p in settled)
    return {"picks": len(picks), "settled": len(settled),
            "won": sum(p["status"] == STATUS_WON for p in settled),
            "lost": sum(p["status"] == STATUS_LOST for p in settled),
            "push": sum(p["status"] == STATUS_PUSH for p in settled),
            "net": round(prof, 2), "roi": (prof / staked) if staked else None}
