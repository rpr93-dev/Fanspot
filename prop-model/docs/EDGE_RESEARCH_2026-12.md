# Prop edge research, December 2026

What was measured on the live simulated trackers, what failed, and the three
hypotheses now being forward-tested as shadow lines. Nothing here is a proven
edge. Everything is simulation; no bets are placed.

## Data

Pulled 2026-12-14 from the production tracker and ledger:

| | rows | decisive (non-push) |
|---|---|---|
| NFL (V6 rows at locked DK prices) | 2,555 | 2,390 |
| NBA (v1 and v2 at identical prices) | 9,526 | 8,842 |
| DK line captures | 347,651 | |

## Where the models stand

- **The models add almost nothing to the DraftKings price.** Regressing the
  result on the de-vigged price and the model probability gives the model a
  weight of about 0.04–0.08 (NFL V6) and about 0 (NBA), against roughly 1 for
  the price. NBA assists is the exception (0.3–0.6).
- **The vig is the hurdle.** Overround is 5.8 % (NFL) and 6.6 % (NBA).
- **NFL has a small under bias.** Unders won 53.0 % against 50.5 % priced.
  Betting every under returns −0.6 %; V7 returns +0.4 to +0.6 %, i.e. V7 is an
  under-lean and not distinguishable from the baseline.
- **NBA has no such bias.** Every version and slice sits at −4 to −7 %.
- **NBA's gap is minutes.** Given the minutes actually played, the model beats
  the market (log loss 0.642 vs 0.687). Its pregame minutes forecast is what
  loses.

## What failed

Overs on `role_uncertain` players (five players drove it), line movement /
steam / time-of-capture, NBA blowout unders, plus-money bias, the NFL line-jump
rule transplanted to the NBA, and 25 NBA rules across about 140 slices.

Outside sources agree: there is no documented winning strategy that uses one
book's prices plus public box-score models. The credible approaches are
comparing prices across several books and exchanges, and reacting to news
faster than the book.

## Shadow lines (hypotheses under forward test)

Each rule is frozen in code. Picks from games inside the window the rule was
found on are stamped `integrity = in_sample_discovery` and excluded from
verified totals, the same way V7's calibration window is.

| tracker version | rule | found on | bar to believe it |
|---|---|---|---|
| NFL `jump` | Under when the DK line is ≥ 1.25 × the player's previous closing line for that stat. Receiving yards, rushing yards, receptions; one bet per player-game in that priority. | 192 player-games, 61.6 % wins, +13.3 % ROI, 95 % CI [+1, +26] | about 430 out-of-sample bets with the CI still above 0 |
| NBA `nba-ast` | Assists only. `p = sigmoid(0.097 + 0.299·logit(p_v1) + 0.974·logit(p_market))`; bet the higher-EV side at EV ≥ 4 %. | in-sample fit on the assists rows | positive ROI with CI above 0 on games after 2026-12-14 |
| NBA `nba-starter` | Over on points / threes for a player in tonight's confirmed starting five whom nba-v2 still treats as a bench player, priced from a capture taken after lineups post. | diagnostic only (points +12.6 %, threes +21.8 %) using closing lines, which the tracker did not have at lock time | any positive result at prices actually captured after lineups |

Code: `propmodel/tracker.py` (`JUMP_*`, `prev_line_index`, `_jump_pick`),
`propmodel/nba/tracker_nba.py` (`select_assists`, `lock_late`,
`fetch_confirmed_starters`).

### The late NBA capture

`nba-starter` needs a price from after lineups are public, about 30 minutes
before tip. `line_refresh.py` runs the late lock for any NBA game inside 55
minutes of tip, and `line_refresh.py --late-only` (wrapper `late-capture.sh`)
does only that, for a `*/10` cron. The lock is a no-op unless ESPN's event
summary flags five starters for each team and a DK capture no older than 20
minutes exists. Whether ESPN publishes starters that early is unverified (the
summary was empty 3.7 hours before tip); if it never does, this line stays
empty and a different lineup source is needed.

## V6: teammate-out fix

`target_share_vacated_adj` was meant to raise a player's target share when a
teammate is ruled out. It summed the share of Out players over the rows of the
game itself, but a player who is out has no row, so the feature differed from
plain target share in 0.01 % of rows. V6 under-projected by about 0.36 SD when
a same-position teammate ahead on the depth chart was out.

The fix (`V6Config.vacated_source = "injury_report"`, `features._vacated`) takes
the Out/Doubtful list from the injury report and each absent player's share
from his last game played (at most four team games missed, decayed 0.85 per
game). It now fires in 33 % of rows instead of 0.01 %.

**It is built and tested but not switched on.** Retrained old vs fixed on the
validation seasons (train 2016–21, conformal 2022, score 2023–24, identical
rows, paired game-clustered 95 % CIs; `eval_out/research/vacfix/compare.py`):

| stat | MAE old → fixed | ΔMAE [CI] | bias on affected rows, old → fixed |
|---|---|---|---|
| receiving yards | 23.806 → 23.775 | −0.031 [−0.060, −0.001] | +1.02 → +0.05 |
| receptions | 1.702 → 1.699 | −0.003 [−0.005, −0.001] | +0.07 → −0.01 |
| targets | 2.188 → 2.182 | −0.006 [−0.010, −0.001] | +0.07 → −0.08 |
| rushing yards | 26.225 → 26.117 | −0.108 [−0.238, +0.022] | +4.85 → +4.26 |
| carries | 4.318 → 4.319 | +0.001 [−0.006, +0.008] | +0.62 → +0.49 |
| passing yards | 63.518 → 63.520 | +0.002 [−0.006, +0.010] | n/a (30 rows) |
| passing attempts | 7.472 → 7.513 | +0.041 [+0.009, +0.071] | n/a (30 rows) |

The fix does what it was meant to (the under-projection on affected receiving
rows disappears) but moves accuracy by about 0.1 %, and MAE on the affected
rows themselves does not improve. That is far too small to change a betting
result, so re-freezing seven production models and splitting the tracker's V6
and V7 records across two different models is not justified. Turn it on at the
next planned refit: set the default, run `train_v6.py validate` then `freeze`.
The rushing bias (+4 yards when a teammate is out) is mostly untouched because
this feature measures targets; a carry-share counterpart is the open item.

Update (2026-12-14): the carry-share counterpart is built
(`V6Config.carry_vacated_source = "injury_report"`), together with opt-in FTN,
weather and closing-line blocks. Measured in `docs/v6/FEATURES_2026-12.md`:
when an RB-sized carry share is vacated, the default under-projects rushing
by about 18 yards, and the carry fix halves that.

## Not done

Multi-book price comparison (needs The Odds API, about $30/month live and about
$59 for a historical backtest) and a better NBA minutes forecast are the two
directions with a real chance of beating the vig.
