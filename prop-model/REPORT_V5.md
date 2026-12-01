# NFL Prop Model V5: leakage fix, research and implementation report

*Compiled 2026-12-01.*

- Handoff for independent backtesting: `../V5-MUSE-BACKTEST.md`.
- Earlier reports: `REPORT_V4.md`, `../V4-MUSE-BACKTEST.md`.
- The Muse V4 report was **not attached** to the request. This work uses the
  findings quoted in the V5 brief: the Week-6 contamination, the calibration
  table, the gate counts and the rushing and headline records.

---

## 1. Data-leakage root cause

**Where.** `propmodel/data_pipeline.py::normalize_weekly`, used by every
pipeline entry point.

**What.** The nflverse `stats_player` weekly files, the production source
since Python 3.13, have **no game dates**. `normalize_weekly` synthesized
`gameday = Sep 8 + 7·(week − 1)`. The CLI's as-of rule admits rows with
`gameday ≤ event_date − 1`.

**Why it leaked.**
- The synthetic date falls *early* in the NFL week: a Tuesday in 2026, a
  Monday in 2025.
- For a Sunday 2026-10-18 week-6 game the cutoff is 10-17. Week 6's
  synthetic date is 10-13, so the target game's own box score entered its
  "pregame" projection. So did any same-week games.
- This reached every feature source that filters by date: player history,
  opponent rates, position and starter priors, and the V4 league context.

**Week offset.**
- Sep 8 is not week 1 every year. Week 1 kicks off the Thursday after Labor
  Day: Sep 4 in 2025, Sep 10 in 2026.
- So the synthetic calendar drifted by up to 6 days against the real one.

**Why the walk-forward harnesses differed.** `eval_v4.py` and `eval_v5.py`
cut by (season, week) and were unaffected. The CLI (what Muse and the live
site run) was affected. Muse found the published Week-6 64.3 % is 49.9 %
once corrected.

## 2. Fix, and evidence that it holds

`propmodel/schedule.py` (new) resolves every row's date in this order:

1. **native** — the source's own date. ESPN UTC timestamps become the
   US/Eastern calendar day plus a UTC kickoff instant.
2. **schedule** — the real nflverse schedule (`games.csv`), joined by
   `game_id`, else by (season, week, team). This gives the true `gameday`
   and a `kickoff_utc` built from `gametime` (ET → UTC).
3. **conservative** — when no schedule is available: the *last* day of the
   real NFL week, from the Labor Day rule. It is never earlier than the
   actual game.

Two more parts of the fix:
- Frames cached with the legacy Sep-8 date are detected and re-dated.
- The CLI has one **choke point**. After loading, the weekly frame is cut
  with `available_before(cutoff_date | cutoff_ts)`. Every feature source
  reads only that frame. Rows with unknown dates are never admitted.

New `--as-of-ts` flag:
- A stats row is usable only from **kickoff + 4 h**. That accounts for
  when the box score actually exists, not merely when the game started.
- Without kickoff times it falls back to the previous calendar day.

**Evidence.** `tests/test_leakage.py`, 9 tests, all passing:
- Reproduces the original leak: the legacy date for week 6 falls inside the cutoff.
- The fixed conservative date and the schedule date both fall outside it.
- **End to end through the real CLI, for V3, V4 and V5:**
  - changing the *target* game's final stats leaves the pregame projection
    byte-identical;
  - changing *future* games' stats leaves it unchanged;
  - changing an *earlier* game does change it (the test can detect change).
- With a real schedule installed, the target week is excluded.
- Timestamp cutoffs exclude a game until 4 h after kickoff; unknown dates
  are never admitted.
- Legacy-dated cached frames are re-dated.

**Also fixed in V4 (still active):** the walk-forward harnesses' `season < S
or week < W` mask (§6 of V4-MUSE-BACKTEST), and the Washington WSH/WAS
ledger key.

## 3. Simulated-tracker audit (Phase 1.2)

| Requirement | Status |
|---|---|
| Contaminated predictions out of verified performance | New `integrity` annotation. Picks from pre-game snapshots without `meta.cutoffPolicy = "schedule-v2"` are `unverified_pre_cutoff_fix`: excluded from the default (verified) view, never deleted, and their annotation records the reason. `prop-model-tracker.py audit` annotates picks locked before the field existed (idempotent). The UI shows a "Verified only / Incl. unverified" toggle and the count. |
| Original DK line and odds preserved; settled on the recorded line, not closing | Yes (V4 lock policy; `LOCKED_FIELDS` asserted immutable on every settlement). |
| Reconstructed vs actual pregame predictions | `origin: live` vs `backfill`. Backfill uses only original pre-kickoff records; nothing is regenerated. |
| V3 / V4 / V5 separate | Pick id includes the version; V5 rows come from `pre.meta.v5Rows`; the API and UI filter by version. |
| Active players with zero stats | **Fixed.** Settlement now reads nflverse/PFR snap counts. Offensive snaps > 0 with no stat line → actual 0 (DraftKings settles players who take the field). No snaps, or no snap record → `awaiting_verification`. |
| Missing stats never zero | Yes (without snap evidence). |
| American odds math | Tested at −110, −125, +120, +150, ±100 (Python + TS). |
| Auditable corrections | `corrections[]` per pick, `annotations[]`, and the store `log`. |

## 4. Research findings on local data (no sportsbook lines)

Harness: `eval_v5.py`. The splits:
- **2023–24 (dev):** n = 372 per stat.
- **2025 (check):** n = 192.
- **2026 weeks 3–12:** n = 120. This overlaps Muse's weeks 6–13, so it is
  **development-informed**.

Identical rows throughout, with a strict (season, week) cutoff.

**4.1 Passing: the error is mostly attempts, not efficiency.**

Log-error variance decomposition, log(ŷ/y) = log(â/a) + log(ŷpa/ypa):

| split | var total | from attempts | from YPA | 2·cov |
|---|---|---|---|---|
| dev | 0.333 | 0.227 (68 %) | 0.090 (27 %) | 0.016 |
| 2025 | 0.295 | 0.174 (59 %) | 0.085 (29 %) | 0.036 |
| 2026 | 0.220 | 0.170 (77 %) | 0.056 (25 %) | −0.006 |

What this means:
- The 16-game efficiency window is **not** the main error source. This is
  why Muse's window, decomposition and opponent toggles changed little.
- Adaptive efficiency (two-window change-point, `adaptive_efficiency =
  changepoint`) fires on 1–3 % of rows. ΔMAE vs V4 has a CI spanning 0 in
  every split: dev [−0.61, +0.31], 2025 [−1.17, +1.90], 2026 [−0.55, +1.04].
  **No evidence of benefit; it ships as an experiment, off by default.**

**4.2 Role uncertainty is where the passing error concentrates.**

| QB situation (pregame-knowable) | dev | 2025 | 2026 |
|---|---|---|---|
| Not the team's attempts leader in its previous game: n / V4 MAE / bias | 36 / 111 / **+46** | 23 / 96 / **+72** | 10 / 114 / **+56** |
| Realized ÷ projected attempts (that group) | 0.72 | 0.60 | 0.63 |
| Regular starters, realized ÷ projected attempts | 0.99 | 1.00 | 1.01 |

About 40 % of the not-last-starter group threw fewer than 15 passes.

V5 therefore adds a **QB role mixture**:
- With probability 0.40 the QB gets relief-level volume (0.15 × projected);
  otherwise the V4 projection.
- Both values were fitted on dev only (n = 36, small) and applied to every
  QB market.

Result:

| split | not-last-starter bias, V4 → V5 | overall passing MAE, V4 → V5 | CI vs V4 |
|---|---|---|---|
| dev | +46 → −14 | 67.74 → 67.07 | [−2.48, +1.32] |
| 2025 | +72 → +11 | 60.46 → 58.71 | [−4.83, +0.75] |
| 2026 | +56 → −0.3 | 62.20 → 61.51 | [−3.81, +2.44] |

Directionally consistent, but every CI vs V4 spans 0. **Plausible, not proven.**

**4.3 Game environment.** V4's game-script term evaluated with the schedule's
spreads and totals. Those are closing lines, so this is a research
upper bound only.

| stat | dev | 2025 | 2026 |
|---|---|---|---|
| passing MAE | 67.74 → 67.45 | 60.46 → 59.85 | 62.20 → 62.53 |

Rushing and receiving changes are within ±0.5 of V4, with CIs spanning 0.
**No reliable gain; the term stays off.**

**4.4 Rushing (Phase 6).**
- V4 rushing projections sit 4.4–5.9 yards above V3's. The
  volume × efficiency decomposition explains most of the shift (component
  |shift| 4.3–5.0 yards, vs 1.2–2.2 for opponent, shrinkage and half-life).
- On point accuracy V4 rushing is *not* better: MAE 26.48 vs 26.66 (dev),
  27.41 vs 26.71 (2025), 27.10 vs 25.97 (2026). V4's 2026 bias is +8.5.
- So Muse's raw-rushing result (54.2 %, +2.6 % ROI) cannot be attributed to
  better point projections. The plausible mechanism is **side selection**:
  V4 prices a right-skewed blend (median below mean) and chooses sides by EV
  at the actual price.
- Why the gate removed it is unknown without line-level data; Muse needs the
  per-rule rushing breakdown in the handoff.
- V4's rushing implementation is preserved unchanged as V5's default
  (`presets/v5/rushing_v4.json` pins it).

**4.5 Playable gate and headline picks.**
- No line-level data exists here, so gates and headlines cannot be
  evaluated locally.
- V5 separates **integrity gates** (always on) from **statistical gates**
  (each switchable, all off by default). The default was informed by Muse's
  weeks 6–13, so those weeks cannot validate it.
- Uncertainty enters the distribution: V4's role widening and V5's QB
  mixture.
- Headline picks are **unavailable until a calibration map is fitted**;
  V5 reports `headline_status: unavailable_uncalibrated`.

## 5. Calibration and market modelling: implemented, not fitted

There are no settled picks at real lines in this repository: the tracker
started 2026-11-30 and the production ledger is on the server. So no
coefficients were fitted on real outcomes.

**What exists:**
- `propmodel/v5/calibration.py` and the `calibrate.py` CLI.
  - Methods: Platt, beta, isotonic, shrinkage, hierarchical-by-stat (ridge
    toward pooled) and market-informed logistic.
  - Walk-forward fitting: each week is calibrated only with strictly
    earlier outcomes.
  - Maps are stamped with `trained_through` and a version hash. The CLI
    refuses a map trained past the projection cutoff.
  - Metrics: Brier score, log loss, ECE, reliability bins, calibration
    slope and intercept.
  - Pushes are excluded because the target is P(win | no push).
  - Raw and calibrated probabilities are kept separately.
- `propmodel/v5/market.py`: four de-vig methods (multiplicative, additive,
  power, Shin), the line as a point benchmark, and point / linear / logit
  pool blends at any weight.
- `propmodel/v5/residual.py`: market-relative ridge logistic (prior =
  "the market": intercept 0, market slope 1, features 0) and ridge linear
  (actual − line), both walk-forward.

**Synthetic test only.** Overconfident inputs had raw slope 0.35 and ECE
0.105; walk-forward Platt brought them to slope 0.91 and ECE 0.005. This
validates the pipeline, **not** any real-world coefficient.

**Rejected:** gradient-boosted residual models. With about 2.5k decisive
rows, no dependency budget and the question being "is there *any*
incremental signal", a penalized linear model answers more reliably and
with less overfitting risk.

## 6. Sources

**Verified this session:**
- **Kull, Silva Filho & Flach (2017)**, "Beta calibration: a well-founded and
  easily implemented improvement on logistic calibration for binary
  classifiers", *AISTATS*, PMLR 54:623–631. Read on proceedings.mlr.press.
- **scikit-learn user guide, "Probability calibration".** Sigmoid (Platt)
  works best for small calibration sets; isotonic needs roughly > 1000
  samples to avoid overfitting. It cites Niculescu-Mizil & Caruana,
  "Predicting Good Probabilities with Supervised Learning", ICML 2005, and
  Platt (1999).
- **CRAN `implied` package documentation.** It lists the basic
  (multiplicative), additive, power and Shin de-vig methods. It cites Shin
  (1992, 1993) and Clarke, Kovalchik & Ingram (2017), "Adjusting Bookmaker's
  Odds to Allow for Overround".

**Cited from background knowledge, not verified this session:**
- Štrumbelj (2014) on deriving probabilities from betting odds; the paywall
  returned HTTP 403/404.
- Page (1954) on CUSUM.
- Gneiting & Raftery (2007) on proper scoring rules.

## 7. Tests

- **Python: 376 passing.** New: `test_leakage.py` (9), `test_v5.py` (32:
  market, blends, every calibration method, walk-forward isolation, metrics,
  residual signal recovery and null-shrinkage, gate split, every statistical
  rule individually, config validation, V5 = V4 equivalence, change-point,
  QB mixture), and tracker audit tests (4 new; 32 total).
- **TypeScript: 625 passing** (tracker integrity filter, V5 route
  separation); `tsc` clean.

## 8. Limitations and unavailable data

- No sportsbook lines with outcomes locally, so no ROI, win-rate or
  calibration *fit*.
- No historical pregame (non-closing) game lines.
- No snap-based role or route data used as model features. Snap counts are
  used only for settlement.
- No offensive-line, receiver-availability or pressure data, and no coach
  or OC change data beyond head-coach names (unused).
- The QB mixture and the shrinkage pseudo-counts rest on small development
  samples.
- The Muse V4 report itself was not available.
