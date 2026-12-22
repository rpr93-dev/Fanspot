"""Game-day ledger: one pre-game model snapshot + live in-game stat updates per game.

Stored as JSON at ``<prop-model>/ledger/ledger.json`` (git-ignored data dir),
keyed by game key ``YYYYMMDD|TEAM|OPP``. This is the historical record used to
score the prop engine after the fact: pre-game projections vs live progression
vs final actuals. Every API write is its own process, so each read-modify-write
holds ``ledger_lock``; writes are atomic and synced (``durable_write``), and a
damaged file raises ``StoreCorrupt`` instead of reading as empty. Stdlib-only,
so the ledger works without pandas/numpy.
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import threading
import time
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Optional
from zoneinfo import ZoneInfo

try:
    import fcntl
except ImportError:  # Windows development checkout
    fcntl = None
    import msvcrt

LOCK = threading.Lock()

# One write of the ~95 MB production ledger takes about 1.5 s; callers over
# HTTP give up after 60 s.
LEDGER_LOCK_TIMEOUT = 45.0

MAX_LIVE_RECORDS = 500

# Hourly pre-game line snapshots per game (each entry: {recordedAt, lines,
# source}). 200 hourly snapshots cover ~8 days of pre-game movement.
MAX_LINE_SNAPSHOTS = 200

LEDGER_FILENAME = "ledger.json"


def ledger_dir(base: Optional[Path] = None) -> Path:
    """Directory holding the ledger file. Defaults to <prop-model>/ledger."""
    if base is not None:
        return Path(base)
    return Path(__file__).resolve().parents[1] / "ledger"


def ledger_path(base: Optional[Path] = None) -> Path:
    return ledger_dir(base) / LEDGER_FILENAME


def normalize_date(event_date: str) -> str:
    """Accept YYYYMMDD or YYYY-MM-DD (or ISO prefix) -> YYYYMMDD."""
    digits = re.sub(r"\D", "", event_date or "")
    if len(digits) < 8:
        raise ValueError(f"bad event date: {event_date!r}")
    return digits[:8]


def normalize_team(code: str) -> str:
    code = (code or "").strip().upper()
    if not re.fullmatch(r"[A-Z]{1,4}", code):
        raise ValueError(f"bad team code: {code!r}")
    return code


# Leagues share city codes and dates (CAR@PIT on 2026-12-27 is an NFL and an NHL
# game), so NHL and MLB keys end in the sport. NFL and NBA keys never do: the
# trackers and the research archive refer to them. Records stored before this
# sit under the plain key; these stats, unique to the sport, recognise them.
# (Mirrored in src/lib/ledgerKey.ts.)
KEYED_SPORTS = {
    "NHL": frozenset({"saves", "shots", "goals"}),
    "MLB": frozenset({"hits", "total_bases", "home_runs", "rbis", "strikeouts"}),
}


def make_key(team: str, opponent: str, event_date: str, sport: Optional[str] = None) -> str:
    key = f"{normalize_date(event_date)}|{normalize_team(team)}|{normalize_team(opponent)}"
    sport = str(sport or "").upper()
    return f"{key}|{sport}" if sport in KEYED_SPORTS else key


def _stored_key(games: dict, key: str) -> str:
    """Where this game's record is, or will be: ``key``, or the plain key of a
    record of the same sport stored before keys carried it."""
    plain, _, sport = key.rpartition("|")
    old = games.get(plain) if sport in KEYED_SPORTS and key not in games else None
    if not old:
        return key
    rows = [r for s in [old.get("pre") or {}] for r in s.get("rows") or []]
    rows += [r for s in old.get("lines") or [] for r in s.get("lines") or []]
    return plain if any(r.get("stat") in KEYED_SPORTS[sport] for r in rows if isinstance(r, dict)) else key


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def parse_iso(value: Any) -> Optional[datetime]:
    """Parse an ISO timestamp (optional trailing Z) into an aware UTC datetime."""
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def normalize_kickoff(value: Any) -> Optional[str]:
    """Canonical UTC ISO kickoff for storage (None when unparseable)."""
    parsed = parse_iso(value)
    return parsed.isoformat() if parsed else None


def is_placeholder_kickoff(value: Any) -> bool:
    """Midnight US Eastern: what ESPN sends while a start time is undecided."""
    ts = parse_iso(value)
    return ts is not None and ts.astimezone(ZoneInfo("America/New_York")).strftime("%H:%M") == "00:00"


def pre_kickoff_snapshots(game: dict) -> list:
    """Line snapshots captured strictly before kickoff.

    The graded closing line must never come from a capture taken after the
    game started: in-play refreshes would otherwise rewrite the number the
    model is scored against. When kickoff is unknown (games stored before this
    field existed) every snapshot is eligible, preserving old behaviour.
    """
    snaps = game.get("lines") or []
    kickoff = parse_iso(game.get("kickoff"))
    if kickoff is None:
        return list(snaps)
    out = []
    for snap in snaps:
        ts = parse_iso(snap.get("recordedAt")) if isinstance(snap, dict) else None
        if ts is not None and ts < kickoff:
            out.append(snap)
    return out


def latest_pre_kickoff(game: dict) -> Optional[dict]:
    """The most recent snapshot taken strictly before kickoff, or None."""
    snaps = pre_kickoff_snapshots(game)
    return snaps[-1] if snaps else None


class StoreCorrupt(RuntimeError):
    """A ledger/tracker file exists but cannot be read. Never treated as empty:
    the next write would replace the whole history."""


class SnapshotExists(ValueError):
    """A pre-game snapshot is already stored for this game."""


class PlayoffsNotTracked(ValueError):
    """NFL playoff games are kept out of the forward evaluation."""


# Owner decision 2026-12-22: V6 is built on regular-season games only, so False =
# no NFL playoff pre-game snapshots and no NFL tracker picks. Line captures are
# still taken: the registered QBR experiment includes the 2026 playoffs.
TRACK_NFL_PLAYOFFS = False


def is_nfl_playoffs(when: datetime) -> bool:
    """The regular season ends on the 18th weekend after Labor Day (the first
    Monday of September); the Wild Card round starts the Saturday after."""
    day = (when - timedelta(hours=5)).date()  # US Eastern
    if day.month > 2:
        return False
    sept1 = date(day.year - 1, 9, 1)
    labor_day = sept1 + timedelta(days=-sept1.weekday() % 7)
    return day > labor_day + timedelta(days=128)  # Wednesday after week 18


class FileLock:
    """Exclusive lock between processes on ``<target>.lock``.

    The kernel holds it (flock), so it ends with its holder: a lock file left
    behind by a crash or a hard reset is just an unlocked file.
    """

    def __init__(self, target: Path, timeout: float = 30.0):
        self.lock = Path(str(target) + ".lock")
        self.timeout = timeout

    def __enter__(self):
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        deadline = time.monotonic() + self.timeout
        while True:
            fd = os.open(self.lock, os.O_CREAT | os.O_RDWR, 0o600)
            try:
                if fcntl:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                else:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                # The holder removes the file on release; a lock on a removed
                # file excludes nobody, so check it is still the one on disk.
                if os.path.samestat(os.fstat(fd), os.stat(self.lock)):
                    self.fd = fd
                    return self
            except (BlockingIOError, PermissionError, FileNotFoundError):
                pass
            except BaseException:
                os.close(fd)
                raise
            os.close(fd)
            if time.monotonic() > deadline:
                raise TimeoutError(f"lock busy: {self.lock}")
            time.sleep(0.05)

    def __exit__(self, *exc):
        try:
            self.lock.unlink(missing_ok=True)
        except OSError:
            pass
        os.close(self.fd)


@contextmanager
def ledger_lock(path: Optional[Path] = None) -> Iterator[None]:
    """Hold this around every read-modify-write of the ledger."""
    with LOCK, FileLock(Path(path) if path else ledger_path(), LEDGER_LOCK_TIMEOUT):
        yield


def durable_write(path: Path, content: bytes) -> Path:
    """Replace ``path`` atomically, with the content on disk before the rename."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    if fcntl:  # make the rename itself survive a power loss (POSIX only)
        d = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(d)
        finally:
            os.close(d)
    return path


def read_ledger(path: Optional[Path] = None) -> dict:
    path = Path(path) if path else ledger_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": 1, "games": {}}
    except ValueError as e:
        raise StoreCorrupt(f"{path} is not valid JSON ({e}); restore it from a backup") from e
    if not isinstance(data, dict) or not isinstance(data.get("games"), dict):
        raise StoreCorrupt(f"{path} has no 'games' object; restore it from a backup")
    return data


def write_ledger(data: dict, path: Optional[Path] = None) -> Path:
    """Durable whole-file write. Read-modify-write callers hold ``ledger_lock``."""
    return durable_write(Path(path) if path else ledger_path(),
                         json.dumps(data, ensure_ascii=False).encode("utf-8"))


def load_game(team: str, opponent: str, event_date: str,
              path: Optional[Path] = None, sport: Optional[str] = None) -> Optional[dict]:
    """Return the stored game record, or None."""
    data = read_ledger(path)
    return data["games"].get(_stored_key(data["games"], make_key(team, opponent, event_date, sport)))


def _blank_game(team: str, opponent: str, event_date: str) -> dict:
    return {
        "eventDate": normalize_date(event_date),
        "team": normalize_team(team),
        "opponent": normalize_team(opponent),
        "pre": None,
        "live": [],
        # Hourly book-line snapshots (pre-game refresh cadence) plus the
        # frozen closing snapshot used for grading. Old games predate these
        # keys — every reader must .get() with a default.
        "lines": [],
        "finalLines": None,
        # Scheduled kickoff (UTC ISO). Lets the closing-line resolution pick
        # only captures taken strictly before the game started.
        "kickoff": None,
    }


def _ensure_line_fields(game: dict) -> dict:
    game.setdefault("lines", [])
    game.setdefault("finalLines", None)
    return game


def list_games(path: Optional[Path] = None) -> list:
    """Compact summaries of every stored game (for the CLI / optimizer)."""
    data = read_ledger(path)
    out = []
    for key, game in data["games"].items():
        out.append({
            "key": key,
            "eventDate": game.get("eventDate"),
            "team": game.get("team"),
            "opponent": game.get("opponent"),
            "hasPre": bool(game.get("pre")),
            "preAt": (game.get("pre") or {}).get("recordedAt"),
            "liveCount": len(game.get("live") or []),
            "hasFinal": status_completed(game),
            "linesCount": len(game.get("lines") or []),
            "hasFinalLines": bool(game.get("finalLines")),
        })
    return sorted(out, key=lambda g: g["key"])


def status_completed(game: dict) -> bool:
    live = game.get("live") or []
    return any((r.get("final") is True) or (r.get("state") == "post") for r in live)


def _adds_players(old: dict, new: dict) -> bool:
    """``new`` covers every player of ``old`` and more (repairs a partial snapshot)."""
    before, after = ({r.get("player") for r in s.get("rows") or [] if isinstance(r, dict) and r.get("player")}
                     for s in (old, new))
    return before < after


def record_pre(team: str, opponent: str, event_date: str, record: dict,
               path: Optional[Path] = None, once: bool = False, sport: Optional[str] = None) -> dict:
    """Save (or replace) the pre-game projection snapshot for a game.

    ``once``: refuse (``SnapshotExists``) to replace a stored snapshot unless
    the new one only adds players. Checked under the lock, so two pages posting
    together cannot overwrite each other."""
    if not isinstance(record, dict) or not isinstance(record.get("rows"), list):
        raise ValueError("pre record must be an object with a 'rows' list")
    key = make_key(team, opponent, event_date, sport)
    if str(record.get("sport") or "").upper() == "NFL" and not TRACK_NFL_PLAYOFFS:
        day = datetime.strptime(key[:8], "%Y%m%d").replace(hour=12, tzinfo=timezone.utc)
        if is_nfl_playoffs(parse_iso(record.get("kickoff")) or day):
            raise PlayoffsNotTracked(f"{key} is an NFL playoff game; these are not tracked")
    envelope = {
        "recordedAt": record.get("recordedAt") or utcnow_iso(),
        "rows": record["rows"],
        "meta": {k: v for k, v in record.items() if k not in ("rows", "recordedAt")},
    }
    with ledger_lock(path):
        data = read_ledger(path)
        key = _stored_key(data["games"], key)
        game = _ensure_line_fields(data["games"].get(key) or _blank_game(team, opponent, event_date))
        if once and game.get("pre") and not _adds_players(game["pre"], envelope):
            raise SnapshotExists(f"a pre-game snapshot already exists for {key}")
        fill_pre_lines_from_captures(game, envelope)
        game["pre"] = envelope
        data["games"][key] = game
        write_ledger(data, path)
    return envelope


# Sports whose pre snapshot is display-only (the NBA tracker prices from the
# line captures, never from `pre`). NFL is excluded: its tracker locks the
# lines in `pre`/`meta.v6Rows`, so filling them server-side would change its
# inputs.
FILL_PRE_LINES_SPORTS = frozenset({"NBA"})


def _norm_player(name: Any) -> str:
    n = re.sub(r"[^a-z0-9 ]", "", str(name or "").lower())
    n = re.sub(r"\b(jr|sr|ii|iii|iv)\b", "", n)
    return re.sub(r"\s+", " ", n).strip()


def _over_under_pick(projection: Any, sd: Any, line: float) -> dict:
    """Python mirror of src/lib/propEdge.ts computeOverUnderEdge (pick/prob/edge)."""
    if not isinstance(projection, (int, float)) or not isinstance(sd, (int, float)) or sd <= 0:
        return {"pick": "over", "prob": 0.5, "edge": 0}
    s = max(float(sd), 0.01)
    p_over = 1.0 - 0.5 * (1.0 + math.erf((line - projection) / s / math.sqrt(2.0)))
    return {"pick": "over" if projection - line >= 0 else "under", "prob": p_over, "edge": projection - line}


def fill_pre_lines_from_captures(game: dict, envelope: dict) -> int:
    """Fill book lines missing from a pre snapshot's rows from the banked DK captures.

    The panel builds each row's line from its own /api/dk-props request; when
    that request fails (e.g. mid-deploy) the snapshot used to be saved — and,
    being write-once, locked — with no lines at all. Rows still missing a line
    take it from the latest capture taken strictly before both the snapshot
    and kickoff, so nothing after the snapshot can leak in. Rows that already
    carry a line are never touched. Returns the number of rows filled.
    """
    meta = envelope.get("meta") or {}
    if str(meta.get("sport") or "").upper() not in FILL_PRE_LINES_SPORTS:
        return 0
    rows = envelope.get("rows") or []
    if not any(isinstance(r, dict) and r.get("line") is None for r in rows):
        return 0
    snap_at = parse_iso(envelope.get("recordedAt"))
    kickoff = parse_iso(meta.get("kickoff")) or parse_iso(game.get("kickoff"))
    if snap_at is None:
        return 0
    cutoff = min(snap_at, kickoff) if kickoff else snap_at
    capture = None
    for snap in game.get("lines") or []:
        ts = parse_iso(snap.get("recordedAt")) if isinstance(snap, dict) else None
        if ts is not None and ts < cutoff and (capture is None or ts > capture[0]):
            capture = (ts, snap)
    if capture is None:
        return 0
    index: dict = {}
    for r in capture[1].get("lines") or []:
        if not isinstance(r, dict) or not r.get("line") or r.get("over") is None or r.get("under") is None:
            continue
        index.setdefault((_norm_player(r.get("player")), r.get("stat")), r)
    filled = 0
    for row in rows:
        if not isinstance(row, dict) or row.get("line") is not None:
            continue
        hit = index.get((_norm_player(row.get("player")), row.get("stat")))
        if not hit:
            continue
        line = float(hit["line"])
        row.update(line=line, book=hit.get("book"), over=hit["over"], under=hit["under"], books=1,
                   **_over_under_pick(row.get("projection"), row.get("pred_sd"), line))
        filled += 1
    if filled:
        meta["linesFilledFrom"] = {"capturedAt": capture[1].get("recordedAt"), "rows": filled}
        envelope["meta"] = meta
    return filled


def _coerce_line_row(row: Any) -> Optional[dict]:
    """Normalize one book-line row to {player, stat, line, book, over, under}.

    Returns None for rows without a usable (player, stat, positive line).
    Odds-only markets (line 0 / missing over-under) are kept with line=None
    so grading can distinguish "no line" from "line 0".
    """
    if not isinstance(row, dict):
        return None
    player = str(row.get("player") or "").strip()
    stat = str(row.get("stat") or "").strip()
    if not player or not stat:
        return None
    try:
        line = float(row["line"]) if row.get("line") is not None else None
    except (TypeError, ValueError):
        line = None
    if line is not None and not (line > 0):
        line = None
    out = {"player": player, "stat": stat, "line": line}
    for k in ("book", "over", "under", "books"):
        if row.get(k) is not None:
            out[k] = row[k]
    return out


def _closing_candidate(game: dict) -> Optional[dict]:
    """The frozen closing-line snapshot for a game.

    Deterministic: the latest capture taken strictly before kickoff. Falls back
    to the pre-snapshot's embedded lines for games that never recorded hourly
    captures (or whose only captures post-date kickoff) so grading still gets a
    number instead of silently skipping the game. Never returns a post-kickoff
    capture.
    """
    latest = latest_pre_kickoff(game)
    if latest is not None:
        return {**latest, "frozen": True}
    pre = game.get("pre") or {}
    fallback = [r for r in (_coerce_line_row(r) for r in (pre.get("rows") or [])) if r and r.get("line")]
    if not fallback:
        return None
    return {"recordedAt": pre.get("recordedAt") or utcnow_iso(),
            "source": "pre-snapshot", "lines": fallback, "frozen": True}


def record_lines(team: str, opponent: str, event_date: str, record: dict,
                 path: Optional[Path] = None, sport: Optional[str] = None) -> dict:
    """Append one timestamped book-line snapshot (hourly pre-game refresh).

    ``record``: {"lines": [{player, stat, line, book?, over?, under?}, ...],
                 "source"?: str, "recordedAt"?: iso, "kickoff"?: iso}.
    Snapshots are append-only and capped at MAX_LINE_SNAPSHOTS; once
    ``finalLines`` is frozen (see freeze_final_lines) new snapshots are still
    stored but no longer move the frozen closing lines. ``kickoff`` (when
    supplied) is persisted so only captures strictly before it can become the
    graded closing line.
    """
    if not isinstance(record, dict) or not isinstance(record.get("lines"), list):
        raise ValueError("lines record must be an object with a 'lines' list")
    rows = []
    for r in record["lines"]:
        coerced = _coerce_line_row(r)
        if coerced is None:
            raise ValueError(f"bad line row: {r!r}")
        rows.append(coerced)
    kickoff = normalize_kickoff(record.get("kickoff"))
    key = make_key(team, opponent, event_date, sport)
    snapshot = {
        "recordedAt": record.get("recordedAt") or utcnow_iso(),
        "source": record.get("source") or "scraper",
        "lines": rows,
    }
    with ledger_lock(path):
        data = read_ledger(path)
        key = _stored_key(data["games"], key)
        game = _ensure_line_fields(data["games"].get(key) or _blank_game(team, opponent, event_date))
        snaps = game.get("lines") or []
        if len(snaps) >= MAX_LINE_SNAPSHOTS:
            snaps = snaps[-(MAX_LINE_SNAPSHOTS - 1):]
        snaps.append(snapshot)
        game["lines"] = snaps
        # Persist kickoff once (first writer wins); only a placeholder is replaced.
        if kickoff and (not game.get("kickoff") or (
                is_placeholder_kickoff(game["kickoff"]) and not is_placeholder_kickoff(kickoff))):
            game["kickoff"] = kickoff
        # Pre-final: the newest capture strictly before kickoff doubles as the
        # closing-line candidate. Once frozen, finalLines stays put.
        if not (game.get("finalLines") or {}).get("frozen"):
            candidate = latest_pre_kickoff(game)
            if candidate is not None:
                game["finalLines"] = candidate
        data["games"][key] = game
        write_ledger(data, path)
    return snapshot


def freeze_final_lines(team: str, opponent: str, event_date: str,
                       path: Optional[Path] = None, sport: Optional[str] = None) -> Optional[dict]:
    """Freeze the closing lines: the most recent snapshot before the game ended.

    Idempotent — a second call returns the already-frozen snapshot. Returns
    None when no line snapshot exists yet.
    """
    key = make_key(team, opponent, event_date, sport)
    with ledger_lock(path):
        data = read_ledger(path)
        key = _stored_key(data["games"], key)
        game = _ensure_line_fields(data["games"].get(key) or _blank_game(team, opponent, event_date))
        current = game.get("finalLines")
        if current and current.get("frozen"):
            return current
        frozen = _closing_candidate(game)
        if frozen is None:
            return None
        game["finalLines"] = frozen
        data["games"][key] = game
        write_ledger(data, path)
    return frozen


def record_live(team: str, opponent: str, event_date: str, record: dict,
                path: Optional[Path] = None, sport: Optional[str] = None) -> dict:
    """Append one live in-game stat point. Caps the per-game list."""
    if not isinstance(record, dict) or not isinstance(record.get("rows"), dict):
        raise ValueError("live record must be an object with a 'rows' object")
    key = make_key(team, opponent, event_date, sport)
    point = dict(record)
    point["recordedAt"] = record.get("recordedAt") or utcnow_iso()
    is_final = point.get("final") is True or point.get("state") == "post"
    with ledger_lock(path):
        data = read_ledger(path)
        key = _stored_key(data["games"], key)
        game = _ensure_line_fields(data["games"].get(key) or _blank_game(team, opponent, event_date))
        live = game.get("live") or []
        # Idempotent replay: two views (team page + game page) record the same
        # period independently, seconds apart (different clocks). A point
        # matching the last one in period/state/final + payload is a
        # duplicate, not new information. Genuine corrections (changed rows)
        # still append.
        def _sig(p: dict) -> str:
            return json.dumps({
                "quarters": p.get("quarters"),
                "state": p.get("state"),
                "final": p.get("final"),
                "rows": p.get("rows"),
                "substitutions": p.get("substitutions"),
                "backupProjections": p.get("backupProjections"),
            }, sort_keys=True, default=str)
        if live and _sig(live[-1]) == _sig(point):
            return live[-1]
        if len(live) >= MAX_LIVE_RECORDS:
            live = live[-(MAX_LIVE_RECORDS - 1):]
        live.append(point)
        game["live"] = live
        if is_final and not (game.get("finalLines") or {}).get("frozen"):
            # Lock the closing lines to the latest pre-kickoff snapshot so
            # in-play and post-game refreshes can't rewrite what the model is
            # graded on.
            frozen = _closing_candidate(game)
            if frozen is not None:
                game["finalLines"] = frozen
        data["games"][key] = game
        write_ledger(data, path)
    return point


def _final_actuals(game: dict) -> dict:
    """Player -> stat -> actual from the latest final live point.

    Only completed games grade (a point with ``final: true`` or ``state:
    'post'``) — grading a mid-game point against partial stats would pollute
    the running accuracy.
    """
    live = game.get("live") or []
    finals = [p for p in live if p.get("final") is True or p.get("state") == "post"]
    if not finals:
        return {}
    rows = finals[-1].get("rows") or {}
    return rows if isinstance(rows, dict) else {}


def _closing_line_map(game: dict) -> dict:
    """(player, stat) -> closing line from frozen finalLines (or latest)."""
    final = game.get("finalLines")
    if not final:
        snaps = game.get("lines") or []
        final = snaps[-1] if snaps else None
    if not final:
        # Oldest games: lines live only on the pre rows.
        pre_rows = ((game.get("pre") or {}).get("rows")) or []
        out: dict = {}
        for r in pre_rows:
            c = _coerce_line_row(r)
            if c and c.get("line"):
                out[(c["player"], c["stat"])] = c["line"]
        return out
    out = {}
    for r in (final.get("lines") or []):
        if isinstance(r, dict) and r.get("player") and r.get("stat") and r.get("line"):
            out[(r["player"], r["stat"])] = r["line"]
    return out


def grade_game(game: dict) -> Optional[dict]:
    """Grade one game's pre snapshot vs final actuals at the closing lines.

    Returns None when the game has no pre rows or no final actuals yet.
    Per row: projection error |actual - projection|, book pick (pre pick when
    present, else projection vs closing line), hit/miss/push.
    """
    pre_rows = ((game.get("pre") or {}).get("rows")) or []
    if not pre_rows:
        return None
    actuals = _final_actuals(game)
    if not actuals:
        return None
    closing = _closing_line_map(game)
    rows = []
    for r in pre_rows:
        if not isinstance(r, dict):
            continue
        player, stat = r.get("player"), r.get("stat")
        proj = r.get("projection")
        if not player or not stat or not isinstance(proj, (int, float)):
            continue
        per = actuals.get(player) if isinstance(actuals.get(player), dict) else None
        actual = per.get(stat) if per else None
        if not isinstance(actual, (int, float)):
            continue
        line = closing.get((player, stat))
        if line is None and isinstance(r.get("line"), (int, float)) and r["line"] > 0:
            line = r["line"]
        pick = r.get("pick") if r.get("pick") in ("over", "under") else None
        if pick is None and isinstance(line, (int, float)):
            pick = "over" if proj >= line else "under"
        outcome = None
        if pick and isinstance(line, (int, float)):
            if actual == line:
                outcome = "push"
            else:
                outcome = "hit" if ((pick == "over") == (actual > line)) else "miss"
        rows.append({
            "player": player, "stat": stat,
            "projection": proj, "actual": actual,
            "absError": abs(actual - proj),
            "line": line, "pick": pick, "outcome": outcome,
        })
    if not rows:
        return None
    scored = [r for r in rows if r["outcome"] in ("hit", "miss")]
    return {
        "rows": rows,
        "n": len(rows),
        "mae": sum(r["absError"] for r in rows) / len(rows),
        "picks": len(scored) + sum(1 for r in rows if r["outcome"] == "push"),
        "hits": sum(1 for r in rows if r["outcome"] == "hit"),
        "pushes": sum(1 for r in rows if r["outcome"] == "push"),
        "hitRate": (sum(1 for r in rows if r["outcome"] == "hit") / len(scored)) if scored else None,
    }


def grade_ledger(path: Optional[Path] = None) -> dict:
    """Running accuracy across every graded game in the ledger."""
    data = read_ledger(path)
    games = []
    all_rows: list = []
    for key in sorted(data["games"]):
        g = grade_game(data["games"][key])
        if not g:
            continue
        games.append({"key": key,
                      "eventDate": data["games"][key].get("eventDate"),
                      "team": data["games"][key].get("team"),
                      "opponent": data["games"][key].get("opponent"),
                      **{k: v for k, v in g.items() if k != "rows"}})
        all_rows.extend(g["rows"])
    scored = [r for r in all_rows if r["outcome"] in ("hit", "miss")]
    return {
        "games": len(games),
        "props": len(all_rows),
        "mae": (sum(r["absError"] for r in all_rows) / len(all_rows)) if all_rows else None,
        "picks": len(scored) + sum(1 for r in all_rows if r["outcome"] == "push"),
        "hits": sum(1 for r in all_rows if r["outcome"] == "hit"),
        "pushes": sum(1 for r in all_rows if r["outcome"] == "push"),
        "hitRate": (sum(1 for r in all_rows if r["outcome"] == "hit") / len(scored)) if scored else None,
        "byGame": games,
    }


def read_record_file(data_path: str) -> Any:
    with open(data_path, "r", encoding="utf-8") as f:
        return json.load(f)
