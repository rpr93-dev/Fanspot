"""Hourly prop-line refresh (cron-safe, all sports).

Keeps DraftKings lines fresh in the hour-by-hour run-up to first pitch /
kickoff / tip-off / puck drop and banks the closing snapshot used for grading:

  1. Finds pre-game games kicking off within --hours (default 168 = 7d):
     NFL via /api/schedule-week (current + next two slates), NBA/NHL/MLB via
     ESPN's public scoreboard feed (one call per US/Eastern date in the window,
     starting 6 h back so late tips and last night's finals stay visible).
  2. Per game: POST /api/dk-props (fresh keyless DraftKings lines from the
     DK sportscontent pipeline; the Docker scraper stays as the route's
     internal fallback),
     flatten the props to closing-line rows, POST them to /api/prop-ledger
     as a `lines` snapshot (append-only, capped server-side).
  3. For games now FINAL: POST /api/prop-ledger `finalize` so the most recent
     pre-final snapshot is frozen as the closing lines for the running grade.

Snapshots are cheap and idempotent — running this hourly is the intended
cadence (cron: `0 * * * * .../prop-model/line-refresh.sh`). Games already
final are scrape-skipped (books pull the slate) but still finalized.

Usage: .venv/bin/python line_refresh.py [--hours 168] [--base http://localhost:3000]
"""

import argparse
import datetime as dt
import json
import os
import sys
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

SCRAPE_TIMEOUT = 180
# NBA simulated tracker: lock once the game is this close to tip (lines and
# injury news have mostly settled; the hourly cadence guarantees one pass).
NBA_LOCK_WINDOW = dt.timedelta(hours=3)
# Post-lineup shadow lock (tracker_nba.lock_late enforces its own 60 min bound).
NBA_LATE_WINDOW = dt.timedelta(minutes=55)
GET_TIMEOUT = 60

# The site's /api/dk-props is token-bucketed (30/min + burst) like the scraper
# was, so one abusive client can't monopolise the pipeline. An hourly sweep of
# a whole week's slate legitimately exceeds that, so pace the loop and honour
# Retry-After instead of dropping games.
MAX_RETRIES = 8
PACING_SECONDS = 0.4

NFL_LAST_WEEK = 22  # /api/schedule-week: 1-18, then the playoff rounds as 19-22

# NFL ledger keys use the fantasy abbreviations (the panel's ledgerPair); ESPN
# differs only for Washington. Without this the hourly snapshots for WSH games
# were banked under a key the game page never reads.
NFL_LEDGER_ABBR = {"WSH": "WAS"}


def ledger_pair(g):
    a, h = g["away"].upper(), g["home"].upper()
    if g.get("sport") == "NFL":
        a, h = NFL_LEDGER_ABBR.get(a, a), NFL_LEDGER_ABBR.get(h, h)
    return sorted([a, h])


def ledger_sport(g):
    """Ledger requests name the sport for NHL and MLB only (propmodel.ledger.KEYED_SPORTS)."""
    return {"sport": g["sport"]} if g["sport"] in ("NHL", "MLB") else {}


# ESPN scoreboard league paths for the non-NFL sports (schedule-week is NFL-only).
SCOREBOARD_SPORTS = {
    "NBA": "basketball/nba",
    "NHL": "hockey/nhl",
    "MLB": "baseball/mlb",
}


# ESPN scoreboards are keyed by the US/Eastern calendar date, not UTC. Reading
# UTC dates from `now` dropped the current US evening's board at 00:00 UTC, so
# the hourly refresh stopped capturing every 7-10:30 pm ET tip (median last
# regular capture 119 min before tip, vs 59 for daytime games). Boards are read
# from the ET date of (now - SCOREBOARD_LOOKBACK): a 22:30 PT tip (01:30 ET the
# next day) and the previous evening's finals stay in the window.
ET = ZoneInfo("America/New_York")
SCOREBOARD_LOOKBACK = dt.timedelta(hours=6)

# Banked captures (non-NFL) must be fresh DraftKings pulls stamped with their
# fetch time. /api/dk-props is asked for `fresh` (no in-process / disk cache);
# a response that still says it came from a cache, or whose fetch time is older
# than this, is never banked. NFL requests and records are deliberately left
# byte-identical (registered research experiment on NFL captures): the route
# never serves NFL from the disk cache.
CAPTURE_MAX_AGE = dt.timedelta(minutes=10)
CAPTURE_CLOCK_SKEW = dt.timedelta(minutes=2)


def _utcnow():
    return dt.datetime.now(dt.timezone.utc)


class StaleCapture(RuntimeError):
    """A DK response that must not be banked as a fresh capture."""


def get(base, path, timeout=GET_TIMEOUT):
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        return json.load(r)


def get_json(url, timeout=GET_TIMEOUT):
    req = urllib.request.Request(url, headers={"User-Agent": "Fanspot-line-refresh/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def _retry_after(err, default):
    try:
        raw = err.headers.get("Retry-After")
        if raw is not None:
            return max(1.0, float(raw))
    except (TypeError, ValueError, AttributeError):
        pass
    return default


def post(base, path, body, timeout=SCRAPE_TIMEOUT):
    """POST JSON, backing off (honouring Retry-After) while rate-limited."""
    data = json.dumps(body).encode()
    for attempt in range(MAX_RETRIES + 1):
        req = urllib.request.Request(
            base + path, data=data,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < MAX_RETRIES:
                wait = _retry_after(e, default=2.0 * (attempt + 1))
                print(f"[lines] rate limited on {path}; waiting {wait:.0f}s", flush=True)
                time.sleep(wait)
                continue
            raise


def not_posted(err) -> bool:
    """/api/dk-props answered that DraftKings has no props up for this game yet
    (any other error, including a plain 404 page, is a failure)."""
    if not isinstance(err, urllib.error.HTTPError) or err.code != 404:
        return False
    try:
        return json.load(err).get("error") == "DK_LINES_NOT_POSTED"
    except (ValueError, AttributeError):
        return False


def _flatten_scrape(results):
    """Scraper/DK payload -> closing-line rows.

    Keeps only real O/U lines (positive line + both sides' odds), mirroring
    the panel rules. The ledger freezes the raw snapshot; resolving one
    closing number per player+stat happens at grade time via the pre row /
    latest snapshot.
    """
    # /api/dk-props returns the book map directly; the legacy /api/scraper
    # nested it under another "results" key. Accept either so the sweep keeps
    # working whichever route serves the lines.
    books = results or {}
    if isinstance(books.get("results"), dict):
        books = books["results"]
    rows = []
    for book_key, b in books.items():
        for p in (b or {}).get("props") or []:
            try:
                line = float(p.get("line"))
            except (TypeError, ValueError):
                continue
            if not (line > 0):
                continue
            if p.get("over") is None or p.get("under") is None:
                continue
            if not p.get("player") or not p.get("stat"):
                continue
            market = str(p.get("market") or "").lower()
            if "+" in market or "most" in market:
                continue
            rows.append({
                "player": p["player"],
                "stat": str(p["stat"]).lower(),
                "line": line,
                "book": p.get("sportsbook") or book_key,
                "over": p.get("over"),
                "under": p.get("under"),
            })
    return rows


def _classify(events, now, horizon, pre_games, final_games, seen, sport, week=None, voided=None):
    for e in events or []:
        try:
            kick = dt.datetime.fromisoformat(e["date"].replace("Z", "+00:00"))
        except (KeyError, ValueError):
            continue
        comps = (e.get("competitions") or [{}])[0].get("competitors") or []
        abbr = {c.get("homeAway"): (c.get("team") or {}).get("abbreviation") for c in comps}
        if not abbr.get("away") or not abbr.get("home") or "TBD" in abbr.values():
            continue  # TBD: an undecided playoff matchup
        key = f"{sport}:{e['id']}"
        if key in seen:
            continue
        seen.add(key)
        state = ((e.get("status") or {}).get("type") or {}).get("name", "")
        game = {"eventId": str(e["id"]), "date": e["date"][:10].replace("-", ""),
                "away": abbr["away"], "home": abbr["home"], "sport": sport,
                "kickoff": e["date"], "week": week}
        if voided is not None and ("POSTPONED" in str(state).upper() or "CANCEL" in str(state).upper()):
            voided.append({**game, "status": "canceled" if "CANCEL" in str(state).upper() else "postponed"})
            continue
        if "FINAL" in str(state).upper():
            # Only finalize games that ended recently (past 3 days) — older
            # games are long graded and need no hourly attention.
            if now - dt.timedelta(days=3) <= kick <= now:
                final_games.append(game)
            continue
        if not (now - dt.timedelta(hours=3) <= kick <= horizon):
            continue
        if (e.get("competitions") or [{}])[0].get("timeValid") is False:
            continue  # start time undecided: the date is a midnight placeholder
        pre_games.append(game)


def scoreboard_dates(now, until):
    """ESPN scoreboard dates (YYYYMMDD, US/Eastern) covering now - SCOREBOARD_LOOKBACK .. until."""
    day = (now - SCOREBOARD_LOOKBACK).astimezone(ET).date()
    last = until.astimezone(ET).date()
    out = []
    while day <= last:
        out.append(day.strftime("%Y%m%d"))
        day += dt.timedelta(days=1)
    return out


def scoreboard_games(sport, now, horizon, pre_games, final_games, seen, tag="lines"):
    """Classify every event on the ESPN scoreboards of ``sport`` (NBA/NHL/MLB)
    for the ET dates spanning the window; events are de-duplicated by id via
    ``seen``. Shared by the hourly sweep and the --late-only pass."""
    for day in scoreboard_dates(now, horizon):
        try:
            sb = get_json("https://site.api.espn.com/apis/site/v2/sports/"
                          f"{SCOREBOARD_SPORTS[sport]}/scoreboard?dates={day}", timeout=30)
        except Exception as e:
            print(f"[{tag}] {sport} scoreboard {day} failed: {e}", flush=True)
            continue
        _classify(sb.get("events", []), now, horizon, pre_games, final_games, seen, sport)


def dk_request(g):
    """/api/dk-props body for one game. Non-NFL captures ask for a fresh pull;
    the NFL body is unchanged (see CAPTURE_MAX_AGE)."""
    body = {"team": g["away"], "opponent": g["home"], "gameDate": g["date"],
            "sport": g["sport"].lower(), "gameTime": g.get("kickoff")}
    if g["sport"] != "NFL":
        body["fresh"] = True
    return body


def _parse_ts(value):
    try:
        ts = dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return ts if ts.tzinfo else ts.replace(tzinfo=dt.timezone.utc)


def capture_record(g, rows, source, sc, now=None):
    """Ledger ``lines`` record for a DK response. Non-NFL: refuses cached or
    stale responses and stamps ``recordedAt`` with the DK fetch time (second
    precision, like every other ledger stamp — compaction and tracker oddsAt
    match on it). NFL: exactly the record it always was (server-stamped)."""
    rec = {"lines": rows, "source": source, "kickoff": g.get("kickoff")}
    if g["sport"] == "NFL":
        return rec
    if sc.get("cached"):
        raise StaleCapture("DK response was served from a cache")
    fetched = _parse_ts(sc.get("scrapedAt"))
    if fetched is not None:
        age = (now or _utcnow()) - fetched
        if age > CAPTURE_MAX_AGE or age < -CAPTURE_CLOCK_SKEW:
            raise StaleCapture(f"DK fetch time {sc.get('scrapedAt')} is {age} old")
        rec["recordedAt"] = fetched.astimezone(dt.timezone.utc).isoformat(timespec="seconds")
    return rec


def _late_lock(base, g, t1, t2, tag):
    """Shadow "nba-starter" lock from the capture just banked. The tracker makes
    it a no-op until ESPN has posted both starting fives."""
    try:
        tr = post(base, "/api/prop-tracker",
                  {"action": "lock", "sport": "nba", "late": True, "team": t1, "opponent": t2,
                   "eventDate": g["date"], "eventId": g.get("eventId")}, timeout=180)
        for r in tr.get("results", []):
            why = f" ({r['skipped']})" if r.get("skipped") else ""
            print(f"[tracker] nba late lock {tag}: {r.get('created', 0)} new picks{why}", flush=True)
    except Exception as e:
        print(f"[tracker] nba late lock {tag} FAILED: {e}", flush=True)


def late_pass(base, now) -> int:
    """--late-only: NBA games tipping within NBA_LATE_WINDOW get one fresh DK
    capture and the post-lineup shadow lock. Meant for a */10 cron; touches
    nothing else (no finals, no other leagues) and is idle when no game is near."""
    pre, seen = [], set()
    scoreboard_games("NBA", now, now + NBA_LATE_WINDOW, pre, [], seen, tag="late")
    done = 0
    for g in pre:
        kick = dt.datetime.fromisoformat(g["kickoff"].replace("Z", "+00:00"))
        if not (now < kick <= now + NBA_LATE_WINDOW):
            continue
        tag = f"NBA {g['away']}@{g['home']} {g['date']}"
        try:
            sc = post(base, "/api/dk-props", dk_request(g), timeout=SCRAPE_TIMEOUT)
            rows = _flatten_scrape(sc.get("results"))
            if not rows:
                print(f"[late] {tag}: no lines", flush=True)
                continue
            t1, t2 = ledger_pair(g)
            led = post(base, "/api/prop-ledger",
                       {"action": "lines", "team": t1, "opponent": t2, "eventDate": g["date"],
                        "record": capture_record(g, rows, "late-capture", sc)}, timeout=60)
            if not led.get("ok"):
                raise RuntimeError(f"ledger rejected: {led}")
            # the standard lock is idempotent; it covers a game the hourly run missed
            post(base, "/api/prop-tracker", {"action": "lock", "sport": "nba", "team": t1, "opponent": t2,
                                             "eventDate": g["date"]}, timeout=180)
            _late_lock(base, g, t1, t2, tag)
            done += 1
        except Exception as e:
            print(f"[late] {tag}: not posted yet" if not_posted(e) else f"[late] {tag} FAILED: {e}", flush=True)
        time.sleep(PACING_SECONDS)
    print(f"[late] {now.isoformat()} {done} game(s) near tip handled", flush=True)
    return 0


def main(argv=None, now=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--hours", type=int, default=168)
    ap.add_argument("--base", default="http://localhost:3000")
    ap.add_argument("--late-only", action="store_true",
                    help="only the NBA post-lineup capture for games about to tip (see late-capture.sh)")
    args = ap.parse_args(argv)

    now = now or dt.datetime.now(dt.timezone.utc)
    if args.late_only:
        return late_pass(args.base, now)
    horizon = now + dt.timedelta(hours=args.hours)
    print(f"[lines] {now.isoformat()} window -> {horizon.isoformat()}", flush=True)

    pre_games, final_games, voided = [], [], []
    seen = set()

    # NFL: weekly slates (current + next two).
    try:
        board = get(args.base, "/api/schedule-week?sport=NFL", timeout=60)
    except Exception as e:
        print(f"[lines] schedule-week failed: {e}", flush=True)
        board = None
    if board:
        boards = [board]
        if isinstance(board.get("week"), int):
            for w in range(board["week"] + 1, min(board["week"] + 2, NFL_LAST_WEEK) + 1):
                try:
                    boards.append(get(args.base, f"/api/schedule-week?sport=NFL&week={w}", timeout=60))
                except Exception as e:
                    print(f"[lines] schedule-week week={w} failed: {e}", flush=True)
        for b in boards:
            wk = b.get("week") if isinstance(b.get("week"), int) else None
            _classify(b.get("events", []), now, horizon, pre_games, final_games, seen, "NFL",
                      week=wk, voided=voided)

    # NBA/NHL/MLB: ESPN scoreboard, one call per day in the window.
    for sport in SCOREBOARD_SPORTS:
        scoreboard_games(sport, now, horizon, pre_games, final_games, seen)
    print(f"[lines] {len(pre_games)} pre-game, {len(final_games)} recent finals", flush=True)

    ok = fail = waiting = 0
    for i, g in enumerate(pre_games):
        tag = f"{g['sport']} {g['away']}@{g['home']} {g['date']}"
        # Pace the sweep so the site's token bucket keeps up (it refills at the
        # sustained rate; a tight loop would just queue on Retry-After anyway).
        if i:
            time.sleep(PACING_SECONDS)
        try:
            # /api/dk-props = the keyless DK sportscontent pipeline served by
            # the prop-model venv (curl_cffi, disk-cached, Docker-free). It
            # returns the book map under `results`; _flatten_scrape accepts
            # both that and the legacy nested scraper envelope.
            sc = post(args.base, "/api/dk-props", dk_request(g), timeout=SCRAPE_TIMEOUT)
            rows = _flatten_scrape(sc.get("results"))
            if not rows:
                print(f"[lines] scrape {tag}: no O/U lines returned", flush=True)
                fail += 1
                continue
            # Canonical key: sorted pair so both team pages share one record.
            t1, t2 = ledger_pair(g)
            led = post(args.base, "/api/prop-ledger",
                       {"action": "lines", "team": t1, "opponent": t2,
                        "eventDate": g["date"],
                        "record": capture_record(g, rows, "hourly-refresh", sc), **ledger_sport(g)},
                       timeout=60)
            if not led.get("ok"):
                raise RuntimeError(f"ledger rejected: {led}")
            print(f"[lines] snapshot {tag}: {len(rows)} lines", flush=True)
            ok += 1
            kick = dt.datetime.fromisoformat(g["kickoff"].replace("Z", "+00:00")) if g.get("kickoff") else None
            if g["sport"] == "NBA" and kick is not None and now < kick <= now + NBA_LOCK_WINDOW:
                # NBA tracker projects every DK-priced player itself from this
                # capture (no page view needed); idempotent per game/version.
                try:
                    tr = post(args.base, "/api/prop-tracker",
                              {"action": "lock", "sport": "nba", "team": t1, "opponent": t2,
                               "eventDate": g["date"], "eventId": g.get("eventId")}, timeout=180)
                    made = sum(r.get("created", 0) for r in tr.get("results", []))
                    v3 = "; ".join(f"v3 {(r.get('v3') or {}).get('created', 0)} new"
                                   + (f" (skipped: {r['v3']['skipped']})" if (r.get("v3") or {}).get("skipped") else "")
                                   for r in tr.get("results", []) if r.get("v3"))
                    print(f"[tracker] nba lock {tag}: {made} new picks" + (f" [{v3}]" if v3 else ""), flush=True)
                except Exception as e:
                    print(f"[tracker] nba lock {tag} FAILED: {e}", flush=True)
                if kick <= now + NBA_LATE_WINDOW:
                    _late_lock(args.base, g, t1, t2, tag)
            if g["sport"] == "NFL":
                # Simulated tracker: lock picks from the stored pre-kickoff
                # snapshot + this banked capture (idempotent; never re-prices).
                try:
                    tr = post(args.base, "/api/prop-tracker",
                              {"action": "lock", "team": t1, "opponent": t2, "eventDate": g["date"],
                               "week": g.get("week"), "eventId": g.get("eventId")}, timeout=120)
                    made = sum(r.get("created", 0) for r in tr.get("results", []))
                    print(f"[tracker] lock {tag}: {made} new picks", flush=True)
                except Exception as e:
                    print(f"[tracker] lock {tag} FAILED: {e}", flush=True)
        except Exception as e:
            if not_posted(e):
                print(f"[lines] {tag}: not posted yet", flush=True)
                waiting += 1
                continue
            print(f"[lines] {tag} FAILED: {e}", flush=True)
            fail += 1

    for g in final_games:
        tag = f"{g['sport']} {g['away']}@{g['home']} {g['date']}"
        try:
            t1, t2 = ledger_pair(g)
            fin = post(args.base, "/api/prop-ledger",
                       {"action": "finalize", "team": t1, "opponent": t2,
                        "eventDate": g["date"], **ledger_sport(g)},
                       timeout=60)
            n = len((fin.get("finalLines") or {}).get("lines") or [])
            print(f"[lines] finalize {tag}: {n} closing lines", flush=True)
        except Exception as e:
            print(f"[lines] finalize {tag} FAILED: {e}", flush=True)
            fail += 1
        if g["sport"] == "NBA":
            try:
                t1, t2 = ledger_pair(g)
                tr = post(args.base, "/api/prop-tracker", {"action": "settle", "sport": "nba", "team": t1,
                          "opponent": t2, "eventDate": g["date"]}, timeout=180)
                ch = sum(r.get("changed", 0) for r in tr.get("results", []))
                print(f"[tracker] nba settle {tag}: {ch} picks updated", flush=True)
            except Exception as e:
                print(f"[tracker] nba settle {tag} FAILED: {e}", flush=True)
        if g["sport"] == "NFL":
            try:
                t1, t2 = ledger_pair(g)
                # Lock first (backfills any priced pre-kickoff record a missed
                # hour skipped), then settle; both are idempotent.
                post(args.base, "/api/prop-tracker", {"action": "lock", "team": t1, "opponent": t2,
                     "eventDate": g["date"], "week": g.get("week"), "eventId": g.get("eventId")}, timeout=120)
                tr = post(args.base, "/api/prop-tracker", {"action": "settle", "team": t1, "opponent": t2,
                          "eventDate": g["date"]}, timeout=120)
                ch = sum(r.get("changed", 0) for r in tr.get("results", []))
                print(f"[tracker] settle {tag}: {ch} picks updated", flush=True)
            except Exception as e:
                print(f"[tracker] settle {tag} FAILED: {e}", flush=True)

    # Postponed / canceled NFL games: settle with the game status (canceled =>
    # void; postponed => awaiting verification, never auto-voided).
    for g in voided:
        if g["sport"] not in ("NFL", "NBA"):
            continue  # no simulated tracker for NHL/MLB
        try:
            t1, t2 = ledger_pair(g)
            post(args.base, "/api/prop-tracker", {"action": "settle", "team": t1, "opponent": t2,
                 "sport": g["sport"].lower(),
                 "eventDate": g["date"], "gameStatus": g["status"]}, timeout=180)
            print(f"[tracker] {g['status']} {g['away']}@{g['home']} {g['date']}", flush=True)
        except Exception as e:
            print(f"[tracker] status settle FAILED: {e}", flush=True)

    # Once a day: drop ledger line snapshots nothing reads any more (settled
    # games > 3 days old keep only their closing + priced captures).
    # Off unless LEDGER_COMPACT=1: it has never completed a run, so the first one
    # deletes months of captures. Do that one by hand, after a backup.
    if now.hour == 9 and os.environ.get("LEDGER_COMPACT") == "1":
        import subprocess
        from pathlib import Path
        here = Path(__file__).resolve().parent
        try:
            r = subprocess.run([sys.executable, str(here / "prop-model-tracker.py"), "compact-ledger"],
                               capture_output=True, text=True, timeout=600, cwd=str(here))
            print(f"[ledger] compact: {r.stdout.strip()[-300:]}", flush=True)
        except Exception as e:
            print(f"[ledger] compact FAILED: {e}", flush=True)

    print(f"[lines] done: {ok} snapshotted, {waiting} not posted, {fail} failed", flush=True)
    return 0 if fail == 0 else 2


if __name__ == "__main__":
    sys.exit(main())
