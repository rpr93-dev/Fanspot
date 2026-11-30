# NFL Prop Model V4: diagnostic, research and tracker report

*Compiled 2026-11-30.* The companion handoff for independent backtesting is
`../V4-MUSE-BACKTEST.md`. It holds the full change table, the results
tables, the experiments and the metrics. This report covers the parts that
document does not.

## A. V3 diagnostic

**Confirmed defects.** These are code and maths problems; each one is
reproducible from the code. The full list is in V4-MUSE-BACKTEST §6.

1. The efficiency prior is not an efficiency.
2. Efficiency is a mean of ratios.
3. Winsorizing biases right-skewed stats downward. Measured V3 bias on
   2023–2024: rushing −4.5 and receiving −5.1 yards per game.
4. A symmetric normal is used for skewed and count stats. The INT/TD PIT is
   badly non-uniform.
5. Game-script weights are inconsistent between passing (0.25) and
   receiving (0.9). Game script is also partly double-counted with the
   total-allowed opponent factor.
6. Picks ignore the actual DraftKings price.
7. The ledger grades against closing lines, not the line the pick was made
   at. A QB `tds` row priced on `passing_tds` is graded on total TDs.
8. The evaluation harnesses leaked later seasons (`season < S or week < W`).
9. Line snapshots for Washington games were banked under the wrong ledger
   key (`WSH` vs `WAS`).

**Not in the repository.** "Playable", "headline", the Baltimore
passing-side rule and RB-trap invalidations do not exist in this codebase.
They could not be audited and are presumably part of the external grading
layer. The repo's V3 headline equivalent is the "Best edges" strip: the
top 3 rows by normal-approximation probability.

**Hypotheses needing sportsbook data.** We could not verify these here:

- Large edges lose because V3's sd is too small for volatile players.
  Dev-split evidence is consistent with this: V3's passing central-80
  interval covers 0.73, and V3 TD/INT intervals are badly under-covered.
- Headline picks underperform because they are ranked by probability
  without regard to price, and are often correlated.
- Passing losses are mainly role/injury events. V3's own report found
  negligible-volume QB games behind a large share of passing error.

## B. Research report

Sources were cited from background knowledge. **They were not fetched or
re-read during this session**; treat the citations as pointers to verify,
not as quoted findings. Every empirical claim in this report comes from our
own runs on the repo's cached nflverse data (`eval_v4.py`).

| Approach | Problem addressed | Basis | Data needed / available | Decision |
|---|---|---|---|---|
| Volume × efficiency (opportunity-based projection) | V3 mixes role changes with efficiency noise | Standard practice in fantasy and props modelling: volume is more stable than per-touch efficiency | attempts / carries / targets — **available** | **Implemented.** Helped every yardage stat on dev; **hurt passing in 2025** (open issue) |
| Empirical-Bayes shrinkage of efficiency (Efron & Morris 1975, Stein estimation) | Small-sample rates are noisy; V3's prior was mis-specified | Method-of-moments k = σ²/τ² per stat and position, fitted on 2023–24 | available | **Implemented**, with fitted pseudo-counts |
| Distributional forecasts + proper scoring (Gneiting & Raftery 2007; Gneiting, Balabdaoui & Raftery 2007 on PIT calibration and sharpness) | V3 equates raw edge with confidence; its probabilities are miscalibrated | PIT, interval coverage, log-loss/Brier | outcomes — available; lines — **not** | **Implemented**: per-stat families chosen by PIT and proxy-line log-loss on dev |
| Count models (Poisson / negative binomial; binomial thinning) | TDs, INTs and receptions are discrete; pushes on whole-number lines | textbook | available | **Implemented** |
| Standardized edge (edge / sd) and EV at the actual price | Raw yard edges are not comparable across players and stats, and the price matters | arithmetic | odds needed at prediction time; recorded going forward | **Implemented** (`edge_z`, `ev`; side chosen by EV) |
| Probability recalibration: isotonic (Zadrozny & Elkan 2002), Platt (1999), recalibrated regression (Kuleshov et al. 2018) | Systematic over- or under-confidence | Needs predicted probabilities with outcomes at real lines | **not available** in the repo | **Interface implemented and unit-tested; nothing fitted.** Identity by default |
| Market-informed blend | A large disagreement with an efficient market is usually model error; sportsbook pricing literature (e.g. Levitt 2004) treats book prices as informative | no-vig probabilities | odds at prediction time | **Optional**, off by default (`market_blend_weight`); plus an `extreme_market_disagreement` rule |
| Target share × team pass attempts | Receiver volume tied to team context | `target_share` exists in nflverse weekly | partly | **Not implemented.** Without historical game lines, team-volume forecasting reduces to a team mean; recommended next |
| Snap / route participation, air yards, pressure, weather, OL availability | Role and efficiency context | not in the cached frame (except air yards) | **mostly unavailable** | Not implemented |
| Gradient-boosted trees / regularized regression | Nonlinear feature use | Would need many engineered features and careful time-series CV | features largely unavailable | **Rejected for now.** The simpler, well-specified model already roughly matches the baselines; adding ML would add variance without the inputs that could justify it |
| Winsorizing, recent-form multipliers | Outlier control | Biases skewed stats | — | **Removed** (`winsorize` off; form stays diagnostic only) |
| Opponent adjustment | Matchup effects | Our ablations show effects within noise | available | Kept at half strength on efficiency only; **flagged for ablation** |

**Mathematical assumptions.**
- Outcomes are integer-valued.
- Yardage is a gamma/normal blend with moments from the compound-variance
  formula.
- Receptions = NB(targets) thinned by a binomial catch rate.
- TDs/INTs are NB with a mean of volume × rate and dispersion from
  parameter uncertainty.
- The opponent and game-script factors are multiplicative and bounded.
- Every input is cut strictly before the projection cutoff.
- Proxy-line results use a player's last-5 mean as the line. That is a
  stand-in, not market data.

## C. Running V4

See V4-MUSE-BACKTEST §2.

- **Tests:**
  - `.venv/Scripts/python -m pytest tests/ -q` (331 pass; includes `test_v4.py` and `test_tracker.py`).
  - `npx vitest run` from the repo root (TS mirror with Python-parity fixtures, tracker aggregation, `/api/prop-tracker`).
- **Live site:** V3 remains the default displayed version. V4 appears as a
  "V4 beta" toggle on the NFL Prop Model table. Set
  `NEXT_PUBLIC_PROP_MODEL_VERSION=v4` to make V4 the default **only after**
  Muse validates it.

## E. Simulated performance tracker

**Where.** On every NFL game panel, directly above the Prop Model table.
It is labelled *Simulated performance · not real bets*.

**What it shows.**
- Net P/L as the primary figure, then record, win %, ROI, amount wagered,
  settled, pending (with exposure), model version and tracking start date.
- A cumulative P/L line with a zero baseline and a hover readout.
- Filters: this week / season / all history; model version; all playable,
  headline only, or including invalidated; stat; overs / unders.
- An adjustable stake.
- An expandable, paginated pick history showing game, player, stat, side,
  projection, line, odds, actual, status, stake, P/L and version. Each row's
  tooltip carries its timestamps and its invalidation and settlement notes.

**How predictions are recorded.** `propmodel/tracker.py` derives picks only
from server-stored ledger records:

- The prediction is the game's pre-game snapshot (V3 rows; V4 rows stored
  as `pre.meta.v4Rows`). Its timestamp must be **before kickoff**.
- The price is a DraftKings O/U line with **both** American prices, taken
  from (a) the snapshot row itself, or (b) the first banked capture after
  the prediction and before kickoff, or (c) the latest capture within 12 h
  before the prediction.
- If a capture has several distinct lines for one player and stat, the
  price counts as ambiguous and is not used.
- In-play captures are never used.

**How odds are locked.**
- Pick id = `sha256(version|game|player|stat)`. Re-locking (model refresh,
  hourly cron, retries, backfill) can never duplicate a pick or rewrite one.
- `LOCKED_FIELDS` are asserted unchanged on every settlement.
- The POST endpoint accepts only a game key. Clients cannot submit pick
  data.

**Settlement.** Automatic, hourly through `line_refresh.py`, plus the panel
once the game is final. Deterministic, so re-runs never double-count.
- Source: ESPN box-score finals recorded in the ledger, overridden by the
  cached nflverse weekly frame when it covers the game. That is the
  official / stat-correction source, and corrections are logged.
- `won` / `lost` / `push` are computed against the locked line and side;
  whole-number lines can push.
- A missing stat or no box-score line → `awaiting_verification`, never zero.
- No final 36 h after kickoff → `awaiting_verification`.
- Canceled → `void`. Postponed → `awaiting_verification`.
- Manual resolution: `prop-model-tracker.py resolve --id … --status void --note …`.
  Automation never overrides a manual resolution.

**P/L conventions.**
- A win at negative odds A pays S·100/|A|; at positive odds, S·A/100.
- A loss is −S. Pushes and voids are 0.
- Rounding is to cents per pick.
- ROI = net / stake on settled non-void picks, with pushes in the denominator.
- Win % excludes pushes.
- A standardized −110 figure is shown separately and labelled as an estimate.

**Historical data and backfill.**
- No ledger exists in this working copy. The production ledger lives on
  the server.
- `prop-model-tracker.py backfill` applies the same pre-kickoff-only rules
  to every stored game.
- Predictions without recorded DraftKings prices are stored as
  `excluded: missing_recorded_odds`. They never count in P/L; the UI shows
  only their count.
- **The tracking start date is the first live-locked prediction.** It is
  displayed in the UI.
- Backfilled picks carry `origin: backfill`.

**Storage.**
- `prop-model/tracker/tracker.json` (git-ignored), with a primary id index,
  a by-game index and a capped audit log.
- Writes are atomic and cross-process-locked (O_EXCL lock file), because
  the cron and the web server both write it.

**API.**
- `GET /api/prop-tracker`: filters plus stake → summary, series, paginated
  history, meta.
- `POST /api/prop-tracker {action: lock|settle, team, opponent, eventDate,
  week?, eventId?, gameStatus?}`: rate-limited.
- `POST /api/prop-model` takes `modelVersion: 'both'` and returns
  `projectionsV4`.

**Scheduled jobs.** The existing hourly `line-refresh.sh` now locks NFL
picks after each line snapshot. For recent finals it locks, then settles.
It also settles postponed or canceled games.

**Tests.**
- Python `tests/test_tracker.py` (28): odds maths, lock policy, idempotency,
  immutability, unpriced and ambiguous captures, post-kickoff refusal,
  settlement, pushes, missing stats, cancel/postpone, stat corrections,
  version separation, file round-trip.
- TS (15): aggregation, ROI, stake rescaling, filters, the −110 estimate,
  route validation, version separation, POST never forwarding client data.
- Visual check: desktop and mobile renders were inspected with temporary
  synthetic data, which was deleted afterwards. A mobile axis-label issue
  was found and fixed; the final padding tweak was not re-screenshotted.

**Known limitations.**
- The tracker covers passing, rushing and receiving yards and receptions
  only. Anytime-TD has no O/U market for non-QBs, and QB tds/passing_tds is
  a stat mismatch.
- Pre snapshots are created by the first page view of a game. A game nobody
  opens before kickoff produces no picks.
- The week number is filled only when the cron supplies it; otherwise
  grouping is by Tuesday-start week key.
- DraftKings settlement rules are approximated (DNP is not auto-voided);
  postponed games need manual resolution.
