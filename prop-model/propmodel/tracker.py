"""Simulated betting performance tracker (NFL prop model, V3 and V4).

SIMULATION ONLY. Nothing here places, routes or automates a wager. A "pick"
is a hypothetical flat-stake straight bet on one published model prediction at
the DraftKings line and American price recorded before kickoff.

Store
-----
``<prop-model>/tracker/tracker.json`` (git-ignored, same conventions as the
game-day ledger: JSON, atomic tmp+rename writes). Shape::

    {"version": 1,
     "picks":  {pick_id: {...}},          # primary index (unique id)
     "byGame": {game_key: [pick_id, ...]}, # secondary index
     "log":    [...]}                      # capped audit trail

Lock policy
-----------
A pick is derived ONLY from records timestamped strictly before kickoff:

1. the game's pre-game model snapshot in the ledger (``pre.rows`` = V3,
   ``pre.meta.v6Rows`` = V6, the standard) — its ``recordedAt`` is the
   prediction time and must be < kickoff;
2. a DraftKings O/U line with BOTH American prices for that player+stat:
   (a) the line/prices captured on the snapshot row itself (odds time =
   prediction time), else (b) the first banked DK capture at/after the
   prediction time and before kickoff, else (c) the latest DK capture within
   12 h before the prediction time.

The pick id is ``sha256(version|game|player|stat)`` so re-running the lock
(model refresh, hourly cron, retries, backfill) can never create a duplicate,
and an existing pick is never rewritten: LOCKED_FIELDS are immutable; only
settlement fields change afterwards.

Settlement
----------
Deterministic from the inputs (so idempotent): final actuals recorded in the
ledger (ESPN box score, DNP-as-null) and — when available — the nflverse
weekly frame as the official/corrected source. Missing statistics are never
read as zero: no box-score line => ``awaiting_verification``. Canceled games
=> ``void``; postponed => ``awaiting_verification``. A later official value
that differs re-settles the pick and appends a ``corrections`` entry; a source
that goes missing or ambiguous never un-settles one. Profit is always
recomputed from status + recorded odds, never accumulated.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import threading
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable, Optional

from .ledger import parse_iso, read_ledger, utcnow_iso
from .teams import tracker_team_code

LOCK = threading.Lock()
TRACKER_FILENAME = "tracker.json"
MAX_LOG = 2000
DEFAULT_STAKE = 100.0

STATUS_PENDING = "pending"
STATUS_WON = "won"
STATUS_LOST = "lost"
STATUS_PUSH = "push"
STATUS_VOID = "void"
STATUS_AWAITING = "awaiting_verification"
SETTLED_STATUSES = (STATUS_WON, STATUS_LOST, STATUS_PUSH, STATUS_VOID)
STATUSES = (STATUS_PENDING, STATUS_WON, STATUS_LOST, STATUS_PUSH, STATUS_VOID, STATUS_AWAITING)

# Markets the tracker can settle from the recorded box score. The model's
# anytime-TD total ("tds") has no standard O/U DK market for non-QBs, and a QB
# "tds" row priced on a passing_tds market would be settled on the wrong stat
# (the box-score total includes rushing TDs) — excluded rather than misgraded.
TRACKED_STATS = ("passing_yards", "rushing_yards", "receiving_yards", "receptions")
STAT_ALIASES = {
    "passing_yards": ("passing_yards", "pass_yds", "pass_yards"),
    "rushing_yards": ("rushing_yards", "rush_yds", "rush_yards"),
    "receiving_yards": ("receiving_yards", "rec_yds", "rec_yards"),
    "receptions": ("receptions",),
}

# Fields frozen at lock time. Settlement may never touch them.
LOCKED_FIELDS = (
    "id", "modelVersion", "sport", "season", "week", "weekStart", "gameKey", "eventId",
    "kickoff", "player", "team", "stat", "projection", "side", "line", "odds", "overOdds",
    "underOdds", "book", "predictionAt", "oddsAt", "oddsSource", "lockedAt", "stake",
    "confidence", "playable", "invalidReasons", "headline", "config", "origin", "excluded",
)

# Data-integrity policy (2026-12 audit). Pre-game snapshots produced by a
# CLI that dated stats_player rows with the legacy Sep-8 synthesis could
# include the target week's own box score (Muse: the published Week-6 64.3%
# was 49.9% once corrected). Snapshots now carry meta.cutoffPolicy; picks from
# snapshots without it are annotated, never deleted or rewritten, and are
# excluded from the VERIFIED view.
CUTOFF_POLICY = "schedule-v2"
# Leakage-safe policies whose snapshots count as verified: V5's dated cutoff
# and V6's point-in-time builder (propmodel/v6, handoff §12).
VERIFIED_POLICIES = frozenset({CUTOFF_POLICY, "v6-pit"})
INTEGRITY_VERIFIED = "verified"
INTEGRITY_PRE_FIX = "unverified_pre_cutoff_fix"

# Shadow policy "jump" (2026-12 research, prop-model/docs/EDGE_RESEARCH_2026-12.md):
# bet the UNDER when DraftKings posts a line at least JUMP_RATIO x the same
# player's closing line for that stat in his most recent listed game. Found
# post hoc on weeks 6-14 (+13 % ROI, n=268, did not replicate in the NBA), so
# it is a HYPOTHESIS: everything up to JUMP_DISCOVERY_END is in-sample and the
# rule (ratio, stats, one bet per player-game) is frozen here.
JUMP_VERSION = "jump"
JUMP_RATIO = 1.25
JUMP_STATS = ("receiving_yards", "rushing_yards", "receptions")  # priority order
JUMP_DISCOVERY_END = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
INTEGRITY_IN_SAMPLE_DISCOVERY = "in_sample_discovery"

V3_HEADLINE_COUNT = 3  # the panel's "Best edges" strip shows the top 3
_DK_RE = re.compile(r"draftkings|(^|\s)dk(\s|$)", re.I)
_SUFFIX = {"jr", "sr", "ii", "iii", "iv", "v"}


# ── paths / io ─────────────────────────────────────────────────────────────

def tracker_path(base: Optional[Path] = None) -> Path:
    if base is not None:
        return Path(base)
    return Path(__file__).resolve().parents[1] / "tracker" / TRACKER_FILENAME


def read_tracker(path: Optional[Path] = None) -> dict:
    path = Path(path) if path else tracker_path()
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("picks"), dict):
            data.setdefault("byGame", {})
            data.setdefault("log", [])
            return data
    except (FileNotFoundError, json.JSONDecodeError):
        pass
    return {"version": 1, "picks": {}, "byGame": {}, "log": []}


class _FileLock:
    """Cross-process exclusive lock via an O_EXCL lock file (cron + web server
    both write the tracker). Stale locks (> 120 s) are broken."""

    def __init__(self, target: Path, timeout: float = 30.0):
        self.lock = Path(str(target) + ".lock")
        self.timeout = timeout

    def __enter__(self):
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        start = time.time()
        while True:
            try:
                fd = os.open(str(self.lock), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, str(os.getpid()).encode())
                os.close(fd)
                return self
            except FileExistsError:
                try:
                    if time.time() - self.lock.stat().st_mtime > 120:
                        self.lock.unlink(missing_ok=True)
                        continue
                except FileNotFoundError:
                    continue
                if time.time() - start > self.timeout:
                    raise TimeoutError(f"tracker lock busy: {self.lock}")
                time.sleep(0.05)

    def __exit__(self, *exc):
        try:
            self.lock.unlink(missing_ok=True)
        except OSError:
            pass


def write_tracker(data: dict, path: Optional[Path] = None) -> Path:
    path = Path(path) if path else tracker_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tracker-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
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


# ── helpers ────────────────────────────────────────────────────────────────

def norm_name(name: str) -> str:
    n = unicodedata.normalize("NFD", str(name or ""))
    n = "".join(c for c in n if unicodedata.category(c) != "Mn").lower()
    n = re.sub(r"[^a-z0-9 ]", "", n)
    toks = [t for t in n.split() if t not in _SUFFIX]
    return " ".join(toks)


def pick_id(version: str, game_key: str, player: str, stat: str) -> str:
    raw = f"{version}|{game_key}|{norm_name(player)}|{stat}"
    return hashlib.sha256(raw.encode()).hexdigest()[:20]


def american_profit(odds: float | None, stake: float) -> float | None:
    """Profit on a WIN at American odds for ``stake``."""
    if odds is None:
        return None
    a = float(odds)
    if a >= 100:
        return stake * a / 100.0
    if a <= -100:
        return stake * 100.0 / abs(a)
    return None


def pick_profit(pick: dict, stake: float | None = None) -> float | None:
    """Settled profit (None while unsettled). Pushes/voids = 0."""
    stake = float(pick.get("stake") or DEFAULT_STAKE) if stake is None else float(stake)
    st = pick.get("status")
    if st == STATUS_WON:
        p = american_profit(pick.get("odds"), stake)
        return None if p is None else round(p, 2)
    if st == STATUS_LOST:
        return round(-stake, 2)
    if st in (STATUS_PUSH, STATUS_VOID):
        return 0.0
    return None


def week_start(kickoff: datetime) -> str:
    """NFL betting week key: the Tuesday (US/Eastern, approximated UTC-5)
    on or before kickoff. Thursday-Monday games share one key."""
    et = kickoff - timedelta(hours=5)
    d = et.date()
    return (d - timedelta(days=(d.weekday() - 1) % 7)).isoformat()


def nfl_season(kickoff: datetime) -> int:
    et = kickoff - timedelta(hours=5)
    return et.year if et.month >= 3 else et.year - 1


def _is_dk(book: Any) -> bool:
    return bool(book) and bool(_DK_RE.search(str(book)))


def _num(v) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f else None


def _game_kickoff(game: dict) -> Optional[datetime]:
    k = parse_iso(game.get("kickoff"))
    if k is None:
        k = parse_iso(((game.get("pre") or {}).get("meta") or {}).get("kickoff"))
    return k


# ── price resolution ───────────────────────────────────────────────────────

def _row_price(row: dict) -> Optional[dict]:
    line, over, under = _num(row.get("line")), _num(row.get("over")), _num(row.get("under"))
    if line and line > 0 and over is not None and under is not None and _is_dk(row.get("book")):
        return {"line": line, "over": over, "under": under, "book": "DraftKings"}
    return None


def _snapshot_price(snap: dict, player: str, stat: str) -> Optional[dict]:
    want = norm_name(player)
    aliases = STAT_ALIASES.get(stat, (stat,))
    hits = []
    for r in snap.get("lines") or []:
        if not isinstance(r, dict) or str(r.get("stat") or "").lower() not in aliases:
            continue
        if norm_name(r.get("player")) != want:
            continue
        p = _row_price(r)
        if p:
            hits.append(p)
    lines = {h["line"] for h in hits}
    if len(lines) != 1:  # none, or ambiguous (several distinct lines) => no price
        return None
    return hits[0]


def resolve_price(game: dict, row: dict, predicted_at: datetime, kickoff: datetime) -> Optional[dict]:
    """Locked price for one prediction row per the documented lock policy."""
    p = _row_price(row)
    if p:
        return {**p, "oddsAt": predicted_at.isoformat(), "oddsSource": "snapshot_row"}
    snaps = []
    for s in game.get("lines") or []:
        ts = parse_iso(s.get("recordedAt")) if isinstance(s, dict) else None
        if ts is not None and ts < kickoff:
            snaps.append((ts, s))
    snaps.sort(key=lambda t: t[0])
    for ts, s in snaps:
        if ts >= predicted_at:
            hit = _snapshot_price(s, row["player"], row["stat"])
            if hit:
                return {**hit, "oddsAt": ts.isoformat(), "oddsSource": "line_capture_after"}
    for ts, s in reversed(snaps):
        if ts < predicted_at and predicted_at - ts <= timedelta(hours=12):
            hit = _snapshot_price(s, row["player"], row["stat"])
            if hit:
                return {**hit, "oddsAt": ts.isoformat(), "oddsSource": "line_capture_before"}
    return None


def prev_line_index(ledger: dict) -> dict:
    """(norm player, stat) -> [(kickoff, closing DK line), ...] sorted by kickoff.

    Closing line = the game's frozen ``finalLines`` (else its last pre-kickoff
    capture). Used only by the "jump" shadow policy to find a player's previous
    posted line; ambiguous markets (several distinct lines) are skipped."""
    alias = {a: st for st, al in STAT_ALIASES.items() for a in al}
    out: dict = {}
    for game in (ledger.get("games") or {}).values():
        kick = _game_kickoff(game)
        if kick is None:
            continue
        snap = game.get("finalLines")
        if not snap:
            pre = [(parse_iso(x.get("recordedAt")), x) for x in (game.get("lines") or []) if isinstance(x, dict)]
            pre = [(t, x) for t, x in pre if t is not None and t < kick]
            snap = max(pre, key=lambda t: t[0])[1] if pre else None
        if not snap:
            continue
        seen: dict = {}
        for r in snap.get("lines") or []:
            if not isinstance(r, dict):
                continue
            st = alias.get(str(r.get("stat") or "").lower())
            pr = _row_price(r) if st else None
            if pr:
                seen.setdefault((norm_name(r.get("player")), st), set()).add(pr["line"])
        for key, lines in seen.items():
            if len(lines) == 1:
                out.setdefault(key, []).append((kick, next(iter(lines))))
    for v in out.values():
        v.sort(key=lambda t: t[0])
    return out


def _jump_pick(row: dict, price: dict, prev_lines: dict, kickoff: datetime) -> Optional[dict]:
    """Under when today's line >= JUMP_RATIO x the player's previous closing line."""
    if row.get("stat") not in JUMP_STATS:
        return None
    hist = [ln for k, ln in prev_lines.get((norm_name(row["player"]), row["stat"]), [])
            if k < kickoff and nfl_season(k) == nfl_season(kickoff)]
    if not hist or hist[-1] <= 0:
        return None
    ratio = price["line"] / hist[-1]
    if ratio < JUMP_RATIO:
        return None
    return {"side": "under", "playable": True, "reasons": [],
            "confidence": {"rule": "line_jump_under", "prevLine": hist[-1], "ratio": round(ratio, 3)},
            "rank": ratio, "pWin": None, "ev": None}


# ── lock ───────────────────────────────────────────────────────────────────

def _v3_pick(row: dict, price: dict) -> dict:
    from .model import _normal_cdf  # V3's own probability (normal around projection)
    proj = float(row["projection"])
    side = "over" if proj >= price["line"] else "under"
    sd = _num(row.get("pred_sd"))
    p_over = 0.5 if not sd or sd <= 0 else 1.0 - _normal_cdf(price["line"], proj, sd)
    p_side = p_over if side == "over" else 1.0 - p_over
    return {"side": side, "playable": True, "reasons": [],
            "confidence": {"pickPct": round(p_side * 100), "label": row.get("confidence")},
            "rank": p_side}



def _v6_pick(row: dict, price: dict) -> Optional[dict]:
    """V6 rows carry conformal quantiles; probabilities are recomputed at the
    LOCKED line/price with V6's push-aware CDF and EV selection."""
    from .v6.config import V6Config
    from .v6.models import line_probabilities
    from .v6.selection import select
    # API/pre-snapshot rows carry the V6 payload under ``v6``; the older
    # tracker fixtures put quantiles at the top level. Accept both shapes.
    v6 = row.get("v6") or {}
    qd = row.get("quantiles") or v6.get("quantiles") or {}
    if not qd:
        return None
    cfg = V6Config()
    taus = sorted(float(k) for k in qd)
    qv = [float(qd[f"{t:.2f}"]) if f"{t:.2f}" in qd else float(qd[str(t)]) for t in taus]
    pl = line_probabilities(qv, taus, price["line"])
    point = row.get("point") or v6.get("point") or {}
    sel = select(pl["over"], pl["push"], price["line"], price["over"], price["under"],
                 float(point.get("mean", row.get("projection"))), float(point.get("median", row.get("projection"))),
                 tie_side=cfg.ev_tie_side, devig_method=cfg.devig_method)
    if sel["side"] is None:
        return None
    p_side = pl["over"] if sel["side"] == "over" else 1 - pl["over"]
    return {"side": sel["side"], "playable": sel["playable"], "reasons": sel["reasons"],
            "confidence": {"pWinRaw": round(p_side, 4), "ev": None if sel["ev"] is None else round(sel["ev"], 4),
                           "edgeMean": sel["edge_mean"], "edgeMedian": sel["edge_median"],
                           "pMarketOver": sel["p_market_over"], "pPush": round(pl["push"], 6)},
            "rank": sel["ev"] if sel["ev"] is not None else -9, "pWin": p_side, "ev": sel["ev"]}


def _v7_pick(row: dict, price: dict) -> Optional[dict]:
    """V7: V6's quantiles -> push-aware P(over) at the LOCKED line, then the
    frozen market-anchored calibration + EV gate (propmodel/v7.py)."""
    from .v6.models import line_probabilities
    from . import v7
    v6 = row.get("v6") or {}
    qd = row.get("quantiles") or v6.get("quantiles") or {}
    if not qd:
        return None
    taus = sorted(float(k) for k in qd)
    qv = [float(qd[f"{t:.2f}"]) if f"{t:.2f}" in qd else float(qd[str(t)]) for t in taus]
    pl = line_probabilities(qv, taus, price["line"])
    sel = v7.select(pl["over"], pl["push"], price["over"], price["under"])
    if sel is None:
        return None
    p_side = sel["p_cal_over"] if sel["side"] == "over" else 1 - sel["p_cal_over"]
    return {"side": sel["side"], "playable": sel["playable"], "reasons": sel["reasons"],
            "confidence": {"pWinCal": round(p_side, 4), "ev": round(sel["ev"], 4),
                           "pModelOver": round(sel["p_model_over"], 4),
                           "pMarketOver": round(sel["p_market_over"], 4), "calibration": v7.CAL_VERSION},
            "rank": sel["ev"], "pWin": p_side, "ev": sel["ev"]}


def _unders_pick(row: dict, price: dict) -> dict:
    """Baseline: the under at the locked price, no model involved."""
    return {"side": "under", "playable": True, "reasons": [], "confidence": {"baseline": "all_unders"},
            "rank": 0.0, "pWin": None, "ev": None}


def lock_game(data: dict, game_key: str, game: dict, now: Optional[datetime] = None,
              week: Optional[int] = None, event_id: Optional[str] = None,
              origin: str = "live", stake: float = DEFAULT_STAKE,
              prev_lines: Optional[dict] = None) -> dict:
    """Create tracker picks for one ledger game. Returns a summary dict."""
    now = now or datetime.now(timezone.utc)
    kickoff = _game_kickoff(game)
    pre = game.get("pre") or {}
    predicted_at = parse_iso(pre.get("recordedAt"))
    summary = {"gameKey": game_key, "created": 0, "existing": 0, "unpriced": 0, "skipped": None}
    if kickoff is None:
        summary["skipped"] = "kickoff_unknown"
        return summary
    if not pre or predicted_at is None:
        summary["skipped"] = "no_prediction_snapshot"
        return summary
    if predicted_at >= kickoff:
        summary["skipped"] = "prediction_after_kickoff"
        return summary
    meta = pre.get("meta") or {}
    # V6 is the standard; V3 rows remain only for touchdown markets. The full
    # model table (pre.rows) includes V6 rows too, so filter those out of the
    # V3 set. Snapshots from before the model_version stamp have no V6 rows and
    # stay entirely V3.
    all_rows = pre.get("rows") or []
    v3_rows = [r for r in all_rows if r.get("model_version") != "v6"]
    v6_rows = meta.get("v6Rows") or [r for r in all_rows if r.get("model_version") == "v6"]
    # V7 re-selects the same V6 rows (same quantiles, same locked price).
    # "unders" is a no-model baseline (bet every priced under) so V7 — which in
    # practice is an under-lean — is always judged against the trivial rule.
    sets = [("v3", v3_rows), ("v6", v6_rows), ("v7", v6_rows), ("unders", v6_rows)]
    if prev_lines is not None:
        # Shadow policy: at most one bet per player-game, best JUMP_STATS first.
        order = {st: i for i, st in enumerate(JUMP_STATS)}
        sets.append((JUMP_VERSION, sorted((r for r in v6_rows if isinstance(r, dict) and r.get("stat") in order),
                                          key=lambda r: order[r["stat"]])))
    jump_players = {norm_name(pk["player"]) for pid_ in data["byGame"].get(game_key, [])
                    for pk in [data["picks"].get(pid_) or {}] if pk.get("modelVersion") == JUMP_VERSION}
    integrity = INTEGRITY_VERIFIED if meta.get("cutoffPolicy") in VERIFIED_POLICIES else INTEGRITY_PRE_FIX
    teams = sorted([str(game.get("team") or ""), str(game.get("opponent") or "")])
    new_ids: list[str] = []
    for version, rows in sets:
        version_new: list[dict] = []
        for row in rows:
            if not isinstance(row, dict) or row.get("stat") not in TRACKED_STATS:
                continue
            if not isinstance(row.get("projection"), (int, float)) or not row.get("player"):
                continue
            pid = pick_id(version, game_key, row["player"], row["stat"])
            if pid in data["picks"]:
                summary["existing"] += 1
                continue
            price = resolve_price(game, row, predicted_at, kickoff)
            if version == JUMP_VERSION:
                # Only qualifying, priced rows become records (no unpriced stubs).
                if price is None or norm_name(row["player"]) in jump_players:
                    continue
                decided = _jump_pick(row, price, prev_lines, kickoff)
                if decided is None:
                    continue
                jump_players.add(norm_name(row["player"]))
            if price is None and now < kickoff and origin == "live":
                summary["unpriced"] += 1
                continue  # a later capture before kickoff may still price it
            if version != JUMP_VERSION:
                decided = None
            if price is not None and version != JUMP_VERSION:
                decided = (_v3_pick(row, price) if version == "v3" else
                           _v7_pick(row, price) if version == "v7" else
                           _unders_pick(row, price) if version == "unders" else _v6_pick(row, price))
                if decided is None:
                    continue
            pick_integrity = integrity
            if version == "v7" and integrity == INTEGRITY_VERIFIED and kickoff <= _v7_fit_end():
                pick_integrity = _v7_in_sample()
            if version == JUMP_VERSION and integrity == INTEGRITY_VERIFIED and kickoff <= JUMP_DISCOVERY_END:
                pick_integrity = INTEGRITY_IN_SAMPLE_DISCOVERY
            record = {
                "id": pid, "modelVersion": version, "sport": "NFL",
                "season": nfl_season(kickoff), "week": week, "weekStart": week_start(kickoff),
                "gameKey": game_key, "eventId": event_id, "teams": teams,
                "kickoff": kickoff.isoformat(), "player": row["player"],
                "team": row.get("team"), "stat": row["stat"],
                "projection": round(float(row["projection"]), 2),
                "side": decided["side"] if decided else None,
                "line": price["line"] if price else _num(row.get("line")),
                "odds": None if not price else (price["over"] if decided["side"] == "over" else price["under"]),
                "overOdds": price["over"] if price else None,
                "underOdds": price["under"] if price else None,
                "book": price["book"] if price else None,
                "predictionAt": predicted_at.isoformat(),
                "oddsAt": price["oddsAt"] if price else None,
                "oddsSource": price["oddsSource"] if price else None,
                "lockedAt": now.isoformat(timespec="seconds"),
                "stake": float(stake),
                "confidence": decided["confidence"] if decided else None,
                "playable": bool(decided and decided["playable"]),
                "invalidReasons": decided["reasons"] if decided else ["missing_recorded_odds"],
                "headline": False,
                "config": {"weights": meta.get("weights") or "server tuned weights"},
                "origin": origin,
                # Annotation (auditable, not a locked field): see CUTOFF_POLICY.
                "integrity": pick_integrity,
                "annotations": [] if pick_integrity == INTEGRITY_VERIFIED else [{
                    "at": now.isoformat(timespec="seconds"), "field": "integrity", "to": pick_integrity,
                    "reason": ("game is inside the window the rule was discovered on (in-sample)"
                               if pick_integrity == INTEGRITY_IN_SAMPLE_DISCOVERY else
                               "game is inside the V7 calibration fit window (in-sample)"
                               if pick_integrity != integrity else
                               "pre-game snapshot predates the leakage-safe cutoff policy "
                               f"({CUTOFF_POLICY}); its projection may include target-week stats")}],
                "excluded": None if price else "missing_recorded_odds",
                "status": STATUS_PENDING, "actual": None, "settledAt": None,
                "settlement": None, "corrections": [],
            }
            version_new.append({"record": record, "decided": decided})
        # Headlines are chosen once, at lock, among this game's new priced picks.
        priced = [x for x in version_new if x["decided"] is not None]
        if version == "v3":
            for x in sorted(priced, key=lambda x: -x["decided"]["rank"])[:V3_HEADLINE_COUNT]:
                x["record"]["headline"] = True
        else:
            # No validated probability ranking yet (handoff §7 Phase 7 policy).
            for x in priced:
                x["record"]["headline"] = False
        for x in version_new:
            rec = x["record"]
            data["picks"][rec["id"]] = rec
            data["byGame"].setdefault(game_key, []).append(rec["id"])
            new_ids.append(rec["id"])
            summary["created"] += 1
    if new_ids:
        _log(data, "lock", gameKey=game_key, created=len(new_ids), origin=origin)
    return summary


def _v7_fit_end():
    from .v7 import CAL_FIT_END
    return CAL_FIT_END


def _v7_in_sample() -> str:
    from .v7 import INTEGRITY_IN_SAMPLE
    return INTEGRITY_IN_SAMPLE


# ── settle ─────────────────────────────────────────────────────────────────

def _final_rows(game: dict) -> Optional[dict]:
    finals = [p for p in (game.get("live") or []) if p.get("final") is True or p.get("state") == "post"]
    if not finals:
        return None
    rows = finals[-1].get("rows")
    return rows if isinstance(rows, dict) else None


def _actual_for(rows: dict, player: str) -> tuple[bool, Optional[dict]]:
    """(in_box_score, stat map) — exact name, else unique normalized-name match.

    The panel records every tracked player, all-null when the player has no
    box-score line (DNP *or* a name miss), so "listed" means any stat is set."""
    stats = None
    if player in rows:
        stats = rows[player]
    else:
        want = norm_name(player)
        hits = [k for k in rows if norm_name(k) == want]
        if len(hits) == 1:
            stats = rows[hits[0]]
    if not isinstance(stats, dict):
        return False, None
    return any(_num(v) is not None for v in stats.values()), stats


def outcome(side: str, line: float, actual: float) -> str:
    if actual == line:
        return STATUS_PUSH
    return STATUS_WON if (side == "over") == (actual > line) else STATUS_LOST


def settle_pick(pick: dict, game: Optional[dict], now: datetime,
                official: Optional[float] = None, game_status: Optional[str] = None,
                participated: Optional[bool] = None) -> bool:
    """Settle one pick in place. Returns True when anything changed."""
    before = json.dumps({k: pick.get(k) for k in ("status", "actual", "settlement")}, sort_keys=True, default=str)
    kickoff = parse_iso(pick.get("kickoff"))
    gs = (game_status or "").lower()
    new_status, actual, note, source = STATUS_PENDING, None, None, None
    if gs in ("canceled", "cancelled"):
        new_status, note, source = STATUS_VOID, "game canceled", "game_status"
    elif gs == "postponed":
        new_status, note, source = STATUS_AWAITING, "game postponed — verify DraftKings rescheduling rules", "game_status"
    else:
        rows = _final_rows(game or {}) if game else None
        espn_val = None
        listed = False
        if rows is not None:
            listed, stats = _actual_for(rows, pick["player"])
            if stats is not None:
                espn_val = _num(stats.get(pick["stat"]))
        val = official if official is not None else espn_val
        source = "nflverse" if official is not None else ("espn_box_score" if espn_val is not None else None)
        if val is None and participated is True and (rows is not None or official is not None):
            # Played (offensive snaps recorded) but no stat line: a legitimate
            # zero. DraftKings settles props for players who take the field.
            val, source = 0.0, "snap_counts_zero_stat"
        if pick.get("line") is None or pick.get("side") is None:
            # Unpriced prediction: kept for coverage, never in P/L totals.
            new_status, note = (STATUS_PENDING, "unpriced")
            if val is not None:
                actual = val
        elif val is not None:
            actual = val
            new_status = outcome(pick["side"], float(pick["line"]), float(val))
        elif rows is not None:
            new_status = STATUS_AWAITING
            note = ("player has no box-score line — participation unverified (DraftKings voids props for "
                    "players who do not play; confirm before voiding)" if not listed else
                    "player listed but the stat is missing from the box score")
        elif kickoff is not None and now > kickoff + timedelta(hours=36):
            new_status, note = STATUS_AWAITING, "no final box score recorded 36h after kickoff"
        if pick.get("status") in SETTLED_STATUSES:
            # A source that is missing or ambiguous today says nothing about a
            # settled pick: only a new value from an equal or better source does.
            was_official = (pick.get("settlement") or {}).get("source") == "nflverse"
            if new_status not in SETTLED_STATUSES or (was_official and official is None):
                return False
    if pick.get("actual") is not None and actual is not None and float(pick["actual"]) != float(actual):
        pick.setdefault("corrections", []).append({
            "at": now.isoformat(timespec="seconds"), "from": pick["actual"], "to": actual,
            "source": source, "previousStatus": pick.get("status"),
        })
    pick["status"] = new_status
    pick["actual"] = actual if actual is not None else (pick.get("actual") if new_status == STATUS_PENDING else None)
    pick["settlement"] = {"source": source, "note": note} if (source or note) else None
    if new_status in SETTLED_STATUSES:
        pick["settledAt"] = pick.get("settledAt") or now.isoformat(timespec="seconds")
    else:
        pick["settledAt"] = None
    after = json.dumps({k: pick.get(k) for k in ("status", "actual", "settlement")}, sort_keys=True, default=str)
    return before != after


def settle_game(data: dict, game_key: str, game: Optional[dict], now: Optional[datetime] = None,
                official: Optional[dict] = None, game_status: Optional[str] = None) -> dict:
    now = now or datetime.now(timezone.utc)
    changed = 0
    for pid in data["byGame"].get(game_key, []):
        pick = data["picks"].get(pid)
        if not pick:
            continue
        if (pick.get("settlement") or {}).get("source") == "manual":
            continue  # a manual verification is final; automation never overrides it
        off = None
        part = None
        if official:
            off = official.get((norm_name(pick["player"]), pick["stat"]))
            part = (official.get("__participants__") or {}).get(norm_name(pick["player"]))
        locked = {k: pick.get(k) for k in LOCKED_FIELDS}
        if settle_pick(pick, game, now, official=off, game_status=game_status, participated=part):
            changed += 1
        assert {k: pick.get(k) for k in LOCKED_FIELDS} == locked, "settlement mutated a locked field"
    if changed:
        _log(data, "settle", gameKey=game_key, changed=changed)
    return {"gameKey": game_key, "changed": changed}


# ── official stats (nflverse cache) ────────────────────────────────────────

def official_actuals(cache_dir: Path, kickoff_iso: str, teams: Iterable[str]) -> dict:
    """(norm_name, stat) -> official value from the cached nflverse weekly frame,
    for the given game (matched by season + gameday ±1 day + team). Returns {}
    when the frame does not cover the game yet (best effort; never raises)."""
    try:
        import glob

        import pandas as pd

        from .data_pipeline import normalize_weekly
        k = parse_iso(kickoff_iso)
        if k is None:
            return {}
        frames = [normalize_weekly(pd.read_pickle(p)) for p in sorted(glob.glob(str(Path(cache_dir) / "*.pkl")))]
        if not frames:
            return {}
        w = pd.concat(frames, ignore_index=True)
        w = w[w["season"] == nfl_season(k)]
        gd = pd.to_datetime(w.get("gameday"), errors="coerce")
        day = pd.Timestamp((k - timedelta(hours=5)).date())
        w = w[(gd - day).abs() <= pd.Timedelta(days=1)]
        tset = {tracker_team_code(t) for t in teams}
        team_col = "recent_team" if "recent_team" in w.columns else "team"
        w = w[w[team_col].map(tracker_team_code).isin(tset)]
        # Several cache files can hold the same season (the file name depends on
        # the season list), so the same player-week may repeat. Repeats that
        # agree are one player; two players with one name, or files that
        # disagree on a value, are ambiguous and dropped, never guessed.
        values: dict = {}
        ids: dict = {}
        for idx, r in w.iterrows():
            nm = norm_name(r.get("player_display_name") or r.get("player_name"))
            pid = r.get("player_id")
            ids.setdefault(nm, set()).add(idx if pid is None or pd.isna(pid) else str(pid))
            for stat in TRACKED_STATS:
                v = _num(r.get(stat))
                if v is not None:
                    values.setdefault((nm, stat), set()).add(v)
        result = {k2: next(iter(v)) for k2, v in values.items() if len(v) == 1 and len(ids[k2[0]]) == 1}
        result["__participants__"] = snap_participants(cache_dir, k, tset)
        return result
    except Exception:  # noqa: BLE001 — official source is optional
        return {}


def snap_participants(cache_dir: Path, kickoff: datetime, teams: set) -> dict:
    """norm_name -> True (offensive snaps > 0) / False (listed, 0 offensive
    snaps) from the V6 snap-count cache for that game; ``teams`` are tracker
    codes. Missing file
    or player => absent (unknown), never assumed."""
    try:
        import pandas as pd
        season = nfl_season(kickoff)
        path = Path(cache_dir) / "v6" / "snap_counts" / f"{season}.parquet"
        if not path.exists():
            return {}
        sc = pd.read_parquet(path)
        from .schedule import load_schedule
        sched = load_schedule(cache_dir, fetch=False)
        if sched is None:
            return {}
        day = pd.Timestamp((kickoff - timedelta(hours=5)).date())
        g = sched[(sched["gameday"].dt.normalize() == day)
                  & (sched["home_team"].map(tracker_team_code).isin(teams)
                     | sched["away_team"].map(tracker_team_code).isin(teams))]
        sc = sc[sc["game_id"].isin(set(g["game_id"]))]
        sc = sc[sc["team"].map(tracker_team_code).isin(teams)]
        out: dict = {}
        counts: dict = {}
        for _, r in sc.iterrows():
            nm = norm_name(r.get("player"))
            counts[nm] = counts.get(nm, 0) + 1
            out[nm] = bool((_num(r.get("offense_snaps")) or 0) > 0)
        return {k: v for k, v in out.items() if counts[k] == 1}
    except Exception:  # noqa: BLE001
        return {}


def audit_integrity(data: dict, now: Optional[datetime] = None) -> dict:
    """Annotate picks locked before the integrity field existed (idempotent).
    Only the annotation fields change; locked fields and outcomes never do."""
    now = now or datetime.now(timezone.utc)
    changed = 0
    for p in data["picks"].values():
        if p.get("integrity"):
            continue
        p["integrity"] = INTEGRITY_PRE_FIX
        p.setdefault("annotations", []).append({
            "at": now.isoformat(timespec="seconds"), "field": "integrity", "from": None,
            "to": INTEGRITY_PRE_FIX,
            "reason": "locked before the 2026-12 cutoff audit; the source snapshot may include "
                      "target-week stats (legacy Sep-8 date synthesis)"})
        changed += 1
    if changed:
        _log(data, "audit_integrity", changed=changed)
    return {"annotated": changed}


# ── high-level operations (CLI / API) ──────────────────────────────────────

def run_lock(ledger_file: Optional[Path] = None, tracker_file: Optional[Path] = None,
             game_keys: Optional[list[str]] = None, origin: str = "live",
             week: Optional[int] = None, event_id: Optional[str] = None,
             now: Optional[datetime] = None) -> dict:
    led = read_ledger(ledger_file)
    tpath = Path(tracker_file) if tracker_file else tracker_path()
    prev = prev_line_index(led)
    with LOCK, _FileLock(tpath):
        data = read_tracker(tpath)
        results = []
        for key in (game_keys or sorted(led["games"])):
            game = led["games"].get(key)
            if not game:
                results.append({"gameKey": key, "skipped": "no_ledger_game"})
                continue
            results.append(lock_game(data, key, game, now=now, week=week, event_id=event_id, origin=origin,
                                     prev_lines=prev))
        if any(r.get("created") for r in results):
            write_tracker(data, tpath)
    return {"ok": True, "results": results}


def run_settle(ledger_file: Optional[Path] = None, tracker_file: Optional[Path] = None,
               game_keys: Optional[list[str]] = None, cache_dir: Optional[Path] = None,
               game_status: Optional[dict] = None, now: Optional[datetime] = None) -> dict:
    led = read_ledger(ledger_file)
    tpath = Path(tracker_file) if tracker_file else tracker_path()
    with LOCK, _FileLock(tpath):
        data = read_tracker(tpath)
        results = []
        for key in (game_keys or sorted(data["byGame"])):
            game = led["games"].get(key)
            ids = data["byGame"].get(key, [])
            official = None
            if cache_dir and ids:
                first = data["picks"].get(ids[0]) or {}
                official = official_actuals(cache_dir, first.get("kickoff"), first.get("teams") or [])
            results.append(settle_game(data, key, game, now=now, official=official,
                                       game_status=(game_status or {}).get(key)))
        if any(r["changed"] for r in results):
            write_tracker(data, tpath)
    return {"ok": True, "results": results}
