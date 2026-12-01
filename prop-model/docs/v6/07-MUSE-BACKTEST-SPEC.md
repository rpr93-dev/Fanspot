# FanSpot V6 — Independent Backtest Specification for Muse

*Preliminary. Claude Code will fill in the exact invocation commands, config
hashes and preset names after V6 is implemented. Nothing in this document
claims V6 is better than V3/V4/V5 or than the market.*

---

## 0. What is being asked

An independent, chronological, line-level evaluation of V6 against:

1. the recency baselines,
2. V3, V4 and V5 (re-run on corrected data),
3. the DK line as a point benchmark,
4. the no-vig market as a probability benchmark.

The question is not "did V6 win money". The question is **"does V6 contain
information the market does not, and is its distribution honest?"** Those are
separately answerable and must be reported separately.

---

## 1. Required historical data

Per row (one per player-market-game), recorded **before kickoff**:

| Field | Required | Notes |
|---|---|---|
| `kickoff_utc` | **yes** | ISO 8601 UTC. Used for every cutoff and every cluster |
| `season`, `week` | yes | for chronological folds |
| `player_id` | yes | GSIS; if unavailable, exact name + team + week |
| `stat` | yes | `passing_yards`, `rushing_yards`, `receiving_yards`, `receptions`, `passing_attempts`, `targets`, `carries` |
| `line` | yes | the number as posted at capture time |
| `over_odds`, `under_odds` | **yes** | American; required for any EV, de-vig or probability comparison |
| `capture_utc` | **yes** | when the number and prices were recorded. Must be < `kickoff_utc` |
| `actual` | yes | the settled statistic |
| `book` | preferred | DK required; others optional |
| `closing_line`, `closing_over`, `closing_under` | optional | enables closing-line-value analysis |
| `player_status_at_capture` | optional | `active` / `out` / `questionable` as known at capture |

**Minimum viable sample**: ≥ 400 decisive rows per stat across ≥ 2 seasons,
with ≥ 30 % of rows in a season not used for development.

**Known data gaps to state explicitly in the report:**

- No historical *pregame* (non-closing) lines were available in the repository.
- The repository contains no settled picks at real lines.
- 2026 weeks 6–13 influenced V5's design and are **development data**.

---

## 2. Holdout protocol

| Period | Role | Allowed use |
|---|---|---|
| ≤ 2021 | training | model fitting |
| 2022–2023 | validation | model/hyperparameter selection |
| 2024 | validation II | stability check |
| **2025** | **confirmation** | scored **once**, after `FREEZE.json` |
| 2026 wk 1–5 | secondary confirmation | already partially informed by `REPORT_honest.md`; report but do not select on it |
| 2026 wk 6–13 | **development** | may be reported as development only |
| 2026 wk 14+ | untouched prospective | the only clean forward test after confirmation |

Rules:

1. The configuration must be frozen (hash recorded) before any confirmation
   result is produced.
2. If a bug is found after freezing, the confirmation set is spent: report the
   bug, fix it, and move confirmation to 2026 wk 14+.
3. Every configuration evaluated must be listed, including abandoned ones.
   Without that count, no p-value is interpretable.
4. Do **not** re-run variants on the confirmation set to see whether another
   one would have worked.

---

## 3. Model comparisons (identical eligible rows)

Report each candidate on the intersection of rows where **all** candidates
produced a projection. Report coverage (rows produced / rows offered)
separately per candidate.

| ID | Candidate | Notes |
|---|---|---|
| B1 | Last-3-game mean | |
| B2 | Last-5-game mean | |
| B3 | Weighted-8 (half-life 8) | the repository's long-standing reference |
| B4 | Season-to-date mean | strongest simple baseline in the replication study |
| B5 | EWMA(4) | |
| M1 | V3 (corrected data) | must be re-run: all prior CLI results were contaminated |
| M2 | V4 (corrected data) | |
| M3 | V5 default | |
| M4 | **V6 independent** | never sees a line |
| M5 | V6 market-informed | line as an input; benchmark only |
| K1 | DK line as point projection | median-type |
| K2 | **Model `p50` as point projection** | the fix for the mean/median mismatch |
| K3 | No-vig market probability | `power` de-vig primary |
| K4 | No-vig market probability | `multiplicative` sensitivity |

**Do not compare `additive` and `shin`** as separate de-vig candidates: for
two-outcome markets they are equivalent (Clarke, Kovalchik & Ingram 2017).

---

## 4. Feature ablations

Each ablation is a separate preset with a `config_hash`. All on identical rows.

| ID | Ablation | Question |
|---|---|---|
| A1 | V6 without the participation block (snap/route/depth/injury) | how much do the new features buy? |
| A2 | V6 without snap share only | is snap share the active ingredient? |
| A3 | V6 without route participation (snap proxy substituted) | does the live-unavailable feature earn its place? |
| A4 | V6 without vacancy adjustment | does injury-driven redistribution help? |
| A5 | V6 without team-opportunity block | is the team anchor real? |
| A6 | V6 without opponent adjustment | does the V4 opponent factor still do anything? |
| A7 | V6 without injury features | pure availability effect |
| A8 | V6 point model: ElasticNet only vs LightGBM only vs average | geometry |
| A9 | V6 distribution: quantile+conformal vs V4 parametric families | distribution quality |

Report each ablation with the same metrics as the main table, plus a paired CI
against the full model. Positive Δ = the block helped.

---

## 5. Metrics

### 5.1 Point (per stat, never pooled)

- MAE for the **mean** projection.
- MAE for the **`p50`** projection (the fair comparison against a median line).
- RMSE, median absolute error, bias.
- `MAE / MAE_baseline` (state which baseline).
- Coverage of produced rows.

### 5.2 Distribution

- CRPS (pinball approximation over the reported quantile grid).
- Mean pinball loss across α ∈ {0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95}.
- 50 %, 80 %, 90 % interval coverage **and** width, per stat and per workload
  tercile.
- PIT histogram and its KS statistic against uniformity.

### 5.3 Probability

- Brier score and its decomposition (reliability, resolution, uncertainty).
- Log loss.
- **Δ log loss vs no-vig market** (the primary endpoint), with a paired
  game-clustered bootstrap CI.
- Calibration slope and intercept; reliability diagram with 10 bins **and** the
  bin counts (a 10-bin ECE on 300 rows is noise).
- Expected calibration error — diagnostic only, never the headline.

### 5.4 Sportsbook-relative

- Raw record and ROI at recorded odds.
- Standardised −110 ROI (for comparability only; state the assumption).
- Coverage / abstention rate per stat.
- Per-side (over/under) and per-`|p−0.5|` bucket results.
- 95 % CIs clustered by **game** (primary) and by **player** (secondary).

### 5.5 Statistical inference

- Paired comparisons on identical rows.
- Diebold–Mariano on per-row loss differentials with cluster-robust variance.
- Wild cluster bootstrap when the number of game clusters is below ~50.
- Holm correction within each stat's experiment family; report White's Reality
  Check across the full configuration set.

---

## 6. Leakage checks Muse should perform independently

1. **Target-game invariance**: perturb the target game's actual statistic and
   confirm the recorded projection is unchanged.
2. **Future invariance**: perturb all later games and confirm no change.
3. **Sensitivity**: perturb an earlier game and confirm the projection *does*
   change (otherwise the test cannot detect a frozen pipeline).
4. **Timestamp audit**: for every row, `capture_utc < kickoff_utc`; and the
   projection's `as_of_utc ≤ capture_utc`.
5. **Same-week games**: a Sunday-1pm target may use Thursday's game but not the
   Sunday-night game of the same week.
6. **No `spread_line`/`total_line` in the independent model**: confirm by
   zeroing them and checking the projection is unchanged.
7. **No post-season participation**: confirm the production path does not read
   `participation` for 2023+ when simulating live use.

---

## 7. Expected output tables

**T1 — Coverage and eligibility**

| candidate | rows offered | rows produced | coverage | stats covered |
|---|---:|---:|---:|---|

**T2 — Point accuracy, per stat**

| stat | n | B4 MAE | B3 MAE | V5 MAE | V6 MAE (mean) | V6 MAE (p50) | DK line MAE | ΔMAE vs V5 [CI] |
|---|---:|---:|---:|---:|---:|---:|---:|---|

**T3 — Distribution**

| stat | CRPS V5 | CRPS V6 | 80 % cov V5 | 80 % cov V6 | width V6 | PIT KS |
|---|---:|---:|---:|---:|---:|---:|

**T4 — Probability vs market (the decisive table)**

| stat | n | Brier market | Brier V6 | ΔLL vs market | ΔLL [95 % CI] | slope | intercept |
|---|---:|---:|---:|---:|---|---:|---:|

**T5 — Ablations** — as §4, one row per ablation, ΔMAE and ΔCRPS with CIs.

**T6 — Side selection**

| stat | side | n | win % | ROI | ROI [CI] | mean edge (mean) | mean edge (p50) |
|---|---|---:|---:|---:|---|---:|---:|

**T7 — Calibration**

| method | n_train | ΔBrier vs raw | ΔLL vs market | slope | intercept |
|---|---:|---:|---:|---:|---:|

**T8 — Failed experiments** — every configuration that did not work, with its
numbers. This table is mandatory. Omitting it is how a backtest lies.

---

## 8. Interpretation rules for the report

1. A negative ΔLL (model better than market) with a CI excluding zero **on the
   confirmation set** is the only positive result that counts.
2. A better MAE than the line, without a better `MAE(p50)`, is explained by the
   mean/median gap and is not evidence of forecasting skill.
3. A better MAE than V5 with a CI spanning zero is a null result, not a win.
4. A market-blended variant that improves monotonically toward the market has
   optimal model weight zero; report the shape, not just the best number.
5. Any result on 2026 weeks 6–13 must be labelled **development**.
6. Do not report a pooled MAE across stats.

---

## 9. What Muse should send back

1. The eight tables above, in CSV and Markdown.
2. The `FREEZE.json` that was in force, and confirmation that it predates the
   results.
3. The list of every configuration evaluated.
4. The settled-pick CSV in the `v5/calibration.py` format
   (`kickoff, stat, p, won, p_market, week`, pushes omitted) so calibration can
   be re-fitted out of sample.
5. A one-paragraph verdict on each of: information, distribution honesty,
   calibration, and profitability — kept separate.
