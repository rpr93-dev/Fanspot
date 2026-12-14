"""Point-in-time pregame inputs for the ``nba-v3`` shadow tracker version.

nba-v3 was validated (docs/nba/MINUTES.md) with exactly two extra inputs:

* **availability** — the official NBA injury report: ESPN athlete id -> status
  for the game's two teams, from the latest report whose *printed* time is at
  or before the lock time (file names understate the printed time in the
  hourly era: ``_06PM.pdf`` prints 6:30), and
* **lines** — ESPN's pregame line (summary ``pickcenter[0]``: spread, total,
  favorite), read while the event is still ``pre``.

If either is missing the tracker skips nba-v3 for the game and records why; it
never falls back to the unvalidated no-report mode. Everything here is
fail-soft (network trouble or a missing ``pdfplumber`` -> a skip reason, never
an exception that could stop the v1/v2 lock).

Requests per lock run (one CLI process): the day's report list once, the
chosen PDF once (cached on disk forever under ``cache/nba/injury_pdf/``), one
ESPN scoreboard per game date and one ESPN summary per game.
"""
from __future__ import annotations

import json
import logging
import os
import re
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Optional

from ..game_script import GameLines
from . import injury_report as IR
from .players import normalize_name
from .teams import normalize_nba_team

logger = logging.getLogger(__name__)

REPORT_LIST_URL = "https://www.nba.com/players/injury-report"  # the season pages on official.nba.com redirect here
ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard"
ESPN_SUMMARY = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary"
USER_AGENT = "Fanspot-tracker/1.0"
MAX_REPORT_TRIES = 3            # newest listed reports checked for the printed-time rule
# Wall-clock budget for all v3 requests in one lock process. The web route
# kills the CLI at 170 s and v1/v2 are written only at the end of the run, so
# a slow nba.com/ESPN must cost v3, never the v1/v2 lock.
BUDGET_S = 40.0
REQUEST_TIMEOUT_S = 10.0
FALLBACK_SLOTS = 4              # when the list page fails: probe the last hour of 15-min slots

_NAME_RE = re.compile(r"Injury-Report_(\d{4}-\d{2}-\d{2})_(\d{2})(?:_(\d{2}))?([AP]M)\.pdf")

# Skip reasons (shown in the lock summary).
SKIP_REPORT = "injury_report_unavailable"
SKIP_GAME_NOT_IN_REPORT = "game_not_in_report"
SKIP_SPREAD = "spread_unavailable"
SKIP_NOT_PREGAME = "spread_not_pregame"


def _get(url: str, timeout: float = REQUEST_TIMEOUT_S) -> Optional[bytes]:
    if os.environ.get("PROPMODEL_NO_NETWORK") or timeout <= 0:
        return None
    import urllib.request
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except Exception as e:  # noqa: BLE001 — a missing input just skips v3
        logger.warning("nba-v3 input fetch failed %s: %s", url, e)
        return None


def slot_of(fname: str) -> Optional[datetime]:
    """Nominal ET slot of a report file name (None if it is not one)."""
    m = _NAME_RE.fullmatch(fname)
    if not m:
        return None
    d, h, mi, ap = m.groups()
    h = int(h) % 12 + (12 if ap == "PM" else 0)
    return datetime.strptime(d, "%Y-%m-%d").replace(hour=h, minute=int(mi or 0), tzinfo=IR.ET)


def parse_report_list(html: str) -> list[str]:
    return sorted(set(m.group(0) for m in _NAME_RE.finditer(html or "")))


def _espn_line(summary: dict) -> tuple[Optional[GameLines], dict]:
    """Same reading as research/nba_minutes/games.py: |spread|, total, favorite from 'BOS -7.5'."""
    pc = summary.get("pickcenter") or []
    p0 = (pc[0] or {}) if pc else {}
    spread, total, det = p0.get("spread"), p0.get("overUnder"), str(p0.get("details") or "")
    meta = {"details": det or None, "total": total, "provider": (p0.get("provider") or {}).get("name")}
    if spread is None or total is None:
        return None, meta
    fav = None
    if det and det.upper() != "EVEN":
        fav = normalize_nba_team(det.split(" ")[0])
    try:
        return GameLines(total=float(total), spread=abs(float(spread)), favorite=fav), meta
    except (TypeError, ValueError):
        return None, meta


class LiveV3Inputs:
    """Fetches (and memoises per process) the nba-v3 inputs for live locks."""

    def __init__(self, cache_dir: Optional[Path] = None, event_ids: Optional[dict] = None):
        root = Path(cache_dir) if cache_dir else Path(__file__).resolve().parents[2] / "cache"
        self.pdf_dir = root / "nba" / "injury_pdf"
        self.event_ids = dict(event_ids or {})
        self._list: Optional[list[str]] = None
        self._list_tried = False
        self._scoreboards: dict = {}
        self._parsed: dict = {}
        self._deadline: Optional[float] = None

    def _timeout(self) -> float:
        """Per-request timeout within the process-wide budget (0 = budget spent)."""
        import time
        if self._deadline is None:
            self._deadline = time.monotonic() + BUDGET_S
        return max(0.0, min(REQUEST_TIMEOUT_S, self._deadline - time.monotonic()))

    # ── injury report ──
    def _report_names(self) -> Optional[list[str]]:
        if not self._list_tried:
            self._list_tried = True
            body = _get(REPORT_LIST_URL, self._timeout())
            names = parse_report_list(body.decode("utf-8", "replace")) if body else []
            self._list = names or None
        return self._list

    def report_at(self, cache: "IR.ReportCache", gday: date, lock_at: datetime) -> tuple[Optional[Path], Optional[datetime], str]:
        """Latest report for ``gday`` whose printed time is <= ``lock_at``."""
        names = self._report_names()
        if names is not None:
            src = "list"
            cands = [(s, n) for n in names if (s := slot_of(n)) is not None and s.date() == gday and s <= lock_at]
            cands = [n for _, n in sorted(cands, reverse=True)][:MAX_REPORT_TRIES]
        else:
            # list page unavailable: probe the last hour of 15-min slots; a 403 for a
            # slot this recent may just be "not published yet", so it is not cached.
            src = "probe"
            s = IR.latest_slot(lock_at, timedelta(0))
            cands = [IR.slot_filename(s - timedelta(minutes=15 * i), False) for i in range(FALLBACK_SLOTS)]
            cands = [n for n in cands if slot_of(n).date() == gday]
        for n in cands:
            cache.timeout = self._timeout()
            if cache.timeout <= 0 and not (cache.root / n).exists():
                break  # budget spent; a cached file is still fine
            p = cache.get(n, remember_miss=(src == "list"))
            if p is None:
                continue
            printed = cache.stamp(p)
            if printed is not None and printed <= lock_at:
                return p, printed, src
        return None, None, src

    def availability(self, gday: date, teams: list[str], lock_at: datetime, history) -> tuple[Optional[dict], dict]:
        meta: dict = {}
        try:
            import pdfplumber  # noqa: F401 — optional dependency; absent => v3 skipped
        except ImportError:
            meta["error"] = "pdfplumber_missing"
            return None, meta
        cache = IR.ReportCache(self.pdf_dir, fetch=not os.environ.get("PROPMODEL_NO_NETWORK"))
        path, printed, src = self.report_at(cache, gday, lock_at)
        meta.update(source=src, requests=cache.requests)
        if path is None:
            return None, meta
        meta.update(file=path.name, printed=printed.isoformat())
        if path.name not in self._parsed:
            self._parsed[path.name] = IR.parse_pdf(path)
        mine = [r for r in self._parsed[path.name] if r.team in teams and IR.report_date(r.game_date) == gday]
        if not mine:
            meta["error"] = SKIP_GAME_NOT_IN_REPORT
            return None, meta
        meta["notSubmitted"] = sorted({r.team for r in mine if r.status == IR.NOT_SUBMITTED})
        rows = [r for r in mine if r.status != IR.NOT_SUBMITTED]
        av: dict = {}
        unmatched = 0
        for m in IR.match_rows(rows, _rosters(history, teams)):
            if m["player_id"]:
                av[m["player_id"]] = m["status"]
            else:
                unmatched += 1
        meta.update(listed=len(rows), matched=len(av), unmatched=unmatched)
        return av, meta

    # ── ESPN pregame line ──
    def _event_id(self, game_key: str, gday: date, teams: list[str]) -> Optional[str]:
        if self.event_ids.get(game_key):
            return str(self.event_ids[game_key])
        k = gday.strftime("%Y%m%d")
        if k not in self._scoreboards:
            body = _get(f"{ESPN_SCOREBOARD}?dates={k}", self._timeout())
            try:
                self._scoreboards[k] = json.loads(body) if body else None
            except ValueError:
                self._scoreboards[k] = None
        sb = self._scoreboards[k] or {}
        for e in sb.get("events") or []:
            comp = (e.get("competitions") or [{}])[0]
            ts = sorted(normalize_nba_team((c.get("team") or {}).get("abbreviation")) for c in comp.get("competitors") or [])
            if ts == sorted(teams):
                return str(e.get("id"))
        return None

    def lines(self, game_key: str, gday: date, teams: list[str]) -> tuple[Optional[GameLines], dict]:
        eid = self._event_id(game_key, gday, teams)
        meta: dict = {"eventId": eid}
        if not eid:
            meta["error"] = "event_not_found"
            return None, meta
        body = _get(f"{ESPN_SUMMARY}?event={int(eid)}", self._timeout())
        try:
            s = json.loads(body) if body else None
        except ValueError:
            s = None
        if not s:
            meta["error"] = "summary_unavailable"
            return None, meta
        state = ((((s.get("header") or {}).get("competitions") or [{}])[0].get("status") or {}).get("type") or {}).get("state")
        meta["state"] = state
        if state != "pre":
            meta["error"] = SKIP_NOT_PREGAME  # never a post-tip line
            return None, meta
        gl, lm = _espn_line(s)
        meta.update(lm)
        if gl is not None:
            meta.update(spread=gl.spread, favorite=gl.favorite)
        return gl, meta

    # ── provider protocol used by tracker_nba.lock_game ──
    def __call__(self, game_key: str, gday: date, teams: list[str], lock_at: datetime, history) -> dict:
        out: dict = {"availability": None, "lines": None, "skip": None, "report": {}, "line": {}}
        try:
            av, rmeta = self.availability(gday, teams, lock_at, history)
        except Exception as e:  # noqa: BLE001 — fail soft
            av, rmeta = None, {"error": f"{type(e).__name__}: {e}"[:200]}
        out["report"] = rmeta
        if av is None:
            out["skip"] = SKIP_GAME_NOT_IN_REPORT if rmeta.get("error") == SKIP_GAME_NOT_IN_REPORT else SKIP_REPORT
            return out
        try:
            gl, lmeta = self.lines(game_key, gday, teams)
        except Exception as e:  # noqa: BLE001
            gl, lmeta = None, {"error": f"{type(e).__name__}: {e}"[:200]}
        out["line"] = lmeta
        if gl is None:
            out["skip"] = SKIP_NOT_PREGAME if lmeta.get("error") == SKIP_NOT_PREGAME else SKIP_SPREAD
            return out
        out["availability"], out["lines"] = av, gl
        return out


def _rosters(history, teams: list[str]) -> dict:
    """team -> {normalized name: athlete id} from box scores before the game
    (same rule as research/nba_minutes/fetch_reports.rosters: ambiguous names dropped)."""
    out: dict = {t: {} for t in teams}
    amb: dict = {t: set() for t in teams}
    h = history[history["team"].isin(teams)][["team", "player_id", "player_name"]].drop_duplicates()
    for team, pid, name in h.itertuples(index=False):
        k = normalize_name(name)
        prev = out[team].get(k)
        if prev is not None and prev != str(pid):
            amb[team].add(k)
        out[team][k] = str(pid)
    for t, ks in amb.items():
        for k in ks:
            out[t].pop(k, None)
    return out
