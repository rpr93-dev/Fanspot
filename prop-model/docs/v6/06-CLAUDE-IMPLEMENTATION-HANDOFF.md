# V6 Implementation Handoff — Instructions for Claude Code

**Read this file completely before writing code.** It is self-contained for
implementation. The research that produced it is summarised here; you do not
need to repeat it. Deeper detail lives in the sibling files, referenced by
section.

Repository root: the FanSpot monorepo. Model code: `prop-model/`.

---

## 0. Non-negotiables

1. **Do not modify V3, V4 or V5 behaviour.** Add `v6` alongside them. Every
   existing test that passes must still pass.
2. **Do not modify the simulated performance tracker's settlement logic.** See
   §12.
3. **Do not use `nfl_data_py`.** It was archived on 2025-09-25. Use
   `nflreadpy`. See §4.
4. **Every feature must carry an `available_at` timestamp** and the builder
   must refuse to use it before then. See §5.1.
5. **Do not report pooled MAE across stats.** Ever. See §9.
6. **Do not tune on 2026 weeks 6–13.** They are development data. See §8.

---

## 1. What V5 established (and what it got wrong)

### 1.1 Reliable findings — build on these

| Finding | Consequence for you |
|---|---|
| A data leak from synthetic gamedays contaminated every CLI-based V3/V4/V5 result; fixed in `propmodel/schedule.py` with `available_before()` and one choke point in `cli.py` | **Preserve this architecture.** One cutoff, `kickoff + 4h`, tests in `tests/test_leakage.py` |
| Market-informed calibration reduced ECE 0.0805 → 0.0034 but did not beat the market's Brier score | This is evidence of **no added resolution**. Probability must be scored against the no-vig market, not against ECE |
| Logistic residual models found no incremental signal at n ≈ 2.5k | Do not build gradient-boosted residual models |
| Rushing accuracy did not improve but the pick record did; plausible cause is side selection on a skewed distribution | Verified: residual skew 0.58 for rushing vs 0.15 passing. The **distribution** matters, the point forecast does not |
| V5 changed one decisive pick vs V4 | The models are near-identical. Any comparison between them has almost no power |

### 1.2 V5 findings that do **not** survive — do not propagate them

| Claim | Reality |
|---|---|
| "`point_075` = 75 % model, 25 % market" | **Backwards.** `market_blend_weight` is the **market** weight: `(1−w)·model + w·line`. `point_075` is 75 % market. Fix the prose wherever it is repeated |
| "Market blending is promising" | MAE falls monotonically 15.65 → 14.41 as w → 1, and the line alone scores 14.40. Optimal model weight = 0. Not evidence of model value |
| "Passing error is mostly attempts (68 %)" | Not reproduced. Attempt share 0.66 (matched windows) / 0.71 (V5 windows); efficiency 0.57 / 0.51; covariance −0.29. The split is **window-dependent**, not a property of passing |
| "Select by no-vig market probability" as a strategy | Degenerate: `EV_i = 1/S − 1` is identical on both sides for every two-way market. It ties, and the tie-break picks over |

### 1.3 The three evaluation defects you must fix first

1. **MAE compares a mean forecast to a median line.** DK lines are medians.
   Measured median/mean: rushing 0.840, receiving 0.842, receptions 0.708,
   passing yards 1.000. A model projecting means loses MAE against a median
   line mechanically. **Report MAE for the model's `p50` as well as its mean.**
2. **Pooled MAE across stats is uninterpretable** (the "pooled 21.63" is the
   unweighted mean of MAEs ranging 0.38 to 73.57).
3. **`edge = mean − line`** is inflated for skewed stats. Report
   `edge_median` too; never rank or gate on `edge`.

---

## 2. Development strategy in one page

```
Stage 1  point-in-time features   (role/participation is the new information)
Stage 2  direct point model       (ElasticNet primary, LightGBM check)
Stage 3  quantile distribution    (LightGBM quantile + split conformal)
Stage 4  push-aware probabilities (from the CDF, not a normal approximation)
Stage 5  chronological calibration(v5/calibration.py, unchanged)
Stage 6  EV selection             (documented tie-break; no raw-edge ranking)
```

The single most important modelling fact: **with matched windows,
`volume × efficiency` is algebraically identical to the direct k-game mean**
(`mean(v)·Σy/Σv = mean(y)`). V4's differences come from window asymmetry and
component-specific shrinkage, not from the decomposition. So do **not** build a
decomposed architecture. Use components as features.

---

## 3. Features to implement first (39 columns)

Full definitions, formulas, lookbacks and missing-data rules:
`03-FEATURE-SPECIFICATION.md`. Implement exactly this set; do not add Tier 2/3
features in the first pass.

```python
INITIAL_FEATURES = [
    # volume / role (existing, keep)
    "vol_attempts_ewm8", "vol_targets_ewm8", "vol_carries_ewm8",
    "vol_sd8", "ess_volume", "games_in_window",
    "role_starter_prior", "role_returning_from_absence", "role_uncertain",
    # participation (new)
    "snap_share_ewm4", "snap_share_sd4", "snap_share_delta4", "snap_missing",
    "route_participation_ewm4", "route_source_is_proxy",
    "depth_rank", "depth_rank_missing", "is_listed_starter",
    "injury_status", "practice_participation", "injury_missing",
    # opportunity shares (new)
    "target_share_ewm8", "air_yards_share_ewm8", "target_share_vacated_adj",
    "carry_share_ewm8", "rz_carry_share_ewm8", "gl_carry_share_ewm8",
    # team context (new)
    "team_plays_ewm8", "team_pass_rate_neutral_ewm8", "team_pass_oe_ewm8",
    "team_seconds_per_play_ewm8",
    # efficiency / opponent (existing, keep)
    "eff_rate_ewm16", "eff_shrink_weight", "opp_rate_allowed_eb", "opp_games",
    # schedule (new)
    "rest_days", "rest_diff", "is_home", "tz_diff",
]
```

Key implementation notes:

- `snap_share` comes from `snap_counts`, which has **no GSIS id**. Join
  `pfr_player_id → ff_playerids.pfr_id → gsis_id`. Log the null rate; if it
  exceeds 2 %, stop and fix the join before modelling.
- `route_participation` needs `participation` (2023+ released **after the
  season**). In production, fall back to `snap_share` and set
  `route_source_is_proxy = 1`. Never let a live pipeline depend on 2023+
  participation.
- `depth_charts` **changed schema in 2025**: pre-2025 has
  `season/week/depth_team`, 2025+ has `dt/pos_rank/pos_slot`. Branch on columns.
  Only 2025+ supports true point-in-time.
- `injury_status` requires an explicit policy. Implement **two** cutoffs
  (Friday 16:00 ET and kickoff−2h) and report both. Do not silently use the
  final report for an earlier prediction.
- `team_pass_oe` is available **natively in `pbp`** as `pass_oe` — verified.
  Do not re-derive it.

---

## 4. Verified data loading (tested 2026-12-01)

All of the following were executed successfully. Add `nflreadpy` to
`prop-model/requirements.txt` (`pip install nflreadpy`); it returns **Polars**.

```python
import nflreadpy as nfl
import polars as pl

stats = nfl.load_player_stats([2023, 2024, 2025])      # 150 cols; NO gameday field
sch   = nfl.load_schedules([2023, 2024, 2025])         # the only source of gameday
snaps = nfl.load_snap_counts([2024, 2025])             # pfr_player_id only
ids   = nfl.load_ff_playerids()                        # 12,545 rows; pfr_id + gsis_id
inj   = nfl.load_injuries([2025])                      # no timestamp
dc25  = nfl.load_depth_charts([2025])                  # dt/pos_rank
dc24  = nfl.load_depth_charts([2024])                  # season/week/depth_team
pbp   = nfl.load_pbp([2024])                           # has pass_oe, epa
ff    = nfl.load_ff_opportunity([2025])                # 159 cols; week is FLOAT
part  = nfl.load_participation([2025])                 # 2016-2025
ftn   = nfl.load_ftn_charting([2025])                  # 2022+; has date_pulled
adv   = nfl.load_pfr_advstats([2025], stat_type="pass")# 2018+
ngs   = nfl.load_nextgen_stats([2025], stat_type="passing")  # player_gsis_id
```

Verified coverage: stats 1999–2026 · pbp 1999–2026 · ff_opportunity 2009+
· injuries 2009–2026 · snap_counts 2013–2026 (2012 is empty) · depth_charts
2001–2026 · NGS 2016–2024 (2025 route unverified) · pfr_advstats 2018–2026
· ftn_charting 2022–2026 · participation 2016–2025.

**Gotchas that will cost you time if you skip them:**

1. Never name a scratch file `inspect.py` in the working directory — it shadows
   the stdlib module that `importlib.metadata` needs and `import nflreadpy`
   fails with a confusing circular-import error.
2. `ff_opportunity["week"]` is a float; cast to Int16.
3. `stats_player` has **no date column**. Join `schedules` on `game_id`. The V5
   leak came from synthesising `Sep 8 + 7·(week−1)`; never do that again.
4. `snap_counts` 2012 exists as a file and contains zero rows.
5. `nextgen_stats` is week-level with **no `game_id`** — join on
   `(season, week, player_gsis_id)`.

---

## 5. Required formulas

### 5.1 Pregame availability gate

Every feature row carries `available_at`. A completed game `G` becomes usable
at `G.kickoff + 4h` (this preserves V5's `--as-of-ts` rule exactly).

```python
def assert_pregame(feats: dict[str, tuple[float, datetime]], as_of: datetime) -> None:
    for name, (_, available_at) in feats.items():
        if available_at > as_of:
            raise LeakageError(f"{name}: available_at={available_at} > as_of={as_of}")
```

### 5.2 Recency weighting (existing; reuse)

`w_g = 0.5^((g−1)/k)`, normalised; `ESS = (Σw)² / Σw²`.

### 5.3 Empirical-Bayes shrinkage

```
rate_hat = (Σ w·y + k·μ_prior) / (Σ w·n + k)
```

with `k` from `v4/config.py::DEFAULT_EFF_PRIOR_OPPS` (already fitted on dev).

### 5.4 Expected value at a recorded price — and the identity

```
payout(odds) = odds/100        if odds ≥ 100
             = 100/|odds|      if odds ≤ −100
p_i          = q_i / (q_o + q_u)                       # de-vig
EV_i         = p_i·(1−π)·payout_i − (1 − p_i·(1−π) − π)
```

**Property (write a test for it):** for any two-way market,
`EV_over = EV_under = (1−π)/S + π − 1` where `S = q_o + q_u`. Selection by
market probability is therefore a tie; never implement it as a strategy.

### 5.5 De-vig

Implement/keep `multiplicative` and `power`. Note: for two-outcome markets
**Shin and additive are equivalent** (Clarke, Kovalchik & Ingram 2017), so do
not run them as separate experiments.

### 5.6 Quantile loss (pinball)

```
ρ_α(y, q) = α·(y − q)      if y ≥ q
          = (1−α)·(q − y)  if y < q
```

### 5.7 Conformal interval

```
E_i = max(q_lo(x_i) − y_i,  y_i − q_hi(x_i))     on the calibration block
d   = quantile(E, ceil((n+1)(1−α)) / n)
C(x)= [q_lo(x) − d, q_hi(x) + d]
```

State in the docstring that this is **marginal** coverage under
exchangeability, measured on a later block.

### 5.8 Push-aware probability from a CDF

```
p_push  = F(L+ε) − F(L−ε)          ε = 0.5 for integer lines, else 0
p_over  = (1 − F(L+ε)) / (1 − p_push)
p_under = F(L−ε) / (1 − p_push)
```

### 5.9 Metrics

- `MAE`, `RMSE`, `bias`, per stat, plus `MAE(p50)`.
- `CRPS ≈ (2/K) Σ_k ρ_{τ_k}(y, q_k)`.
- `Brier = REL − RES + UNC` (Murphy 1973) — report the decomposition.
- **Primary probability endpoint:** `ΔLL = LL(model) − LL(no_vig_market)`,
  paired, game-clustered bootstrap CI.
- Paired comparison: Diebold–Mariano on per-row loss differentials with
  cluster-robust variance.

---

## 6. Model configurations (starting points, not optima)

```python
ElasticNet(alpha=0.01, l1_ratio=0.3, max_iter=5000, random_state=0)

LGBMRegressor(objective="regression", n_estimators=600, learning_rate=0.03,
              num_leaves=15, max_depth=4, min_child_samples=40,
              subsample=0.8, subsample_freq=1, colsample_bytree=0.7,
              reg_lambda=1.0, random_state=0, verbose=-1)

# quantile heads: same params, objective="quantile", alpha in
# {0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95}
```

One model **per stat**. Do not build a shared multi-stat model: the loss
scales differ by two orders of magnitude and the feature sets differ.

Imputation happens **inside** the training fold (`SimpleImputer` in the
pipeline), never on the full frame.

---

## 7. Interfaces and schemas

### 7.1 Public entry point

```python
from propmodel.v6.api import project_v6

@dataclass(frozen=True)
class V6Target:
    player_id: str
    stat: str
    team: str
    opponent: str
    kickoff_utc: datetime
    as_of_utc: datetime
    line: float | None = None
    over_odds: int | None = None
    under_odds: int | None = None

def project_v6(target: V6Target, *, config: V6Config | None = None,
               frames: Frames | None = None) -> dict:
    """Returns the output dict documented in 04-MODEL-ARCHITECTURE.md §10."""
```

### 7.2 CLI

```bash
python -m propmodel.cli --input batch.json --as-of-ts 2026-12-05T16:00:00Z \
    --model-version v6 --output v6.json
```

`--as-of-ts` must be **required** for v6 (no silent date fallback). Keep
`--as-of` working for v3/v4/v5.

### 7.3 Training-data row schema

| column | type | note |
|---|---|---|
| `player_id` | str | GSIS |
| `stat` | str | market key |
| `season`, `week` | int | |
| `game_id` | str | |
| `kickoff_utc` | datetime64[UTC] | required |
| `as_of_utc` | datetime64[UTC] | required |
| `team`, `opponent` | str | |
| 39 feature columns | float / int / bool | NaN allowed |
| `_available_at` | json | per-feature timestamps |
| `actual` | float | **target only** |
| `line`, `over_odds`, `under_odds` | float/int | optional; never features in the independent model |

Persist as parquet with `feature_hash` and `code_commit` in the filename
metadata. Reproducibility is a requirement, not a nicety.

---

## 8. Implementation order

| # | Task | Gate before moving on |
|---|---|---|
| 1 | `sources.py`: `nflreadpy` adapters + on-disk cache with `available_at` | All 10 datasets load; cached frames reproducible |
| 2 | `features.py`: the 39-column builder | `tests/test_v6_leakage.py` passes (§10) |
| 3 | `baselines.py`: last3/last5/w8/season/EWMA/line | Matches E1 numbers on 2019–2024 |
| 4 | `evaluate.py`: per-stat metrics, cluster bootstrap, DM test, Brier decomposition | Reproduces DK-line MAE 14.40 ± 0.05 on the V5 row set (E0) |
| 5 | `point.py`: ElasticNet, then LightGBM | E3/E4 results recorded |
| 6 | `quantiles.py`: 7 heads + sort + conformal | 80 % coverage in [0.76, 0.84] |
| 7 | `probabilities.py`: push-aware CDF | Unit tests on integer and half lines |
| 8 | `selection.py`: EV + documented tie-break | EV-equality test passes |
| 9 | `cli.py` integration | `--model-version v6` works; v3/v4/v5 unchanged |
| 10 | Tracker integration | V6 picks lock with `cutoffPolicy="v6-pit"` |
| 11 | Muse handoff generation | `V6-MUSE-BACKTEST.md` produced from `07-MUSE-BACKTEST-SPEC.md` |

**Training windows:** 2016–2021 train · 2022–2023 validate · 2024 validate-II
· **2025 confirm once** · 2026 wk 1–5 secondary confirmation · 2026 wk 6–13
development only.

**Freeze before confirmation:** write `docs/v6/FREEZE.json` with
`{config_hash, feature_hash, code_commit, train_end, calibration_end}`. Then
run the confirmation set once.

---

## 9. Required tests

Create `prop-model/tests/test_v6.py` and `test_v6_leakage.py`.

**Leakage (must mirror the existing V5 discipline):**

1. Changing the target game's stat line leaves the projection byte-identical.
2. Changing a *future* game's stats leaves it unchanged.
3. Changing an *earlier* game's stats **does** change it (proves the test can
   detect change).
4. A same-week Thursday game is included for a Sunday target but the Sunday
   night game is not (the intra-week case).
5. `assert_pregame` raises when a feature's `available_at` is after `as_of`.
6. A feature with no `available_at` is refused, not defaulted.
7. `snap_counts` rows from the target game never enter the feature frame.

**Market / selection:**

8. `EV_over == EV_under` for 200 price pairs (the §5.4 identity).
9. `devig(-110, -110)` returns `(0.5, 0.5)` for every method.
10. `sum(devig(a, b)) == 1` to 1e-9 over the price grid.
11. `additive` and `shin` agree within 5e-3 for two-way markets.
12. `point_blend_mean(m, l, 0) == m` and `(m, l, 1) == l` exactly.
13. Tie in EV returns the documented side, and a 1e-12 perturbation does not
    flip it.
14. No pick is produced without both prices (integrity rule preserved).

**Distribution:**

15. Quantiles are monotone after the sort step (property test over random
    matrices).
16. Conformal coverage on a held-out block is within ±0.03 of nominal for a
    synthetic normal and a synthetic gamma.
17. `p_over + p_under + p_push == 1` to 1e-9 for integer and half lines.
18. `p_push == 0` for half-point lines.

**Reproducibility:**

19. Same inputs and config → identical `feature_hash` and identical
    projections.
20. `config_hash` changes when any feature list or hyperparameter changes.

**Regression (V5 preservation):**

21. `test_v5.py` still passes unchanged.
22. A fixed V5 input file still produces byte-identical V5 output.

---

## 10. Repository verification tasks (do these first — I could not run the suite)

1. **Run the existing suite inside the project venv.** In this research
   environment `python -m pytest tests/test_v5.py -q` fails at collection with
   `ModuleNotFoundError: No module named 'tests.test_v4'` (rootdir/path issue,
   not a code defect). Establish the real baseline count
   (`REPORT_V5.md` claims 376 Python tests, 625 TypeScript) and record it.
2. **Confirm the market-blend direction in code**, then fix the prose in
   `REPORT_V5.md` and `V5-MUSE-BACKTEST.md` where it says "75 % model".
3. **Confirm `market_blend_weight` reaches `point_blend_mean` unmodified**
   (`v5/selection.py:34-36`).
4. **Check `src/lib/propDist.ts`** — `v4/selection.py`'s docstring says the TS
   `selectPickV4` mirrors it. If V6 changes selection semantics, the TS mirror
   must change with it, or the UI and the tracker will disagree.
5. **Verify `REPORT_V5.md`'s numbers are reproducible** from `eval_v5.py`
   before comparing V6 to them.
6. **Check whether `data_pipeline.py` has a Python-3.13 fallback path** that
   already bypasses `nfl_data_py`; extend that rather than adding a second
   network stack.
7. **Inspect `propmodel/tracker.py` settlement** before adding V6 fields; the
   snap-count-based settlement (offensive snaps > 0 with no stat line → actual
   0) must keep working.

---

## 11. Acceptance criteria

V6 is acceptable for evaluation when **all** of these hold:

| # | Criterion | Threshold |
|---|---|---|
| A1 | Leakage tests | All pass, including the three-way change test |
| A2 | Reproducibility | Two runs on the same inputs produce identical `feature_hash` and projections |
| A3 | V5 preservation | `test_v5.py` green; fixed V5 input → byte-identical output |
| A4 | Distribution | 80 % interval coverage in [0.76, 0.84] per stat, out of sample |
| A5 | Point accuracy | Beats V5 on ≥ 3 of 5 stats, paired game-clustered CI excluding 0, **on the validation seasons** |
| A6 | Probability | `ΔLL` vs no-vig market reported with a CI (either sign is a valid result) |
| A7 | Honesty | Every report states n, config count, and the development/confirmation split |
| A8 | Tracker | V6 picks lock with `cutoffPolicy="v6-pit"` and settle correctly |

**V6 is not required to beat the market.** A6 is a measurement, not a target.
A negative result reported honestly is a success; a positive result obtained by
searching the confirmation set is a failure.

---

## 12. Preserving the tracker

- Do **not** change `LOCKED_FIELDS`, `corrections[]`, `annotations[]`, or the
  settlement rules in `propmodel/tracker.py` / `prop-model-tracker.py`.
- V6 picks carry `meta.cutoffPolicy = "v6-pit"`. The existing integrity filter
  treats anything that is not `"schedule-v2"` as `unverified_pre_cutoff_fix`;
  **update that predicate** so `v6-pit` is also treated as verified, and add a
  test. Otherwise every V6 pick will be silently excluded from verified
  performance — which would look like a catastrophic regression.
- Version separation: the pick id already includes the version; extend the API
  and UI filters (`/api/prop-tracker`, the "Verified only" toggle) to include
  `v6` without changing the v3/v4/v5 behaviour.
- Keep the "unverified" path non-destructive: annotate, never delete.
- Settlement must keep using recorded lines, not closing lines, and must keep
  using snap counts to distinguish "played, zero stats" from "did not play".

---

## 13. Generating the Muse handoff

After V6 runs end to end, produce `V6-MUSE-BACKTEST.md` at the repo root by
instantiating `07-MUSE-BACKTEST-SPEC.md`:

1. Fill in the exact CLI invocations for your final presets.
2. List the final `config_hash` values and the frozen `FREEZE.json` contents.
3. Include the feature-ablation preset names you actually created.
4. State which rows are eligible, and that coverage differences must be
   reported separately.
5. Re-state that **2026 weeks 6–13 are development data** and cannot validate
   anything.
6. Include the `v5/calibration.py` CSV export instructions
   (`kickoff, stat, p, won, p_market, week`).
7. Ask Muse for paired, game-clustered intervals on identical rows, and for the
   `MAE(p50)` column alongside `MAE(mean)`.

---

## 14. Documenting limitations (required in the final report)

The V6 report must contain, in its own section:

1. Sample sizes per stat and the exact training/validation/confirmation split.
2. The number of configurations evaluated, and that Holm/Reality-Check
   correction was applied.
3. That 2026 weeks 6–13 are development-informed and excluded from validation.
4. That `participation` 2023+ is not available live.
5. That timestamped depth charts exist only from 2025.
6. That the injury table has no per-row timestamp and the availability policy
   is an approximation.
7. That the closing `spread_line`/`total_line` in `schedules` are not pregame.
8. Any experiment from `05-EXPERIMENT-ROADMAP.md` that **failed**, with its
   numbers.
9. That market-informed variants are benchmarks, not models.
10. That no claim of profitability is made before Muse evaluates it.

---

## 15. Where to read more

| Topic | File |
|---|---|
| Full audit, literature, empirical study | `01-RESEARCH-REPORT.md` |
| Exact dataset fields, URLs, coverage, leakage | `02-DATA-SOURCES.md` |
| Feature formulas and missing-data rules | `03-FEATURE-SPECIFICATION.md` |
| Architecture, schemas, pseudocode | `04-MODEL-ARCHITECTURE.md` |
| Experiment definitions and gates | `05-EXPERIMENT-ROADMAP.md` |
| Independent evaluation spec | `07-MUSE-BACKTEST-SPEC.md` |
| Citations | `08-SOURCES.md` |
| Reproducible script behind the empirical numbers | `study_v6_replication.py` |

**Do not repeat the research.** If something here seems wrong, verify it
against the code or the data and record the discrepancy — but do not re-run the
literature review.
