"""Official NBA injury report: fetch, parse, and pick the pregame snapshot.

The league publishes the report as a PDF at a fixed URL per publication slot::

    https://ak-static.cms.nba.com/referee/injury/Injury-Report_YYYY-MM-DD_HH_MMPM.pdf   (15-min slots, 2025-26 onward)
    https://ak-static.cms.nba.com/referee/injury/Injury-Report_YYYY-MM-DD_HHPM.pdf      (hourly slots, earlier)

Slot times are US/Eastern. A missing slot answers 403. Files are cached on disk
forever (a published report never changes) and so are misses, so a re-run sends
no requests for slots it has already seen.

Leakage rule: for a game tipping at T the usable report is the last slot whose
*nominal* time is <= T - ``lead`` (default 75 min: one hour before tip plus a
15-minute publication allowance). Nothing from the game's own box score is used.

Parsing works on pdfplumber word boxes: column x-ranges come from each page's
header row (Game Date / Game Time / Matchup / Team / Player Name / Current
Status / Reason); date/time/matchup/team carry down until they change; a line
with a player name and a status is one record. Reason text that wraps onto
extra lines is attached loosely and only used for the G-League / two-way flag.
``pdfplumber`` is an optional dependency imported lazily (the research
harness and the nba-v3 shadow lock use it; without it v3 is skipped).
"""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Iterable, Optional
from zoneinfo import ZoneInfo

from .players import normalize_name
from .teams import normalize_nba_team

logger = logging.getLogger(__name__)

ET = ZoneInfo("America/New_York")
BASE = "https://ak-static.cms.nba.com/referee/injury/"
USER_AGENT = "Mozilla/5.0 (compatible; research-script)"
STATUSES = ("Out", "Doubtful", "Questionable", "Probable", "Available")
NOT_SUBMITTED = "NotSubmitted"
DEFAULT_LEAD = timedelta(minutes=75)

# Full team names as printed in the report -> canonical Fanspot code.
TEAM_NAMES = {
    "atlantahawks": "ATL", "bostonceltics": "BOS", "brooklynnets": "BKN", "charlottehornets": "CHA",
    "chicagobulls": "CHI", "clevelandcavaliers": "CLE", "dallasmavericks": "DAL", "denvernuggets": "DEN",
    "detroitpistons": "DET", "goldenstatewarriors": "GSW", "houstonrockets": "HOU", "indianapacers": "IND",
    "laclippers": "LAC", "losangelesclippers": "LAC", "losangeleslakers": "LAL", "memphisgrizzlies": "MEM",
    "miamiheat": "MIA", "milwaukeebucks": "MIL", "minnesotatimberwolves": "MIN", "neworleanspelicans": "NO",
    "newyorkknicks": "NYK", "oklahomacitythunder": "OKC", "orlandomagic": "ORL", "philadelphia76ers": "PHI",
    "phoenixsuns": "PHX", "portlandtrailblazers": "POR", "sacramentokings": "SAC", "sanantoniospurs": "SAS",
    "torontoraptors": "TOR", "utahjazz": "UTA", "washingtonwizards": "WSH",
}


def team_code(name: str | None) -> str | None:
    key = re.sub(r"[^a-z0-9]", "", str(name or "").lower())
    return TEAM_NAMES.get(key)


# ── URLs + slots ────────────────────────────────────────────────────────────

def slot_filename(slot: datetime, hourly: bool) -> str:
    """'Injury-Report_2026-01-15_05_30PM.pdf' (or '..._05PM.pdf' when hourly)."""
    s = slot.astimezone(ET) if slot.tzinfo else slot
    h12 = s.hour % 12 or 12
    ap = "AM" if s.hour < 12 else "PM"
    if hourly:
        return f"Injury-Report_{s:%Y-%m-%d}_{h12:02d}{ap}.pdf"
    return f"Injury-Report_{s:%Y-%m-%d}_{h12:02d}_{s.minute:02d}{ap}.pdf"


def latest_slot(tip: datetime, lead: timedelta = DEFAULT_LEAD, hourly: bool = False) -> datetime:
    """Latest nominal slot (ET) at or before ``tip - lead``."""
    t = (tip - lead).astimezone(ET)
    if hourly:
        return t.replace(minute=0, second=0, microsecond=0)
    return t.replace(minute=(t.minute // 15) * 15, second=0, microsecond=0)


def candidate_slots(tip: datetime, lead: timedelta = DEFAULT_LEAD, max_back: timedelta = timedelta(hours=8)):
    """Slots to try, newest first, all <= tip - lead: (slot, hourly) pairs.
    15-min slots first; the hourly spelling is tried on whole hours (older seasons)."""
    s = latest_slot(tip, lead)
    stop = s - max_back
    while s >= stop:
        yield s, False
        if s.minute == 0:
            yield s, True
        s -= timedelta(minutes=15)


class ReportCache:
    """On-disk cache of report PDFs + a JSON index of slots known to be missing."""

    def __init__(self, root: Path, fetch: bool = True, min_interval: float = 0.5, timeout: float = 30.0):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.fetch = fetch
        self.min_interval = min_interval
        self._missing_path = self.root / "_missing.json"
        try:
            self.missing = set(json.loads(self._missing_path.read_text()))
        except (OSError, ValueError):
            self.missing = set()
        self._last = 0.0
        self.requests = 0
        self.timeout = timeout

    def _save_missing(self) -> None:
        try:  # union with what another process may have recorded meanwhile
            self.missing |= set(json.loads(self._missing_path.read_text()))
        except (OSError, ValueError):
            pass
        tmp = self._missing_path.with_suffix(f".{id(self)}.tmp")
        tmp.write_text(json.dumps(sorted(self.missing)))
        tmp.replace(self._missing_path)

    def get(self, fname: str, remember_miss: bool = True) -> Optional[Path]:
        """Cached PDF path or None. ``remember_miss=False`` (live use, a slot
        that may simply not be published yet) keeps a 403 out of the on-disk
        miss index so a later run asks again."""
        p = self.root / fname
        if p.exists() and p.stat().st_size > 0:
            return p
        if fname in self.missing or not self.fetch:
            return None
        import urllib.error
        import urllib.request
        wait = self.min_interval - (time.monotonic() - self._last)
        if wait > 0:
            time.sleep(wait)
        self._last = time.monotonic()
        self.requests += 1
        req = urllib.request.Request(BASE + fname, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                body = r.read()
        except urllib.error.HTTPError as e:
            if e.code in (403, 404) and remember_miss:
                self.missing.add(fname)
                self._save_missing()
            else:
                logger.warning("injury report %s: HTTP %s", fname, e.code)
            return None
        except Exception as e:  # noqa: BLE001 — network trouble: skip, never fatal
            logger.warning("injury report %s: %s", fname, e)
            return None
        if not body.startswith(b"%PDF"):
            logger.warning("injury report %s: not a PDF", fname)
            return None
        tmp = p.with_suffix(".part")
        tmp.write_bytes(body)
        tmp.replace(p)
        return p

    def stamp(self, path: Path) -> Optional[datetime]:
        """The report's own 'Injury Report: MM/DD/YY HH:MM PM' time (ET), cached."""
        if not hasattr(self, "_stamps"):
            try:
                self._stamps = json.loads((self.root / "_stamps.json").read_text())
            except (OSError, ValueError):
                self._stamps = {}
        if path.name not in self._stamps:
            st = stated_time(path)
            self._stamps[path.name] = st.isoformat() if st else None
            tmp = self.root / f"_stamps.{id(self)}.tmp"
            tmp.write_text(json.dumps(self._stamps))
            tmp.replace(self.root / "_stamps.json")
        v = self._stamps[path.name]
        return datetime.fromisoformat(v) if v else None

    def report_for_tip(self, tip: datetime, lead: timedelta = DEFAULT_LEAD) -> tuple[Optional[Path], Optional[datetime]]:
        """The last available report whose nominal slot AND printed time are at
        or before ``tip - lead`` -> (path, printed time). Hourly-era files carry
        a later printed time than their name (``_06PM`` = 6:30 PM), so the
        printed time is what is checked."""
        limit = tip - lead
        for slot, hourly in candidate_slots(tip, lead):
            p = self.get(slot_filename(slot, hourly))
            if p is None:
                continue
            st = self.stamp(p)
            if st is None or st > limit:
                continue
            return p, st
        return None, None


# ── parsing ─────────────────────────────────────────────────────────────────

_HEADER = {"Game": None, "Matchup": "matchup", "Team": "team", "Player": "player", "Current": "status", "Reason": "reason"}
_DATE_RE = re.compile(r"^\d{2}/\d{2}/\d{4}$")
_TIME_RE = re.compile(r"^\d{2}:\d{2}$")
_MATCHUP_RE = re.compile(r"^[A-Z]{2,4}@[A-Z]{2,4}$")


@dataclass
class ReportRow:
    game_date: str          # MM/DD/YYYY as printed
    game_time: str          # 'HH:MM' ET as printed
    matchup: str            # 'MEM@ORL'
    team: str | None        # canonical code
    player: str             # as printed, 'Last, First'
    status: str
    reason: str


def _columns(words: list[dict]) -> Optional[dict]:
    """x-start of each column from the header row on this page."""
    hdr = [w for w in words if w["text"] in ("Game", "Matchup", "Team", "Player", "Current", "Reason")]
    if not hdr:
        return None
    top = min(w["top"] for w in hdr if w["text"] == "Matchup") if any(w["text"] == "Matchup" for w in hdr) else None
    if top is None:
        return None
    row = sorted((w for w in hdr if abs(w["top"] - top) < 3), key=lambda w: w["x0"])
    cols: dict = {}
    games = [w for w in row if w["text"] == "Game"]
    if len(games) >= 2:
        cols["date"], cols["time"] = games[0]["x0"], games[1]["x0"]
    for w in row:
        k = _HEADER.get(w["text"])
        if k:
            cols[k] = w["x0"]
    need = ("date", "time", "matchup", "team", "player", "status", "reason")
    if not all(k in cols for k in need):
        return None
    cols["_header_top"] = top
    return cols


def _col_of(x: float, cols: dict) -> str:
    order = sorted(((v, k) for k, v in cols.items() if not k.startswith("_")))
    name = order[0][1]
    for start, k in order:
        if x >= start - 2:
            name = k
    return name


def rows_from_words(pages: Iterable[list[dict]]) -> list[ReportRow]:
    """Parse pdfplumber word boxes (one list per page) into report rows."""
    out: list[ReportRow] = []
    cur = {"date": "", "time": "", "matchup": "", "team": None}
    cols = None
    for words in pages:
        c = _columns(words)
        if c is not None:
            cols = c
        if cols is None:
            continue
        body = [w for w in words if w["top"] > cols.get("_header_top", -1) + 3] if c is not None else words
        lines: dict = {}
        for w in body:
            key = round(w["top"])
            # merge lines whose tops differ by <= 2pt
            for k in list(lines):
                if abs(k - w["top"]) <= 2:
                    key = k
                    break
            lines.setdefault(key, []).append(w)
        for top in sorted(lines):
            cells: dict = {}
            for w in sorted(lines[top], key=lambda w: w["x0"]):
                cells.setdefault(_col_of(w["x0"], cols), []).append(w["text"])
            txt = {k: " ".join(v) for k, v in cells.items()}
            if txt.get("date", "").startswith("Page") or txt.get("reason", "").startswith("Page"):
                continue
            d = txt.get("date", "").split()
            if d and _DATE_RE.match(d[0]):
                cur["date"] = d[0]
            t = txt.get("time", "").split()
            if t and _TIME_RE.match(t[0]):
                cur["time"] = t[0]
            m = txt.get("matchup", "").replace(" ", "")
            if _MATCHUP_RE.match(m):
                cur["matchup"] = m
            if txt.get("team"):
                code = team_code(txt["team"])
                if code:
                    cur["team"] = code
            status = txt.get("status", "").strip()
            player = txt.get("player", "").strip()
            if not player and "NOT YET SUBMITTED" in " ".join(txt.values()).upper():
                # the team has not filed yet: availability unknown, not "nobody out"
                out.append(ReportRow(cur["date"], cur["time"], cur["matchup"], cur["team"], "", NOT_SUBMITTED, ""))
                continue
            if player and status in STATUSES:
                out.append(ReportRow(cur["date"], cur["time"], cur["matchup"], cur["team"], player, status,
                                     txt.get("reason", "")))
            elif out and not player and txt.get("reason") and not txt.get("team"):
                # wrapped reason text: attach to the previous record (best effort)
                out[-1].reason = (out[-1].reason + " " + txt["reason"]).strip()
    return out


_STAMP_RE = re.compile(r"Report:\s*(\d{2}/\d{2}/\d{2})\s+(\d{1,2}:\d{2})\s*([AP]M)")


def parse_stamp(text: str) -> Optional[datetime]:
    """'Injury Report: 12/08/25 06:30 PM' -> aware ET datetime."""
    m = _STAMP_RE.search(text or "")
    if not m:
        return None
    return datetime.strptime(" ".join(m.groups()), "%m/%d/%y %I:%M %p").replace(tzinfo=ET)


def stated_time(path: Path) -> Optional[datetime]:
    import pdfplumber  # optional dependency, research only
    with pdfplumber.open(str(path)) as pdf:
        words = pdf.pages[0].extract_words(x_tolerance=1.2)
    return parse_stamp(" ".join(w["text"] for w in words if w["top"] < 80))


def parse_pdf(path: Path) -> list[ReportRow]:
    import pdfplumber  # optional dependency, research only
    with pdfplumber.open(str(path)) as pdf:
        pages = [p.extract_words(x_tolerance=1.2) for p in pdf.pages]
    return rows_from_words(pages)


def report_name_key(printed: str) -> str:
    """'Pippen Jr., Scotty' -> normalize_name('Scotty Pippen Jr.') == 'scotty pippen'."""
    last, sep, first = str(printed).partition(",")
    full = f"{first.strip()} {last.strip()}" if sep else str(printed)
    return normalize_name(full)


def is_two_way(reason: str) -> bool:
    r = str(reason or "").replace(" ", "").lower()
    return "g league" in str(reason or "").lower() or "gleague" in r or "two-way" in r


def report_date(game_date: str) -> Optional[date]:
    try:
        return datetime.strptime(game_date, "%m/%d/%Y").date()
    except ValueError:
        return None


def match_rows(rows: list[ReportRow], roster: dict[str, dict[str, str]]) -> list[dict]:
    """Attach ESPN athlete ids: ``roster`` = team -> {normalized name: player_id}.
    Exact normalized name within the listed team only; no fuzzy fallback."""
    out = []
    for r in rows:
        key = report_name_key(r.player)
        pid = (roster.get(r.team or "") or {}).get(key)
        out.append({"game_date": r.game_date, "matchup": r.matchup, "team": r.team, "player": r.player,
                    "name_key": key, "player_id": pid, "status": r.status, "two_way": is_two_way(r.reason)})
    return out


__all__ = [
    "ReportCache", "ReportRow", "candidate_slots", "is_two_way", "latest_slot", "match_rows", "normalize_nba_team",
    "parse_pdf", "report_date", "report_name_key", "rows_from_words", "slot_filename", "team_code",
]
