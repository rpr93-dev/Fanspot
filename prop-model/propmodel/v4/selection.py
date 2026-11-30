"""V4 pick selection: probabilities at the posted line, expected value at the
ACTUAL DraftKings price, rule gates, confidence buckets and headline picks.

Separation of concerns (kept explicit in the output):

- ``p_model_*``   independent statistical probabilities from the V4
                  distribution (never sees the book line or price).
- ``p_market_*``  the book's no-vig probabilities (multiplicative de-vig of
                  the two American prices) — a benchmark, not an input.
- ``p_*``         the probabilities actually used to choose a side. Equal to
                  the model's unless ``market_blend_weight`` > 0, in which
                  case they are a market-informed blend (a separate,
                  configurable experiment).

Side choice maximizes expected value at the recorded price, not
``projection >= line``. A large raw edge (projection - line) is reported but
never ranks picks; ranking uses EV and the calibrated win probability, so a
volatile player with a big raw edge no longer outranks a stable one with a
smaller edge but a higher probability.

Mirrored in ``src/lib/propDist.ts`` (``selectPickV4``) for on-page display;
this module is authoritative for the tracker.
"""

from __future__ import annotations

from dataclasses import dataclass

from .calibration import Calibrator
from .config import V4Config
from .distributions import line_probabilities, mean_of, sd_of


def american_payout(odds: float | int | None) -> float | None:
    """Profit per 1 unit staked on a win at American odds (None if invalid)."""
    if odds is None:
        return None
    try:
        a = float(odds)
    except (TypeError, ValueError):
        return None
    if a >= 100:
        return a / 100.0
    if a <= -100:
        return 100.0 / abs(a)
    return None  # -99..+99 is not a valid American price


def implied_prob(odds) -> float | None:
    pay = american_payout(odds)
    return None if pay is None else 1.0 / (1.0 + pay)


def no_vig(over_odds, under_odds) -> tuple[float, float] | None:
    io, iu = implied_prob(over_odds), implied_prob(under_odds)
    if io is None or iu is None or io + iu <= 0:
        return None
    return io / (io + iu), iu / (io + iu)


def expected_value(p_win: float, p_push: float, odds) -> float | None:
    """EV per 1 unit: win pays the American payout, push returns the stake."""
    pay = american_payout(odds)
    if pay is None:
        return None
    p_lose = max(0.0, 1.0 - p_win - p_push)
    return p_win * pay - p_lose


@dataclass
class Pick:
    side: str
    line: float
    odds: float | None
    p_over: float
    p_under: float
    p_push: float
    p_model_over: float
    p_model_under: float
    p_market_over: float | None
    p_market_under: float | None
    ev_over: float | None
    ev_under: float | None
    ev: float | None
    p_win: float              # P(win | not push) for the chosen side, calibrated
    edge: float
    edge_z: float
    prob_edge: float | None   # p_side - p_market_side
    confidence: str
    reasons: list[str]
    playable: bool
    price_assumed: bool

    def to_dict(self) -> dict:
        r = lambda v, n=4: None if v is None else round(float(v), n)  # noqa: E731
        return {
            "side": self.side, "line": self.line, "odds": self.odds,
            "p_over": r(self.p_over), "p_under": r(self.p_under), "p_push": r(self.p_push),
            "p_model_over": r(self.p_model_over), "p_model_under": r(self.p_model_under),
            "p_market_over": r(self.p_market_over), "p_market_under": r(self.p_market_under),
            "ev_over": r(self.ev_over), "ev_under": r(self.ev_under), "ev": r(self.ev),
            "p_win": r(self.p_win), "edge": r(self.edge, 2), "edge_z": r(self.edge_z, 3),
            "prob_edge": r(self.prob_edge), "confidence": self.confidence,
            "reasons": list(self.reasons), "playable": self.playable,
            "price_assumed": self.price_assumed,
        }


ASSUMED_PRICE = -110


def select_pick(
    dist: dict,
    line: float,
    over_odds=None,
    under_odds=None,
    cfg: V4Config | None = None,
    row_flags: list[str] | None = None,
    market_stat_mismatch: bool = False,
    calibrator: Calibrator | None = None,
) -> Pick:
    cfg = cfg or V4Config()
    cal = calibrator or Calibrator.identity()
    probs = line_probabilities(dist, line)
    pm_over, pm_under, p_push = probs["over"], probs["under"], probs["push"]
    market = no_vig(over_odds, under_odds)
    p_over, p_under = pm_over, pm_under
    w = float(cfg.market_blend_weight or 0.0)
    if w > 0 and market is not None:
        live = 1.0 - p_push
        p_over = (1 - w) * pm_over + w * market[0] * live
        p_under = (1 - w) * pm_under + w * market[1] * live

    price_assumed = over_odds is None or under_odds is None
    o_odds = over_odds if over_odds is not None else ASSUMED_PRICE
    u_odds = under_odds if under_odds is not None else ASSUMED_PRICE
    ev_o = expected_value(p_over, p_push, o_odds)
    ev_u = expected_value(p_under, p_push, u_odds)
    if ev_o is None and ev_u is None:
        side = "over" if p_over >= p_under else "under"
    else:
        side = "over" if (ev_o if ev_o is not None else -9) >= (ev_u if ev_u is not None else -9) else "under"

    p_side = p_over if side == "over" else p_under
    p_other = p_under if side == "over" else p_over
    raw_win = p_side / (p_side + p_other) if (p_side + p_other) > 0 else 0.5
    p_win = cal.apply(raw_win)
    # Recompute EV of the chosen side on the calibrated probability.
    live = 1.0 - p_push
    side_odds = o_odds if side == "over" else u_odds
    ev = expected_value(p_win * live, p_push, side_odds)
    if side == "over":
        ev_o = ev
    else:
        ev_u = ev

    mu, sd = mean_of(dist), max(sd_of(dist), 1e-9)
    edge = mu - float(line)
    p_mkt_side = None if market is None else (market[0] if side == "over" else market[1])
    prob_edge = None if p_mkt_side is None else (p_win - p_mkt_side)

    reasons: list[str] = []
    recorded_side_odds = over_odds if side == "over" else under_odds
    if cfg.rule_on("missing_odds") and recorded_side_odds is None:
        reasons.append("missing_odds")
    for f in row_flags or []:
        if cfg.rule_on(f) and f not in reasons:
            reasons.append(f)
    if cfg.rule_on("market_stat_mismatch") and market_stat_mismatch:
        reasons.append("market_stat_mismatch")
    if cfg.rule_on("extreme_market_disagreement") and prob_edge is not None \
            and abs(prob_edge) > cfg.max_prob_edge:
        reasons.append("extreme_market_disagreement")
    if cfg.rule_on("below_ev_threshold") and (ev is None or ev < cfg.min_ev):
        reasons.append("below_ev_threshold")

    playable = not reasons
    if playable and p_win >= cfg.confidence_high:
        conf = "high"
    elif playable and p_win >= cfg.confidence_medium:
        conf = "medium"
    else:
        conf = "low"
    return Pick(
        side=side, line=float(line), odds=None if recorded_side_odds is None else float(recorded_side_odds),
        p_over=p_over, p_under=p_under, p_push=p_push,
        p_model_over=pm_over, p_model_under=pm_under,
        p_market_over=None if market is None else market[0],
        p_market_under=None if market is None else market[1],
        ev_over=ev_o, ev_under=ev_u, ev=ev, p_win=p_win,
        edge=edge, edge_z=edge / sd, prob_edge=prob_edge,
        confidence=conf, reasons=reasons, playable=playable, price_assumed=price_assumed,
    )


# Same-family stats are positively correlated within a team (a QB passing
# over and his receiver's receiving over win and lose together).
_FAMILY = {
    "passing_yards": "pass", "completions": "pass", "passing_attempts": "pass",
    "passing_tds": "pass", "receiving_yards": "pass", "receptions": "pass",
    "rushing_yards": "rush", "tds": "td", "interceptions": "int",
}


def select_headlines(candidates: list[dict], cfg: V4Config | None = None) -> list[str]:
    """Choose headline picks from playable candidates; may return none.

    ``candidates``: dicts with ``id, player, team, game, stat, side, ev, p_win,
    playable``. Ranked by EV (ties: p_win); at most one per player, at most
    ``headline_max_per_game`` per game, at most one per (team, stat family,
    side) to avoid stacking correlated outcomes, at most ``headline_max``.
    """
    cfg = cfg or V4Config()
    pool = [c for c in candidates
            if c.get("playable") and c.get("ev") is not None
            and c["ev"] >= cfg.headline_min_ev and c.get("p_win", 0) >= cfg.headline_min_prob]
    pool.sort(key=lambda c: (-c["ev"], -c.get("p_win", 0), str(c.get("id"))))
    chosen: list[str] = []
    players, per_game, fam = set(), {}, set()
    for c in pool:
        if len(chosen) >= cfg.headline_max:
            break
        pk = (c.get("game"), c.get("player"))
        fk = (c.get("game"), c.get("team"), _FAMILY.get(c.get("stat"), c.get("stat")), c.get("side"))
        if pk in players or fk in fam:
            continue
        if per_game.get(c.get("game"), 0) >= cfg.headline_max_per_game:
            continue
        chosen.append(c["id"])
        players.add(pk)
        fam.add(fk)
        per_game[c.get("game")] = per_game.get(c.get("game"), 0) + 1
    return chosen
