# NBA pregame minutes forecast: nba-v3 (research, 2026-12-14)

**Question.** Given the minutes a player actually plays, the NBA model beats the
DraftKings price (log loss 0.642 vs 0.687, `EDGE_RESEARCH_2026-12.md`). Can a
better *pregame* minutes forecast close that gap?

**Short answer.** The pregame injury report lets the model redistribute the minutes of teammates ruled out, cutting minutes MAE by 0.24 min out of sample and improving log loss on every stat, but at DK closing lines it is still worse than the price and shows no measurable ROI gain. Recommendation: shadow-track only. Everything here is
simulation; no bets are placed.

## What was built (opt-in; v1/v2 untouched)

| piece | file |
|---|---|
| official NBA injury report: fetch, cache, parse, pick the pregame snapshot | `propmodel/nba/injury_report.py` |
| point-in-time minutes features + frozen linear minutes model | `propmodel/nba/minutes.py` (`V3_COEF`) |
| `nba-v3` = nba-v2 with the v3 minutes model (`NBAWeights.minutes_model="v3"`) | `propmodel/nba/model.py` (`NBA_V3_WEIGHTS`, `project_nba(..., availability=)`) |
| research harness (fetch, dataset, fit, stat eval, confirmation, DK test) | `research/nba_minutes/*.py` |
| tests (v1/v2 byte-identity vs main @ 181c278, features, parser, slot rule) | `tests/test_nba_minutes_v3.py`, `tests/nba_golden_cases.py`, `tests/fixtures/nba_v1_v2_golden.json` |

`nba-v3` is **not** the default (`NBA_MODEL_VERSION` is still `nba-v2`); since
the shadow wiring below the tracker locks it next to v1/v2. The CLI accepts `--nba-model-version nba-v3`, but the CLI
has no report input, so it runs the no-report fallback (teammate terms at their
training means), which is not what was validated.

v1/v2 identity is proven two ways: a golden fixture of 1,152 synthetic
projections (every `FullProjection` field, floats by `repr`) generated from the
pre-change engine, and a one-off check on real box scores (5,680 v1/v2
projections on 3 dates, 0 differences).

## Leakage handling

- **No box score of the predicted game is read.** Features come from games
  dated strictly before the event date (`PlayerLog.before`, `TeamLog.last_games`
  use `< d`; the production context is also cut at d − 1). A test mutates the
  event day's box score and checks the features do not move. Teammate positions
  are the latest listing *before* d (an early version used the whole-frame
  latest label; caught by a research-vs-production equality check and fixed).
- **Pregame availability = the official NBA injury report**, fetched from
  `ak-static.cms.nba.com/referee/injury/Injury-Report_<date>_<slot>.pdf`
  (15-minute slots from 2025-26, hourly before), cached on disk (misses too),
  ≤ 2.5 requests/s, plain User-Agent. For a game tipping at T the report used is
  the latest one whose **printed** time is ≤ T − 75 min (one hour plus a
  15-minute publication allowance). Hourly-era files print a later time than
  their name (`_06PM.pdf` says 6:30 or 6:45 PM), so the printed time, not the
  file name, is checked. Used reports were 75–150 min before tip (median 90).
- **Spread** = ESPN's closing line stored with the event (pickcenter). It is
  known at tip, which is when the DK closing prices are also taken. 2024-25
  events carry no line, so spread terms are learned from 2025-26 rows only.
- **Status → probability of not playing** (Out 1.0, Doubtful 0.9,
  Questionable 0.3, Probable 0.05) was set from 2024-25 report rows only.
- **Oracle** rows (teammate absences from the game's own box score) are
  reported only as a labelled upper bound.

Parse verification: 3,013 of 3,020 games (2024-25 to 2026-12-13) have a
pregame report (the 7 without are All-Star weekend). On 40 random PDFs the
parsed record count equals the count of "Name, First … Status" lines in the raw
text, with no record missing its team. Of 23,959 "Out" rows, 15 (0.06 %)
played (G-League recalls). Two games were compared by hand against the box
score (`Out`/`Questionable` players vs DNP list) and matched. Names are matched
to ESPN ids by exact normalized name within the listed team; the 1,201
unmatched rows are players with no box-score listing for that team (two-ways
who never appeared, long-term injured after a trade) and therefore carry no
recent minutes to redistribute anyway.

## Protocol (fixed before scoring)

- **Target:** minutes of players who played. DraftKings voids a player who does
  not play, and the tracker settles DNPs as void, so minutes *given* the player
  plays is what a prop price depends on.
- **Tuning season 2025-26.** Coefficients fit on 2024-25 (all dates) + 2025-26
  before 2026-01-15; variants scored on 2025-26 regular-season dates from
  2026-01-15 on (13,295 played rows, 81 dates). Every variant on identical rows.
  Date-clustered bootstrap 95 % CIs (1,000 draws).
- **Pick on 2025-26 only, freeze, commit** (commit `4c3459f`: `V3_COEF` refit
  on all 2024-25 + 2025-26 played rows), **then** run 2026-27 once: minutes,
  `eval_nba.py`-style stat metrics, and the DK close test. Nothing was changed
  after the confirmation run.

## Variants tried (all of them, 2025-26 scoring window)

Minutes: mean actual 22.5, SD 10.0. "vs v2" = MAE(variant) − MAE(nba-v2) [95 % CI].
"vac≥10" = rows where the report rules out ≥ 10 recent teammate minutes
(9,737 of 13,295 rows: most nights someone is out).

| # | variant | what it adds | MAE | RMSE | bias | vs v2 | MAE vac≥10 |
|---|---|---|---|---|---|---|---|
| M0 | nba-v2 (current) | EW mean hl 3 × role × DNP-CD trim × b2b | 5.062 | 6.74 | −0.84 | — | 5.32 |
| M0′ | nba-v1 | hl 5 | 5.121 | 6.81 | −0.85 | +0.060 [+0.042, +0.077] | 5.39 |
| M1 | two-stage: v2 with the DNP-CD trim undone (= minutes \| plays) | idea 1 | 5.004 | 6.58 | −0.36 | −0.058 [−0.090, −0.028] | 5.20 |
| M2 | recency regression | last-1/3/5/10, EW hl 3, season and prior-season mean, starter last/share-5, DNP-CD and injury-DNP rates, first game back / games 1–3 back (idea 3) | 4.963 | 6.43 | +0.02 | −0.099 [−0.166, −0.037] | 5.11 |
| M3 | M2 + schedule/script | team/opponent back-to-back (× minutes scale), spread beyond 7.5 (× minutes scale) (idea 4) | 4.947 | 6.41 | −0.20 | −0.115 [−0.177, −0.056] | 5.11 |
| M4 | M2 + teammate redistribution | minutes ruled out tonight by the pregame report (`vac`), minutes returning from injury (`ret`), × minutes scale, vacated starter minutes × bench (idea 2) | 4.688 | 6.03 | +0.17 | −0.373 [−0.508, −0.268] | 4.86 |
| M5 | M4 + position similarity | same-position vacated/returning minutes | 4.675 | 6.02 | +0.18 | −0.387 [−0.523, −0.279] | 4.84 |
| M6 | M2 + own report status | Questionable/Probable/Doubtful/Available dummies | 4.960 | 6.43 | +0.02 | −0.101 [−0.169, −0.041] | 5.11 |
| **M7** | **all of the above (linear) = nba-v3** | M3 + M5 + M6 | **4.664** | **6.00** | −0.09 | **−0.398 [−0.534, −0.289]** | **4.84** |
| M8 | LightGBM on the M7 columns (one untuned config) | | 4.608 | 5.95 | +0.00 | −0.453 [−0.608, −0.337] | 4.77 |
| — | ORACLE: M7 with teammate absences read from the game's own box score (**leaky, not achievable**) | | 4.635 | 5.96 | −0.04 | −0.427 [−0.569, −0.314] | 4.80 |

Two baselines (v1, v2), eight candidate variants (M1–M8) and the oracle, all reported. Reading:

- **Teammate redistribution from the pregame report is the lever** (−0.27 min on
  top of recency). It recovers ~93 % of the oracle's gain over v2
  (0.398 of 0.427), because the report already lists almost everyone who sits.
- Recency re-weighting, two-stage (undoing the DNP trim), spread/back-to-back and
  own status each give ~0.05–0.10 min; position similarity adds ~0.01
  (consistent with "Who Fills the Gap?" reporting a marginal role-similarity gain;
  our holdout MAE is 4.66 vs their ~7.2, on a different population).
- **M8 (gradient boosting) beat M7 by 0.056 min.** M7 was chosen anyway: it
  is 33 frozen numbers in code with no model artifact, and 0.06 min is ~1 % of
  the minutes error. That is a judgment call, not a measured stat-level result.
- P(plays) (stage 1 of the two-stage idea) on all 16,149 listed rows: log loss
  0.357 (logistic on DNP rates + report status) vs 0.378 (last-10 play rate).
  It does not enter nba-v3: DK voids non-players, so it cannot change a settled
  bet's expected value; it is only useful for display.

## Stat-level metrics, 2025-26 (eval_nba.py rows, 30 dates 2026-01-16 … 2026-04-08)

`eval_nba.run_multi` on identical rows (4,610 per stat), coefficients from the
training window only. Δ = variant − nba-v2 with a date-clustered 95 % CI.

| stat | v2 MAE | M7 MAE | ΔMAE [CI] | v2 NLL | M7 NLL | ΔNLL [CI] | cov80 v2 → M7 |
|---|---|---|---|---|---|---|---|
| points | 4.561 | 4.530 | −0.032 [−0.064, −0.002] | 3.0618 | 3.0371 | −0.025 [−0.035, −0.015] | 0.801 → 0.818 |
| rebounds | 1.879 | 1.851 | −0.028 [−0.041, −0.015] | 2.1733 | 2.1431 | −0.030 [−0.039, −0.021] | 0.870 → 0.888 |
| assists | 1.351 | 1.342 | −0.009 [−0.019, +0.001] | 1.7896 | 1.7662 | −0.023 [−0.033, −0.015] | 0.902 → 0.913 |
| threes | 0.888 | 0.889 | +0.001 [−0.003, +0.005] | 1.3213 | 1.3095 | −0.012 [−0.019, −0.006] | 0.927 → 0.936 |

M4 (redistribution without schedule/own status) is within 0.002 of M7 on
every stat. M2 (recency only) improves NLL but *worsens* MAE (points +0.046):
removing v2's under-projection bias raises the mean, which costs MAE on
right-skewed counts. The redistribution terms are what move MAE.

## One-time confirmation, 2026-27 (frozen `V3_COEF`, run once after commit `4c3459f`)

Minutes, played rows, 27 dates 2026-11-15 … 2026-12-13 (first 25 season dates
skipped, as in `eval_nba.py`), 3,879 rows, every game with a pregame report:

| | MAE | RMSE | bias |
|---|---|---|---|
| nba-v1 | 4.589 | 6.01 | −0.57 |
| nba-v2 | 4.543 | 5.96 | −0.55 |
| **nba-v3** | **4.300** | **5.55** | −0.14 |

v3 − v2 MAE = **−0.244 min [−0.335, −0.171]** (date-clustered). On rows with ≥ 10
teammate minutes ruled out (2,584): 4.784 → 4.461. The gain is smaller than in
tuning (−0.40) but clearly non-zero.

Stat level (`eval_nba.run_multi`, same 27 dates, 3,879 rows per stat):

| stat | v2 MAE | v3 MAE | ΔMAE [CI] | v2 NLL | v3 NLL | ΔNLL [CI] | cov80 v2 → v3 |
|---|---|---|---|---|---|---|---|
| points | 4.522 | 4.485 | −0.037 [−0.056, −0.016] | 3.0169 | 2.9996 | −0.017 [−0.023, −0.011] | 0.815 → 0.815 |
| rebounds | 1.836 | 1.818 | −0.018 [−0.033, −0.003] | 2.1572 | 2.1386 | −0.019 [−0.028, −0.010] | 0.874 → 0.886 |
| assists | 1.321 | 1.316 | −0.005 [−0.012, +0.003] | 1.7461 | 1.7374 | −0.009 [−0.013, −0.004] | 0.911 → 0.921 |
| threes | 0.899 | 0.898 | −0.000 [−0.005, +0.005] | 1.3121 | 1.3048 | −0.007 [−0.011, −0.002] | 0.932 → 0.938 |

Same pattern as tuning: NLL better on all four stats, MAE better on points and
rebounds, flat on assists and threes. The 80 % intervals were already too wide
(V2.md) and stay too wide.

## Market test at DraftKings closing lines (2026-27, run once)

Rows: every settled player/stat with a DK close in `tracker.picks_clv`
(`model_version='nba-v1'`, one row per priced player/stat; read-only export),
pushes at integer lines dropped: **9,335 rows, 207 games, 2026-11-10 … 2026-12-13**,
identical for both versions. v2 is projected exactly as the tracker does (no
lines); v3 additionally gets the pregame report (printed ≤ tip − 75 min) and
the ESPN spread. P(over) is the model NB probability at the close line
(conditional on no push); the market is the power-de-vigged close. 95 % CIs
are game-clustered bootstraps (2,000 draws).

| | log loss | − market [CI] | bets (nba-v2 rule) | ROI at close [CI] |
|---|---|---|---|---|
| DK close (de-vigged) | **0.6855** | — | — | — |
| nba-v2 | 0.6982 | +0.0127 [+0.0082, +0.0175] | 2,512 | −2.6 % [−6.9, +1.9] |
| nba-v3 | 0.6929 | +0.0075 [+0.0038, +0.0112] | 2,148 | −2.2 % [−6.6, +2.0] |
| **v3 − v2** | **−0.0053 [−0.0075, −0.0030]** | | | **+0.4 pp [−2.8, +3.5]** |

By stat (log loss; market / v2 / v3): points 0.693 / 0.715 / 0.708,
rebounds 0.685 / 0.693 / 0.687, assists 0.681 / 0.689 / 0.686,
threes 0.681 / 0.693 / 0.689.

Post-hoc diagnostic (not pre-registered, not used for any choice): a logistic
stack of the outcome on [logit p_market, logit p_model] gives the model a weight
of 0.08 [−0.05, 0.25] for v2 and 0.19 [0.05, 0.35] for v3 (game-clustered, 300
draws). Both models lean under (mean P(over) 0.47 vs a realised over rate 0.49
and a de-vigged 0.49).

## What was measured vs inferred

Measured:
- v3 minutes beat v2 by 0.40 min MAE in tuning and 0.24 min [0.17, 0.34] on the
  untouched 2026-27 sample, almost all from pregame-report teammate
  redistribution.
- v3 stat log loss beats v2 on every stat in both seasons (CIs exclude 0).
- At DK closing lines v3 is closer to the market than v2 (−0.0053 log loss,
  CI excludes 0) but **still worse than the de-vigged close** (+0.0075, CI
  excludes 0).
- The ROI difference under the nba-v2 selection rule is +0.4 pp with a CI of
  [−2.8, +3.5]: **no measurable betting improvement**, and both versions are
  negative.

Inferred / not tested:
- The DK test is conservative for the model: the close is set at tip, after the
  report v3 used (75–150 min before tip) and after lineup news. The tracker locks
  1–3 h before tip at the then-current price, where the information gap is
  smaller; that was not measured here.
- The DK result is one ~5-week window; the tuning/confirmation gains are on
  minutes and box-score likelihood, which are not the same as beating a price.
- "Given actual minutes the model beats the market" (0.642 vs 0.687) does not
  carry over: v3 closes only ~40 % of v2's gap to the close in log loss.

## Recommendation

**Do not make nba-v3 the default. Ship it only as a shadow tracker version**
(`nba-v3`, locked next to v1/v2 at identical prices), because it is a strictly
better forecaster (minutes and stat log loss, confirmed out of sample) but has
not shown a betting edge. Before it can run in the tracker:

1. Lock-time injury report: `tracker_nba.lock_game` must pass
   `availability=` from the latest report printed before the lock time (use
   `injury_report.ReportCache.report_for_tip` with `lead = tip − lock time`) and
   the game's spread as `lines=`. Without them v3 runs its no-report fallback,
   which was not validated.
2. `pdfplumber` in the production venv (optional import; only `injury_report.parse_pdf`
   needs it), and a disk cache for report PDFs outside `cache/*.pkl`.
3. Promotion bar (fixed now): out-of-sample games only, ≥ 2,000 v3 bets, v3 ROI
   above v2 on the same games with a game-clustered 95 % CI excluding 0, and
   v3 log loss at the close no worse than the market's.

### Shadow run (wired 2026-12-14, `research/nba-minutes`)

`tracker_nba._lock_v3` locks `nba-v3` for every resolved, DK-priced
player/stat at the same capture and price as nba-v2, with the nba-v2 selection
rule (`POLICIES["nba-v3"] = POLICIES["nba-v2"]`) and the same compact record.
It runs after the v1/v2/ast loop, so those records and the store order are
byte-identical to main (`tests/test_nba_tracker_v3.py` against a golden made
by main @ 181c278's tracker on a fixture ledger; also checked on a copy of the
production store, see below).

- **Inputs at lock time** (`propmodel/nba/v3_inputs.py`): the latest report on
  nba.com's list page for the game's ET date whose *printed* time is ≤ the lock
  time (PDF cached in `cache/nba/injury_pdf/`; if the list page fails, the last
  hour of 15-min slots is probed and misses that recent are not cached), and
  ESPN's summary `pickcenter[0]` spread/total/favorite, refused unless the event
  is still `pre`. Requests per lock: list page, ≤ 3 PDFs (normally 1, cached),
  one ESPN scoreboard (skipped when `--event-id` is given), one summary.
- **No silent fallback.** Missing report, game absent from the report, missing
  line, a non-`pre` event, missing `pdfplumber`, or any exception -> v3 skipped
  for that game with a reason in the lock summary (`v3.skipped`:
  `injury_report_unavailable`, `game_not_in_report`, `spread_unavailable`,
  `spread_not_pregame`, `v3_error:<type>`); v1/v2 lock as before. A later hourly
  lock retries; picks it creates carry their own capture/prediction time
  (`oa`/`pa`), like any pick first priced by a later lock.
- **Live only.** Backfill skips v3 (`live_only`): the ESPN line stored with past
  events is the close (after the pre-tip price), and replaying old reports
  would mix regimes. So every v3 pick is a live, out-of-sample lock and is
  `integrity=verified`; nothing before the deploy exists to exclude.
- The tracker locks 1–3 h before tip, so the report used is usually earlier
  than the validated 75–150 min window (less information, not leakage).
- Late lock (`nba-v3-late`, re-run with the freshest report inside an hour of
  tip) is **not** built; it is the natural next step (see below).

Promotion bar (unchanged, fixed before any tracked game): out-of-sample games
only, ≥ 2,000 v3 bets, v3 ROI above v2 on the same games with a game-clustered
95 % CI excluding 0, and v3 log loss at the close no worse than the market's.
Until then v3 stays a shadow line (never the default, never the board pick).

Dry run 2026-12-14 (copy of the production ledger + NBA store, HOU @ NYK,
tip 01:30 UTC, lock 22:45 UTC): report `Injury-Report_2026-12-14_05_30PM.pdf`
printed 5:30 PM ET ≤ lock 5:45 PM ET (8 HOU/NYK rows, 6 matched, 2 unmatched
two-way players), ESPN line HOU −3.5 / 213.5 (`pre`); 48 v3 picks (15
playable vs 22 for v2) at v2's capture; the 107 v1/v2/ast picks and every other
game identical to main's code on the same copies.

Next lever if this is pursued: the remaining gap to the close is consistent with
late information (game-time decisions, confirmed starters ~30 min before tip).
A re-projection from the last report before tip plus confirmed starters, priced
from a late capture (the `nba-starter` shadow line's capture path), is the
natural follow-up. M8 (LightGBM) is a further ~0.06 min if a model artifact is
acceptable.

## Reproduce

```
cd prop-model
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt pdfplumber   # research venv
.venv/bin/python -I research/nba_minutes/fetch_reports.py --seasons 2025 2026 2027        # ~4,900 requests, cached
.venv/bin/python research/nba_minutes/build_dataset.py --seasons 2025 2026 --out cache/nba/minutes_ds_tune.pkl
.venv/bin/python research/nba_minutes/fit.py --ds cache/nba/minutes_ds_tune.pkl --out cache/nba/minutes_fit.pkl --freeze M7_all
.venv/bin/python research/nba_minutes/eval_stats.py --season 2026 --dates 30 --after 2026-01-15 \
    --coef cache/nba/minutes_fit.coef.json --variants M2_recency M4_recency+redist M7_all
# one-time confirmation (already spent on 2026-12-14):
.venv/bin/python research/nba_minutes/build_dataset.py --seasons 2027 --out cache/nba/minutes_ds_confirm.pkl
.venv/bin/python research/nba_minutes/confirm_minutes.py --ds cache/nba/minutes_ds_confirm.pkl
.venv/bin/python research/nba_minutes/eval_stats.py --season 2027 --dates 30
.venv/bin/python research/nba_minutes/dk_eval.py --tsv cache/nba/dk_close.tsv --versions nba-v2 nba-v3
```

`cache/nba/dk_close.tsv` is the read-only export of
`tracker.picks_clv` (sport NBA, model_version nba-v1, close_line not null).
The 2026-27 confirmation is spent; further tuning must use new games.
