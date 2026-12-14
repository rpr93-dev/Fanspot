"""Point-in-time minutes features for the nba-v3 minutes model.

Everything here reads box scores dated strictly before the event date ``d``
(callers pass a frame already cut at the day before; the ``< d`` filter is a
second guard), plus optional pregame inputs supplied by the caller: teammates'
injury-report statuses and the game's spread. Nothing reads the box score of
the game being projected.

* :class:`PlayerLog` / :class:`TeamLog` index the frame once per context.
* :func:`player_minute_features` = recency summaries of one player's minutes.
* :func:`teammate_features` = minutes vacated by teammates ruled out today and
  minutes coming back from teammates who missed recent games through injury
  but are not ruled out today ("redistribution").
* :func:`predict_minutes` = the frozen linear minutes model (coefficients in
  :data:`V3_COEF`, fit by ``research/nba_minutes/fit.py``).
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
from typing import Callable, Optional

import numpy as np
import pandas as pd

# Probability a player does NOT play by pregame report status, rounded from
# the 2024-25 report rows joined to box scores (Out 0.99, Doubtful 0.91,
# Questionable 0.33, Probable 0.07 did not play; "Available" = cleared, 0).
# Unlisted = 0. Set before any 2025-26 scoring.
STATUS_OUT_PROB = {"Out": 1.0, "Doubtful": 0.9, "Questionable": 0.3, "Probable": 0.05, "Available": 0.0}


def status_weight(status: str | None, table: dict | None = None) -> float:
    return float((table or STATUS_OUT_PROB).get(str(status or ""), 0.0))


def _day(x) -> int:
    return int(pd.Timestamp(x).value // 86_400_000_000_000)


def _season_for(d: date) -> int:
    return d.year + 1 if d.month >= 8 else d.year


class PlayerLog:
    """pid -> per-listing arrays sorted by date (DNP listings included)."""

    def __init__(self, frame: pd.DataFrame):
        f = frame.sort_values(["game_date", "game_id"], kind="stable")
        mins = f["minutes"].fillna(0).to_numpy(dtype=float)
        dnp = f["dnp"].fillna(False).to_numpy(dtype=bool)
        played = (~dnp) & (mins > 0)
        reason = f["dnp_reason"].fillna("").astype(str).str.upper().to_numpy()
        coach = dnp & np.array(["COACH" in r for r in reason], dtype=bool)
        st = pd.to_numeric(f["season_type"], errors="coerce").fillna(2).to_numpy(dtype=int) if "season_type" in f else np.full(len(f), 2)
        cols = {
            "day": (f["game_date"].to_numpy(dtype="datetime64[D]").astype(np.int64)),
            "min": mins, "played": played, "dnp": dnp, "coach": coach,
            "starter": f["starter"].fillna(False).to_numpy(dtype=bool),
            "season": f["season"].to_numpy(dtype=int), "stype": st,
            "team": f["team"].astype(str).to_numpy(), "gid": f["game_id"].astype(str).to_numpy(),
        }
        from .model import _pos_group
        cols["pos"] = np.array([_pos_group(x) for x in f["position"].to_numpy()], dtype=object)
        self.idx: dict = {}
        pids = f["player_id"].astype(str).to_numpy()
        order = defaultdict(list)
        for i, p in enumerate(pids):
            order[p].append(i)
        for p, ii in order.items():
            ii = np.asarray(ii)
            self.idx[p] = {k: v[ii] for k, v in cols.items()}

    def before(self, pid: str, d) -> Optional[dict]:
        a = self.idx.get(str(pid))
        if a is None:
            return None
        k = int(np.searchsorted(a["day"], _day(d), side="left"))
        if k == 0:
            return None
        return {key: v[:k] for key, v in a.items()}

    def pos_before(self, pid: str, d) -> str:
        """Position group at the player's latest listing dated < d ('F' if none)."""
        a = self.idx.get(str(pid))
        if a is None:
            return "F"
        k = int(np.searchsorted(a["day"], _day(d), side="left"))
        return str(a["pos"][k - 1]) if k > 0 else "F"

    def latest_team(self, pid: str, d) -> Optional[str]:
        h = self.before(pid, d)
        return None if h is None else str(h["team"][-1])


class TeamLog:
    """team -> list of (day, game_id, {pid: (minutes, dnp, coach, starter)})."""

    def __init__(self, frame: pd.DataFrame):
        f = frame.sort_values(["game_date", "game_id"], kind="stable")
        self.games: dict = defaultdict(list)
        self.days: dict = {}
        for (gid, team), b in f.groupby(["game_id", "team"], sort=False):
            day = _day(b["game_date"].iloc[0])
            reason = b["dnp_reason"].fillna("").astype(str).str.upper()
            listing = {
                str(p): (float(m or 0.0), bool(dn), "COACH" in rs, bool(s))
                for p, m, dn, rs, s in zip(b["player_id"], b["minutes"].fillna(0), b["dnp"].fillna(False), reason, b["starter"].fillna(False))
            }
            self.games[str(team)].append((day, str(gid), listing))
        for t in self.games:
            self.games[t].sort(key=lambda x: (x[0], x[1]))
            self.days[t] = np.array([g[0] for g in self.games[t]], dtype=np.int64)

    def last_games(self, team: str, d, n: int) -> list:
        if team not in self.days:
            return []
        k = int(np.searchsorted(self.days[team], _day(d), side="left"))
        return self.games[team][max(0, k - n):k]

    def played_on(self, team: str, day) -> bool:
        if team not in self.days:
            return False
        dd = _day(day)
        k = int(np.searchsorted(self.days[team], dd, side="left"))
        return k < len(self.days[team]) and self.days[team][k] == dd

    def active_roster(self, team: str, d, plog: PlayerLog | None = None, n: int = 15) -> list[str]:
        """Players listed for ``team`` in its last ``n`` games whose latest listing is still with ``team``."""
        seen: list[str] = []
        for _, _, lst in self.last_games(team, d, n):
            for p in lst:
                if p not in seen:
                    seen.append(p)
        if plog is None:
            return seen
        return [p for p in seen if plog.latest_team(p, d) == team]


def _wmean(x: np.ndarray, w: np.ndarray) -> float:
    s = float(w.sum())
    return float((w * x).sum() / s) if s > 0 else float("nan")


def player_minute_features(plog: PlayerLog, pid: str, d, event_season: int | None = None) -> Optional[dict]:
    """Recency summaries of one player's minutes from listings dated < d."""
    h = plog.before(pid, d)
    if h is None:
        return None
    d = pd.Timestamp(d).date()
    es = event_season or _season_for(d)
    pl = h["played"]
    n_played = int(pl.sum())
    if n_played == 0:
        return {"n_played": 0}
    m = h["min"][pl][::-1]            # newest first
    season = h["season"][pl][::-1]
    stype = h["stype"][pl][::-1]
    starter = h["starter"][pl][::-1]
    days = h["day"][pl][::-1]
    # v2 base: half-life 3 over 15, prior seasons x0.6/season, playoffs x0.5
    g = slice(0, 15)
    w = 0.5 ** (np.arange(len(m[g])) / 3.0)
    w = w * (0.6 ** np.clip(es - season[g], 0, None)) * np.where(stype[g] == 3, 0.5, 1.0)
    cur = season == es
    mc = m[cur]
    out = {
        "n_played": n_played,
        "ew3": _wmean(m[g], w),
        "last1": float(m[0]),
        "mean3": float(m[:3].mean()), "mean5": float(m[:5].mean()), "mean10": float(m[:10].mean()),
        "n_season": int(cur.sum()),
        "season_avg": float(mc.mean()) if len(mc) else float("nan"),
        "prev_avg": float(m[season == es - 1].mean()) if (season == es - 1).any() else float("nan"),
        "starter_last": float(starter[0]),
        "starter_share5": float(starter[:5].mean()),
        "starter_share15": float(starter[:15].mean()),
        "sd10": float(m[:10].std()) if len(m) >= 3 else float("nan"),
    }
    # listings (incl. DNP), newest first
    lst_coach = h["coach"][::-1][:10]
    lst_dnp = h["dnp"][::-1][:10]
    out["dnp_cd10"] = float(lst_coach.mean()) if len(lst_coach) else 0.0
    out["dnp_other10"] = float((lst_dnp & ~lst_coach).mean()) if len(lst_dnp) else 0.0
    out["days_since"] = int(_day(d) - int(days[0]))
    out["same_season_last"] = bool(season[0] == es)
    # games back from an absence: listings since the last >= 8-day gap between played games
    back = 0
    for i in range(min(len(days) - 1, 5)):
        if days[i] - days[i + 1] >= 8:
            back = i + 1
            break
    out["games_back"] = back if back else (0 if out["days_since"] < 8 else -1)  # -1 = first game back
    return out


def teammate_features(plog: PlayerLog, tlog: TeamLog, team: str, pid: str, pos: str, d,
                      roster: Optional[list[str]], out_prob: Callable[[str], float], n: int = 10,
                      pos_of: Optional[Callable[[str], str]] = None) -> dict:
    """Minutes vacated / returning around ``pid`` for the game on ``d``.

    For each teammate j still on the team: f_j = share of the team's last ``n``
    games j played, inj_j = share he sat with a non-coach DNP, m_j = his mean
    minutes over his last 5 played games. ``o_j = out_prob(j)``.
    vacated = sum o_j * f_j * m_j  (minutes that were in the recent sample but
    will not be tonight); returning = sum (1 - o_j) * inj_j * m_j.
    """
    games = tlog.last_games(team, d, n)
    ng = max(len(games), 1)
    roster = roster if roster is not None else tlog.active_roster(team, d, plog)
    res = {"vac": 0.0, "vac_same": 0.0, "vac_start": 0.0, "ret": 0.0, "ret_same": 0.0, "n_out_rot": 0.0,
           "team_recent_min": 0.0}
    for j in roster:
        if j == str(pid):
            continue
        played = sum(1 for _, _, lst in games if j in lst and lst[j][0] > 0 and not lst[j][1])
        inj = sum(1 for _, _, lst in games if j in lst and lst[j][1] and not lst[j][2])
        starts = sum(1 for _, _, lst in games if j in lst and lst[j][3])
        h = plog.before(j, d)
        if h is None or not h["played"].any():
            continue
        mj = float(h["min"][h["played"]][-5:].mean())
        f = played / ng
        o = float(out_prob(j))
        same = (pos_of(j) if pos_of else plog.pos_before(j, d)) == pos
        v = o * f * mj
        r = (1.0 - o) * (inj / ng) * mj
        res["vac"] += v
        res["ret"] += r
        res["team_recent_min"] += f * mj
        if same:
            res["vac_same"] += v
            res["ret_same"] += r
        if starts / ng >= 0.5:
            res["vac_start"] += v
        if mj >= 15:
            res["n_out_rot"] += o * f
    return res


# ── design + frozen model ───────────────────────────────────────────────────

STATUS_LEVELS = ("Questionable", "Probable", "Available", "Doubtful")
# Without a report the teammate terms take their 2024-26 training means
# (played rows with a report), i.e. "a typical night", not "nobody is out".
NO_REPORT_FILL = {"vac": 27.79, "ret": 5.8, "vac_same": 10.4, "ret_same": 2.05, "vac_start": 15.89}


def _f(x, default=0.0) -> float:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return default
    return default if v != v else v  # NaN -> default


def minutes_design(f: dict) -> dict:
    """All candidate regressors from one feature dict (player + schedule +
    report teammate features; missing pieces become 0 with an indicator)."""
    ew3 = _f(f.get("ew3"))
    season_avg = _f(f.get("season_avg"), ew3)
    prev_avg = _f(f.get("prev_avg"), season_avg)
    s5 = _f(f.get("starter_share5"))
    scale = ew3 / 36.0
    spread = f.get("spread")
    has_spread = spread is not None and _f(spread, -1.0) >= 0
    sp = _f(spread) if has_spread else 0.0
    big = max(0.0, sp - 7.5)
    has_rep = bool(f.get("has_report"))
    nr = NO_REPORT_FILL
    vac, ret = (_f(f.get("vac")), _f(f.get("ret"))) if has_rep else (nr["vac"], nr["ret"])
    vac_same, ret_same = (_f(f.get("vac_same")), _f(f.get("ret_same"))) if has_rep else (nr["vac_same"], nr["ret_same"])
    vac_start = _f(f.get("vac_start")) if has_rep else nr["vac_start"]
    own = str(f.get("own_status") or "") if has_rep else ""
    gb = int(_f(f.get("games_back")))
    x = {
        # recency
        "ew3": ew3, "last1": _f(f.get("last1"), ew3), "mean3": _f(f.get("mean3"), ew3),
        "mean5": _f(f.get("mean5"), ew3), "mean10": _f(f.get("mean10"), ew3),
        "season_avg": season_avg, "prev_avg": prev_avg,
        "early_season": float(_f(f.get("n_season")) < 5),
        "starter_last": _f(f.get("starter_last")), "starter_share5": s5,
        "dnp_cd10": _f(f.get("dnp_cd10")), "dnp_other10": _f(f.get("dnp_other10")),
        "first_back": float(gb == -1), "back_1_3": float(1 <= gb <= 3),
        "sd10": _f(f.get("sd10")),
        # schedule / game script
        "team_b2b": float(bool(f.get("team_b2b"))), "opp_b2b": float(bool(f.get("opp_b2b"))),
        "b2b_x_scale": float(bool(f.get("team_b2b"))) * scale,
        "big_spread_x_scale": big * scale, "big_spread": big, "no_spread": float(not has_spread),
        # teammate redistribution (pregame report)
        "no_report": float(not has_rep),
        "vac": vac, "ret": ret, "vac_x_scale": vac * scale, "ret_x_scale": ret * scale,
        "vac_start_x_bench": vac_start * (1.0 - s5),
        "vac_same": vac_same, "ret_same": ret_same, "vac_same_x_scale": vac_same * scale,
        # own status
        **{f"own_{s.lower()}": float(own == s) for s in STATUS_LEVELS},
    }
    return x


# Frozen nba-v3 minutes model = variant "M7_all" (OLS + tiny ridge, intercept
# "const"), fit by ``research/nba_minutes/fit.py --freeze M7_all`` on every
# played regular-season row of 2024-25 and 2025-26 (selection used 2025-26
# only; docs/nba/MINUTES.md). Do not refit on 2026-27 games: that season is
# the one-time confirmation. ``no_report`` is omitted (all training rows had a
# report, so its coefficient is 0; the no-report path uses NO_REPORT_FILL).
V3_COEF: dict = {
    "const": -0.824038,
    "ew3": 0.917371,
    "last1": 0.064538,
    "mean3": 0.017388,
    "mean5": -0.073004,
    "mean10": -0.153151,
    "season_avg": 0.150681,
    "prev_avg": 0.034457,
    "early_season": -0.577726,
    "starter_last": 1.320823,
    "starter_share5": 0.433023,
    "dnp_cd10": -2.879007,
    "dnp_other10": -0.983115,
    "first_back": -1.765356,
    "back_1_3": -0.30554,
    "team_b2b": 0.862695,
    "opp_b2b": -0.06335,
    "b2b_x_scale": -1.093169,
    "big_spread": 0.149521,
    "big_spread_x_scale": -0.328724,
    "no_spread": 0.183809,
    "vac": 0.091149,
    "ret": -0.013129,
    "vac_x_scale": -0.0922,
    "ret_x_scale": 0.007223,
    "vac_start_x_bench": 0.036064,
    "vac_same": 0.064747,
    "ret_same": -0.031262,
    "vac_same_x_scale": -0.050237,
    "own_questionable": -0.845178,
    "own_probable": -0.497566,
    "own_available": -0.546095,
    "own_doubtful": -3.597352,
}


def predict_minutes(f: dict, coef: dict | None = None, lo: float = 0.5, hi: float = 44.0) -> float:
    coef = coef if coef is not None else V3_COEF
    x = minutes_design(f)
    m = float(coef.get("const", 0.0)) + sum(float(c) * x[k] for k, c in coef.items() if k != "const")
    return float(min(hi, max(lo, m)))
