"""Keyless DraftKings player-prop O/U lines — the free DK sportscontent pipeline.

Straight from DraftKings' own API (no key, no aggregator, no scraper container):
one league feed gives the event slate, each prop category is a separate board
keyed by event id + category id. Plain requests get a 403 (Akamai bot wall), so
fetches go through curl_cffi's Chrome TLS impersonation.

This replaces the Docker scraper as the primary line source for the site
(``/api/dk-props`` shells out to ``python -m propmodel.dk_props``), and the
hourly line-refresh banks closing lines through it too. Output is the same
row/envelope shape the scraper API produced, so the front-end join
(panel ``scrapedLineFor``) and the ledger flatten read it unchanged:

    {"results": {"DK NJ": {"props": [...], "count": N,
                            "timestamp": iso, "source": "dk-direct"}}}

Board layout learned from the live API (see ``boards`` notes):
- NFL categories: "Passing Props", "Rushing Props", "Receiving Props",
  "TD Scorers" (note DK's own trailing spaces some weeks — always strip).
- NBA categories: "Player Points", "Player Threes", "Player Rebounds",
  "Player Assists" (no "props" in the name — that is why scraping-by-'prop'
  name came up empty for basketball).
- Every board mixes "X O/U" markets (real over/under with both sides priced)
  with milestone ladders ("10+ Points", odds-only, no over/under) and
  period-scoped ("1st Half Rebounds") variants. O/U markets carry the line in
  each selection's ``points`` and Over/Under in ``label``; participants
  ``metadata``-free: player full name + ``venueRole`` ("HomePlayer"/"AwayPlayer").

Phase/question details kept deliberately in sync with the old scraper module
so the panel's expectations (positive line, both sides' American odds, no
'+' / 'most' / milestone boards) hold.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from .ledger import parse_iso

logger = logging.getLogger(__name__)

DK_API_BASE = "https://sportsbook-nash.draftkings.com/api/sportscontent/dkusoh/v1"
DK_IMPERSONATE = "chrome"
# Kept "DK NJ" to match every snapshot the ledger already graded against.
DK_BOOK_LABEL = "DK NJ"

# League ids as served by the dkusoh (Ohio) sportscontent API.
DK_LEAGUE_IDS = {
    "NFL": "88808",
    "NBA": "42648",
    "NHL": "42133",
    "MLB": "84240",
}

# Prop board categories per sport, by (stripped, lowercased) name. NFL boards
# are named explicitly; NBA uses the bare stat names. NHL/MLB boards follow the
# same convention ("Player Shots on Goal" / "Batter Hits" — unmatched names
# simply yield no boards, the fetch still degrades gracefully).
DK_CATEGORIES = {
    "NFL": ("passing props", "rushing props", "receiving props", "td scorers"),
    "NBA": ("player points", "player threes", "player rebounds", "player assists"),
    "NHL": ("player goals", "player assists", "player total saves", "goalie props", "player shots on goal"),
    "MLB": ("batter hits", "batter total bases", "batter home runs",
            "batter rbis", "pitcher strikeouts"),
}
DK_CATEGORIES_BY_KEYWORD = {
    # Every sport outside NFL: also accept boards named "<anything> props"
    # that are not game/team boards, mirroring the old discovery fallback.
    "NBA": "player",
    "NHL": "player",
    "MLB": "batter|pitcher",
}

# Market-name -> model stat. Ordered most-specific first. Mirrors the scraper's
# DK_KEYWORDS so stat keys match the panel join and historical snapshots.
DK_KEYWORDS = {
    "NFL": [
        ("passing_yards", "passing_yards"),
        ("rushing_yards", "rushing_yards"),
        ("receiving_yards", "receiving_yards"),
        ("receptions_total", "receptions"),
        ("receptions", "receptions"),
        ("passing_touchdown", "passing_tds"),
        ("passing_tds", "passing_tds"),
        ("rushing_touchdown", "tds"),
        ("receiving_touchdown", "tds"),
        ("anytime_touchdown", "tds"),
        ("anytime_td", "tds"),
        ("passing_attempts", "passing_attempts"),
        ("rushing_attempts", "rushing_attempts"),
        ("interceptions", "interceptions"),
    ],
    "NBA": [
        ("points_rebounds_assists", "points_rebounds_assists"),
        ("points_rebounds", "points_rebounds"),
        ("points_assists", "points_assists"),
        ("rebounds_assists", "rebounds_assists"),
        ("steals_blocks", "steals_blocks"),
        ("three_pointers", "threes"),
        ("three_point_field_goals_made", "threes"),
        ("points", "points"),
        ("rebounds", "rebounds"),
        ("rebs", "rebounds"),
        ("assists", "assists"),
    ],
    "NHL": [
        ("shots_on_goal", "shots"),
        ("saves", "saves"),
        ("goals", "goals"),
        ("assists", "assists"),
        ("points", "points"),
    ],
    "MLB": [
        ("total_bases", "total_bases"),
        ("home_runs", "home_runs"),
        ("strikeouts", "strikeouts"),
        ("hits", "hits"),
        ("rbis", "rbis"),
    ],
}

# Combo / milestone / period boards are not the full-game single-stat O/U the
# model grades against; letting them through would post a second, conflicting
# line for the same (player, stat).
_DK_SKIP_RE = re.compile(
    r"\+|\bmost\b|milestone|first_|last_|to_record|combo|either"
    r"|\bhalf\b|\bquarter\b|\bqtr\b|\bperiod\b|\bovertime\b|\bregulation\b",
    re.IGNORECASE,
)

# DK shortName -> canonical abbreviation (the board spells some teams
# differently from ESPN/fantasy codes). ESPN calls Utah UTAH in both leagues.
_DK_ALIASES = {
    "NBA": {"NY": "NYK", "GS": "GSW", "SA": "SAS", "NO": "NOP",
            "WSH": "WAS", "PHX": "PHO", "UTAH": "UTA", "UTH": "UTA"},
    "NFL": {"WSH": "WAS"},
    "NHL": {"WSH": "WAS", "UTAH": "UTA"},
    "MLB": {"WSH": "WAS"},
}

SELECT_LABELS = ("over", "under")
_CACHE_TTL_DEFAULT = 30 * 60  # seconds — DK moves lines slowly pre-game


# CLI exit codes: "not posted yet" is an answer, anything else is an outage.
EXIT_FAILED = 3
EXIT_NOT_LISTED = 4  # DraftKings has no open event for this game
EXIT_NO_PROPS = 5    # the event is up, its player O/U boards are not


class NotPosted(RuntimeError):
    def __init__(self, exit_code: int, message: str):
        super().__init__(message)
        self.exit_code = exit_code


def _canonical(abbr: str, sport: str) -> str:
    """Fold non-canonical DK shortNames ('NY' -> 'NYK') before matching."""
    up = (abbr or "").strip().upper()
    return _DK_ALIASES.get(sport, {}).get(up, up)


def _dk_get(path: str, timeout: float = 30.0):
    """GET a DraftKings sportscontent path with Chrome TLS impersonation."""
    from curl_cffi import requests as ccr  # only in .venv (see requirements)
    resp = ccr.get(DK_API_BASE + path, impersonate=DK_IMPERSONATE, timeout=timeout)
    if resp.status_code != 200:
        raise RuntimeError(f"DK HTTP {resp.status_code} for {path}")
    return resp.json()


def _american(t: dict) -> int | None:
    """American price as int. DK renders the minus sign as U+2212."""
    raw = ((t.get("displayOdds") or {}).get("american"))
    if raw is None:
        return None
    try:
        return int(str(raw).replace("−", "-").replace("+", ""))
    except (TypeError, ValueError):
        return None


def _stat_key(market_name: str, sport: str) -> str | None:
    """DK market name -> model stat key (None for non-modelled markets)."""
    name = (market_name or "").strip()
    if _DK_SKIP_RE.search(name):
        return None
    t = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")
    for kw, stat in DK_KEYWORDS.get(sport, []):
        if kw in t:
            return stat
    return None


@dataclass(frozen=True)
class DkRow:
    player: str
    stat: str
    market: str
    line: float
    over: int | None
    under: int | None
    team: str | None


def _team_roles(event: dict, sport: str) -> dict[str, str]:
    """Canonical abbreviation -> "Home"/"Away" from the event participants."""
    out: dict[str, str] = {}
    for p in event.get("participants") or []:
        role = str(p.get("venueRole") or "")
        short = ((p.get("metadata") or {}).get("shortName")) or ""
        abbr = _canonical(short, sport)
        if abbr and role in ("Home", "Away"):
            out[abbr] = role
    return out


_ET = ZoneInfo("America/New_York")
# Longer than any listing drift or a doubleheader's gap needs, shorter than the
# gap between games on consecutive days.
_SAME_GAME = timedelta(hours=12)


def _is_game(start: datetime | None, day: str, tip: datetime | None) -> bool:
    """Does an event starting at ``start`` fit the requested game?"""
    if start is None:
        return False
    if tip:
        return abs(start - tip) <= _SAME_GAME
    # callers name the day in UTC (ESPN) or US Eastern
    return day in (start.strftime("%Y%m%d"), start.astimezone(_ET).strftime("%Y%m%d"))


def _find_event(feed: dict, team: str, opponent: str, day: str, sport: str,
                game_time: str | None = None) -> dict:
    """Match a DK event by team pair + start day (UTC-day tolerant).

    ``day`` is YYYYMMDD local; DK's ``startEventDate`` is UTC, so a 21:10 ET
    tip lands on calendar+1 UTC. The requested day, the day after and the day
    before all count; with a single open same-pair event in the feed that one
    is the game even when the calendar drifts further (books list only a few
    games per pair, and same-pair rematches within the slate window are rare).

    That last rule is NFL only. NBA, NHL and MLB teams do meet again within the
    window, so there the event must start on the day (near ``game_time``, ISO
    UTC, when given): never another game's lines.
    """
    league_id = DK_LEAGUE_IDS.get(sport)
    if not league_id:
        raise RuntimeError(f"no DraftKings league id for {sport}")
    want = {_canonical(team, sport), _canonical(opponent, sport)}
    if len(want) != 2:
        raise RuntimeError("team and opponent must be distinct abbreviations")

    candidates: list[tuple[dict, str]] = []
    for e in feed.get("events") or []:
        if set(_team_roles(e, sport)) != want:
            continue
        status = str(e.get("status") or "").upper()
        if status not in ("NOT_STARTED", "OPEN", "SCHEDULED"):
            continue
        start = re.sub(r"\D", "", str(e.get("startEventDate") or ""))[:8]
        candidates.append((e, start))

    if sport != "NFL":
        tip = parse_iso(game_time)
        starts = {id(e): parse_iso(e.get("startEventDate")) for e, _ in candidates}
        candidates = [c for c in candidates if _is_game(starts[id(c[0])], day, tip)]
        if candidates and tip:
            return min((e for e, _ in candidates), key=lambda e: abs(starts[id(e)] - tip))

    if not candidates:
        raise NotPosted(EXIT_NOT_LISTED, f"no open DraftKings event for {team} vs {opponent}")

    def _diff(start: str) -> int:
        try:
            a = int(start) if len(start) == 8 else int(day or "0")
        except ValueError:
            return 10**8
        ref = int(day) if len(day) == 8 else a
        return abs(a - ref) if abs(a - ref) != 10001 else 1  # month-boundary drift is 1 day

    if len(day) == 8:
        exact = [(e, s) for e, s in candidates if _diff(s) <= 1]
        candidates = exact or candidates
    candidates.sort(key=lambda c: (_diff(c[1]), str(c[0].get("startEventDate") or "")))
    return candidates[0][0]


def _board_rows(board: dict, sport: str, team_roles: dict[str, str]) -> list[DkRow]:
    """One category board -> O/U line rows (both sides priced, line > 0)."""
    markets = {str(m.get("id")): m for m in (board.get("markets") or [])}
    by_market: dict[str, list] = {}
    for s in board.get("selections") or []:
        by_market.setdefault(str(s.get("marketId")), []).append(s)

    rows: list[DkRow] = []
    for market_id, sels in by_market.items():
        m = markets.get(market_id)
        if not m:
            continue
        mname = str((m.get("marketType") or {}).get("name") or m.get("name") or "")
        stat = _stat_key(mname, sport)
        if not stat:
            continue
        grouped: dict[tuple, dict] = {}
        for s in sels:
            label = str(s.get("label") or "").strip().lower()
            if label not in SELECT_LABELS:
                continue
            try:
                points = float(s.get("points"))
            except (TypeError, ValueError):
                continue
            part = (s.get("participants") or [{}])[0]
            pname = part.get("name")
            if not pname:
                continue
            role = str(part.get("venueRole") or "").replace("Player", "")
            abbr = next((a for a, r in team_roles.items() if r == role), None)
            g = grouped.setdefault((str(pname), points), {"over": None, "under": None, "team": None})
            g[label] = _american(s)
            if abbr:
                g["team"] = abbr
        for (pname, points), pr in grouped.items():
            # A usable line needs both sides' prices and a positive number.
            if pr["over"] is None or pr["under"] is None or not (points > 0):
                continue
            rows.append(DkRow(
                player=str(pname), stat=stat, market=mname,
                line=float(points), over=pr["over"], under=pr["under"],
                team=pr["team"],
            ))
    return rows


def fetch_dk_lines(sport: str, team: str, opponent: str, game_date: str,
                   game_time: str | None = None) -> dict:
    """DraftKings player-prop O/U slate for one game (keyless, live fetch).

    Returns the scraper-compatible envelope under ``results``.
    """
    sport = (sport or "NFL").upper()
    league_id = DK_LEAGUE_IDS.get(sport)
    if not league_id:
        raise RuntimeError(f"no DraftKings league id for {sport}")
    day = re.sub(r"\D", "", game_date or "")[:8]
    if len(day) != 8:
        raise RuntimeError("game_date must be YYYYMMDD")

    feed = _dk_get(f"/leagues/{league_id}")
    if not feed.get("events"):
        raise RuntimeError(f"DraftKings returned an empty {sport} feed")
    event = _find_event(feed, team, opponent, day, sport, game_time)
    event_id = str(event["id"])
    team_roles = _team_roles(event, sport)

    # Boards by (stripped, lowercase) category name; anything the sport does
    # not name explicitly simply yields nothing for that category.
    want = set(DK_CATEGORIES.get(sport, ()))
    rows: list[DkRow] = []
    unread = None
    for cat in feed.get("categories") or []:
        name = str(cat.get("name") or "").strip().lower()
        cat_id = cat.get("id")
        if cat_id is None:
            continue
        if name not in want:
            continue
        try:
            board = _dk_get(f"/events/{event_id}/categories/{cat_id}")
        except Exception as e:
            logger.warning("DK category %s failed: %s", cat.get("name"), str(e)[:120])
            unread = e
            continue
        rows.extend(_board_rows(board, sport, team_roles))

    # Dedupe across boards sharing a market (TD Scorers re-lists the touchdown
    # O/Us found under the position boards).
    seen: set[tuple] = set()
    unique: list[DkRow] = []
    for r in rows:
        k = (r.player, r.stat, r.line)
        if k in seen:
            continue
        seen.add(k)
        unique.append(r)
    if not unique:
        if unread is not None:
            raise RuntimeError(f"DraftKings boards could not be read: {unread}")
        raise NotPosted(
            EXIT_NO_PROPS,
            f"DraftKings posted no O/U player props for {team} vs {opponent} on {day} "
            "(boards often appear within ~1-2 days of the game)")

    now = datetime.now(timezone.utc).isoformat()
    props = [{
        "player": r.player, "stat": r.stat, "market": r.market,
        "line": r.line, "over": r.over, "under": r.under,
        "sportsbook": DK_BOOK_LABEL, "team": r.team, "timestamp": now,
    } for r in unique]
    logger.info("dk-direct event %s: %d prop rows", event_id, len(props))
    return {
        "results": {
            DK_BOOK_LABEL: {
                "props": props,
                "count": len(props),
                "timestamp": now,
                "source": "dk-direct",
            },
        },
        "total_props": len(props),
        "scrape_time": now,
    }


# ── disk cache ───────────────────────────────────────────────────────────────
# Repeated visits (panel polls, cron + manual runs) must not hammer DK's API —
# Akamai throttles and the lines barely move pre-game. One file per game under
# cache/dk/ with the fetch timestamp inside.
#
# The cache is for DISPLAY only. Anything that banks prices (line_refresh.py
# captures, late-capture, the tracker locks that price from them) asks the
# route for a fresh pull (``--refresh``), and /api/dk-props never reads or
# writes it for NFL (the NFL pre-game snapshot prices tracker picks directly).
# A hit is marked ``"cached": true`` (never persisted) so callers can refuse it;
# ``scrape_time`` inside always stays the original DK fetch time.
# Least privilege: dirs 0750, files 0640, owned by the user that runs the site
# (kc-llm in prod), written atomically.

CACHE_DIR_MODE = 0o750
CACHE_FILE_MODE = 0o640


def _cache_dir(cache_root: str | None) -> Path:
    root = Path(cache_root or (Path(__file__).resolve().parent.parent / "cache"))
    return root / "dk"


def _cache_path(sport: str, team: str, opponent: str, game_date: str, cache_root: str | None) -> Path:
    day = re.sub(r"\D", "", game_date or "")[:8]
    return _cache_dir(cache_root) / f"{sport}_{(team or '').upper()}_{(opponent or '').upper()}_{day}.json"


def _write_cache(path: Path, out: dict) -> None:
    import os
    import tempfile
    try:
        path.parent.mkdir(mode=CACHE_DIR_MODE, parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".dk-", suffix=".tmp", dir=str(path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                os.fchmod(f.fileno(), CACHE_FILE_MODE)
                f.write(json.dumps(out))
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except OSError:
        logger.warning("dk cache write failed: %s", path)


def fetch_dk_lines_cached(sport: str, team: str, opponent: str, game_date: str,
                          ttl_s: int = _CACHE_TTL_DEFAULT, cache_root: str | None = None,
                          refresh: bool = False, game_time: str | None = None) -> dict:
    """``fetch_dk_lines`` with a transparent disk cache (default TTL 30 min).

    ``refresh=True`` never reads the cache (always a live DK fetch) but still
    writes the result, so a banking pull refreshes what the panels see."""
    day = re.sub(r"\D", "", game_date or "")[:8]
    sport = (sport or "NFL").upper()
    path = _cache_path(sport, team, opponent, day, cache_root)
    if not refresh and path.exists():
        try:
            age = time.time() - path.stat().st_mtime
            if 0 <= age <= ttl_s:
                body = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(body, dict) and body.get("results"):
                    logger.info("dk cache hit %s", path.name)
                    return {**body, "cached": True}
        except (OSError, json.JSONDecodeError):
            pass
    out = fetch_dk_lines(sport, team, opponent, day, game_time=game_time)
    _write_cache(path, out)
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="propmodel.dk_props",
        description="DraftKings player-prop O/U lines (keyless sportscontent pipeline)")
    ap.add_argument("--sport", choices=sorted(DK_LEAGUE_IDS), default="NFL")
    ap.add_argument("--team", required=True, help="2-4 letter abbreviation (ESPN/fantasy code)")
    ap.add_argument("--opponent", required=True)
    ap.add_argument("--game-date", required=True, help="YYYYMMDD (game's local calendar day)")
    ap.add_argument("--game-time", default=None, help="scheduled start, ISO UTC (picks the right game of a rematch)")
    ap.add_argument("--cache-ttl-min", type=int, default=_CACHE_TTL_DEFAULT // 60)
    ap.add_argument("--no-cache", action="store_true", help="bypass the disk cache (no read, no write)")
    ap.add_argument("--refresh", action="store_true",
                    help="live fetch (never a cache hit) that still writes the cache — for banked captures")
    ap.add_argument("--cache-root", default=None, help="override the cache directory root")
    ap.add_argument("--out", default=None, help="also write the JSON envelope to this path")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

    def run():
        if args.no_cache:
            return fetch_dk_lines(args.sport, args.team, args.opponent, args.game_date, game_time=args.game_time)
        return fetch_dk_lines_cached(args.sport, args.team, args.opponent, args.game_date,
                                     ttl_s=max(60, args.cache_ttl_min * 60),
                                     cache_root=args.cache_root, refresh=args.refresh, game_time=args.game_time)

    try:
        out = run()
    except NotPosted as e:
        print(json.dumps({"error": "DK_NOT_POSTED", "message": str(e)}), file=sys.stderr)
        return e.exit_code
    except Exception as e:
        print(json.dumps({"error": "DK_FETCH_FAILED", "message": str(e)}), file=sys.stderr)
        return EXIT_FAILED
    text = json.dumps(out)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
