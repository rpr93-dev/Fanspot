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
    DEFAULT_STAKE, STATUS_AWAITING, STATUS_LOST, STATUS_PENDING, STATUS_PUSH, STATUS_VOID,
    STATUS_WON, _FileLock, _is_dk, _num, norm_name, outcome,
)
from ..v6.odds import american_payout, devig

SPORT = "NBA"
TRACKED = ("points", "rebounds", "assists", "threes")
STAT_COL = {"points": "pts", "rebounds": "reb", "assists": "ast", "threes": "fg3m"}
VERSIONS = ("nba-v1", "nba-v2")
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
        "lockedAt": g.get("lockedAt"), "stake": DEFAULT_STAKE,
        "confidence": {"pWin": p.get("pw"), "ev": p.get("ev")},
        "playable": not p.get("bad"), "invalidReasons": p.get("bad") or [], "headline": False,
        "origin": g.get("origin"), "excluded": None, "integrity": "verified",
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
              origin: str = "live", stake: float = DEFAULT_STAKE, ctx_cache: Optional[dict] = None) -> dict:
    """Project + lock every DK-priced player/stat of one NBA game, both versions."""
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
        # Backfill replays finished history only: an upcoming game must be
        # locked live (fresh price near tip), never from an old capture.
        if now < kickoff:
            summary["skipped"] = "not_started"
            return summary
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
    for (nkey, stat), pr in sorted(prices.items()):
        res = resolve_nba_player(index, pr["player"], None)
        if res.player_id is None or res.last_team not in teams:
            continue  # unknown / ambiguous / not on either roster: never guessed
        team = res.last_team
        opp = teams[1] if teams[0] == team else teams[0]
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


def run_lock(game_keys: Optional[list[str]] = None, origin: str = "live", ledger_file=None,
             tracker_file=None, cache_dir: Optional[Path] = None, now: Optional[datetime] = None,
             fetch: bool = True) -> dict:
    led = read_ledger(ledger_file)
    keys = game_keys or sorted(k for k, g in led["games"].items() if game_is_nba(g))
    keys = [k for k in keys if k in led["games"]]
    tpath = tracker_path(tracker_file)
    results = []
    if not keys:
        return {"ok": True, "results": results}
    frame = load_frame(cache_dir or Path(__file__).resolve().parents[2] / "cache", _seasons_for(keys), fetch=fetch)
    with _FileLock(tpath):
        data = read_tracker(tpath)
        ctx_cache: dict = {}
        for key in sorted(keys):  # date order => one context per cutoff
            results.append(lock_game(data, key, led["games"][key], frame, now=now, origin=origin,
                                     ctx_cache=ctx_cache))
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


def summary(data: dict, version: Optional[str] = None, pool: str = "playable") -> dict:
    picks = [p for p in data["picks"].values() if not version or p["v"] == version]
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
