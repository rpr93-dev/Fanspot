# NFL Prop Model V6: implementation report

*Compiled 2026-12-01.*

- **Research package:** `docs/v6/`. It was written by another agent and is not
  repeated here.
- **Handoff for Muse:** `../V6-MUSE-BACKTEST.md`.
- **Result files:** `docs/v6/results/validate.json`, `confirm.json` and
  `ablate_*.json`, plus `docs/v6/FREEZE.json`.

**No claim of profitability or market-beating skill is made.** No
sportsbook lines exist in this repository; every number below is point or
distribution accuracy against outcomes.

---

## 1. Repository verification (handoff §10) and recorded discrepancies

| Research assumption | Verified result |
|---|---|
| The suite fails to collect (`tests.test_v4`) | **Not reproduced.** In the project venv the baseline is **376 passed**. Their collection error came from their environment. |
| `market_blend_weight` is the market weight | **Confirmed.** `v5/market.py::point_blend_mean = (1−w)·model + w·line`; `v5/selection.py` passes `w` through unmodified. |
| "75 % model" prose in REPORT_V5 / V5-MUSE-BACKTEST | **Not present** in either file. Both already describe `w` as the market share. The phrase came from Muse's external report, so there was nothing to fix in-repo. |
| snap_counts → GSIS null rate ≤ 2 % | The **raw** rate is 33.6 %, caused by offensive linemen and defenders who never appear in `stats_player`. On the QB/RB/WR/TE/FB rows that are modelled, the rate is **0.4 %** with `ff_playerids`, and **0.08 %** after adding `load_players()` as a second id source. The gate is enforced in `sources.snap_counts` on skill positions. |
| Additive ≡ Shin for two-way markets | **Confirmed:** maximum gap 0.00000 over 85 price pairs (`test_additive_vs_shin_two_way`). |
| EV identity at no-vig probabilities | **Confirmed**, including the push term (`test_ev_identity_at_no_vig_probabilities`, ≥ 60 price pairs × 2 push values). |
| depth_charts schema fork at 2025 | **Confirmed.** The 2025 file also carries snapshots through March 2026 (offseason), so filtering on `dt < as_of` is required, and it is applied. |
| `injuries` has no timestamp | **Confirmed.** Both availability policies are implemented (§4). |
| `data_pipeline.py` has a Python-3.13 fallback | Yes: direct nflverse parquet over `requests`. V6 adds `nflreadpy` only inside `propmodel/v6/`; V3–V5 are untouched. |
| E0: reproduce DK-line MAE 14.40 ± 0.05 | **Not possible here.** No DK lines are in the repository. This is left to Muse. |
| E1: baseline numbers on 2019–2024 | Not re-derived from `study_v6_replication.py`. V6 reports its own baseline columns on identical rows. |
| Path `research/v6/07-…` in the request | The file lives at `prop-model/docs/v6/07-MUSE-BACKTEST-SPEC.md`. |

**Leaks the V6 tests caught in my own first implementation** (fixed before
freezing, by bumping `FEATURE_BUILDER_VERSION` to `v6-features-2`):

- **The opponent-factor league rate fell back to the *same* season** when no
  prior season existed. This reached the 2016 rows.
- **The efficiency shrinkage prior used a table-wide league rate,** which
  included future games.

Both now use the **previous season** only. Without one, the opponent factor
is missing and efficiency is unshrunk. Validation was re-run from scratch
after the fix.

## 2. What was built

| Component | File | Status |
|---|---|---|
| nflreadpy adapters + parquet cache: stats, schedules, snaps (GSIS-joined), injuries, depth (dual schema), pbp team/player aggregates | `v6/sources.py` | done; 2016–2026 cached |
| Point-in-time 39-feature builder with `_avail_*` stamps and `assert_pregame` | `v6/features.py` | done |
| Baselines B1–B4 (last3, last5, weighted-8, season mean) | `v6/models.py::add_baselines` | done; B5 EWMA(4) left to Muse |
| ElasticNet / LightGBM point models, per stat | `v6/models.py` | done |
| 7 LightGBM quantile heads, sort repair, split conformal (CQR) | `v6/models.py` | done |
| Push-aware probabilities from the CDF | `v6/models.py::line_probabilities` | done |
| EV selection, documented tie-break, mean and median edge | `v6/selection.py` | done |
| Metrics: per stat, paired cluster bootstrap, DM (cluster-robust), Brier decomposition, ΔLL, Holm | `v6/evaluate.py` | done |
| Public API `project_v6` / batch; CLI `--model-version v6` (requires `--as-of-ts`) | `v6/api.py`, `cli.py` | done |
| Train / validate / freeze / one-shot confirm / ablate | `train_v6.py` | done |
| Muse historical-row scorer (per-row `capture_utc` as-of) | `v6_backtest_rows.py` | done |
| Tracker: `v6Rows`, `cutoffPolicy="v6-pit"` verified, no V6 headlines | `tracker.py`, API, UI | done |
| Market-informed model M5 (line as an input) | — | **not built**: training it needs historical lines, which the repository lacks. It is a Muse-side benchmark. |
| Distribution ablation A9 (quantile + conformal vs V4 parametric) | — | left to Muse; it needs V4 distributions on identical rows |

## 3. Deviations from the research specification (deliberate)

1. **Route participation = snap-share proxy for every row**
   (`route_source_is_proxy = 1`).
   - 2023+ participation is published after the season.
   - Training on it while serving the proxy would create train/serve skew.
   - It is therefore never read; Muse leakage check 6.7 holds by construction.
2. **`opp_rate_allowed_eb`** keeps V4's per-opportunity rate. The pbp EPA
   rebuild is deferred.
3. **Team-context blending** with the previous season for teams with fewer
   than 3 games is not separate. The EWM windows run across the season
   boundary.
4. **The injury table is a final designation without timestamps.** Both
   policies (kickoff − 2 h, Friday 16:00 ET) gate *when* a row may be used;
   neither can recover what an earlier report said.
5. **Pre-2025 weekly depth charts** are assumed public at kickoff − 24 h.
   This is an approximation, documented, and not point-in-time.
6. **No V6 headline picks.** No calibrated probability exists yet.

## 4. Splits, sample sizes and configurations evaluated

**Splits:**

| Role | Period |
|---|---|
| Train | 2016–2021 |
| Conformal calibration | 2022 |
| Point-model choice | 2023 |
| Validation | 2023, 2024 |
| Frozen fit | train 2016–2023, conformal 2024 |
| Confirmation (once) | 2025 |
| Secondary | 2026 weeks 1–5 |

**2026 weeks 6–13 are development-informed** and were never scored.

**Frozen hashes** (`docs/v6/FREEZE.json`):
- config `b865baa6da33`
- features `a5b057ce9895`
- code tree `8fd6f6426a098f95`
- commit `6fed940+dirty`; the V6 code was uncommitted at freeze time, so
  the code-tree hash is the authoritative identifier.

One post-freeze change touched only `features.py`'s target-row handling, for
the backtest scorer. The training feature table was verified byte-identical
afterwards (60,949 × 51).

**Configurations evaluated:**
- 2 per stat: ElasticNet vs LightGBM, chosen on 2023.
- No hyperparameter search; the handoff §6 starting values were used.
- 6 ablations on validation seasons only.
- No configuration was ever scored on 2025 more than once.

**Rows per stat** (eligible; 2016–2023 train / 2024 cal / 2025 confirmation):

| stat | rows |
|---|---|
| passing yards and attempts | 3818 / 533 / 535 |
| rushing yards and carries | 4971 / 654 / 661 |
| receiving yards, receptions, targets | 17855 / 2325 / 2235 |

## 5. Results

### 5.1 Versus simple baselines (V6 mean minus baseline; paired, game-clustered 95 % CI)

V6 beats weighted-8 and season-mean on every stat in every scored period,
with CIs excluding 0. Exceptions: rushing 2024 vs weighted-8 [−1.36, +0.52],
rushing 2025 [−2.05, +0.05], and carries 2024 (borderline).

2025 confirmation, ΔMAE vs weighted-8:

| stat | ΔMAE | 95 % CI |
|---|---|---|
| passing yards | −5.22 | [−7.57, −2.62] |
| receiving yards | −0.78 | [−1.09, −0.48] |
| receptions | −0.08 | [−0.10, −0.06] |
| passing attempts | −0.94 | [−1.37, −0.53] |
| targets | −0.12 | [−0.14, −0.09] |
| carries | −0.42 | [−0.55, −0.28] |

### 5.2 Versus V5 on identical rows (acceptance criterion A5)

These are V5's own walk-forward rows (n ≈ 180–192 per stat-season); V6 is
scored on exactly those rows.

- V6's point estimate is better in 9 of 10 validation stat-years and in 5 of
  5 stats in 2025.
- **After Holm correction, nothing is significant in validation**; minimum
  adjusted p = 0.106 (receptions and passing attempts, 2024).
- In the 2025 confirmation, **only receptions** survives (DM p = 0.008,
  Holm-adjusted 0.04).

**A5 (beat V5 on ≥ 3 of 5 stats with CIs excluding 0 on validation) is NOT
met.** The samples have little power. A null result is not a win.

### 5.3 Distribution (A4: 80 % coverage within [0.76, 0.84] out of sample)

| period | 80 % coverage | failures |
|---|---|---|
| 2023 | 0.78–0.85 | rushing 0.85 |
| 2024 | 0.78–0.82 | none |
| 2025 | 0.80–0.82 | carries 0.87 |
| 2026 weeks 1–5 | 0.77–0.85 | carries 0.85 |

**A4 holds for 26 of 28 stat-periods.** The 50 % intervals are consistently
slightly narrow (0.44–0.50). Only the central 80 % interval is conformalized.

### 5.4 Known defect

**The passing-yards mean is biased high:** +6.9 (2023), +5.2 (2024),
**+12.7 (2025)**, while the p50 MAE is similar. Consistent with
research finding F2, the mean absorbs early-exit and benching tails. Use
`p50` for point comparisons and median-type lines. Muse should report both.

**`target_share_vacated_adj` is inert in the frozen models (found 2026-12).**
It sums the share of Out players over the game's own rows, where an Out player
never appears, so it equals plain target share in 99.99 % of rows. The fix is
implemented as `V6Config.vacated_source = "injury_report"` and is off by
default: retrained on validation it removes the under-projection on affected
receiving rows (bias +1.02 → +0.05 yards) but changes MAE by about 0.1 %, which
does not justify re-freezing. Numbers and the switch-on procedure are in
`docs/EDGE_RESEARCH_2026-12.md`.

### 5.5 Ablations (validation 2023–24; positive Δ = the block helped; uncorrected CIs)

| ablation | finding |
|---|---|
| **A1 participation block** | Helps: rushing ΔMAE +0.57 [+0.23, +0.91], passing attempts +0.25 [+0.11, +0.40], receptions +0.012 [+0.006, +0.019]; CRPS improves for passing yards, rushing, receptions and attempts. **The one block with clear evidence.** |
| A2 snap share only | Small gains: receiving +0.05 [+0.00, +0.10], receptions +0.007; rushing borderline. |
| A4 vacancy adjustment | No effect (≈ 0 on every stat). |
| **A5 team block** | **No help; hurts receiving** (−0.05 [−0.10, −0.01]). A candidate to drop in V7. |
| A6 opponent | No effect (receptions +0.002). |
| **A7 injury features** | **No help; removing them improves passing attempts** (−0.06 [−0.13, −0.00]). |

### 5.6 Failed or null experiments (mandatory T8)

| item | result |
|---|---|
| A5 acceptance vs V5 | not met (above) |
| A4 coverage | rushing 2023 (0.85) and carries 2025 (0.87) out of range |
| Team-opportunity, vacancy, opponent and injury blocks | no measurable value (§5.5) |
| LightGBM vs ElasticNet | indistinguishable (2023 MAE gaps ≤ 0.8 %); ElasticNet chosen for 5 of 7 stats |
| Passing-mean bias | §5.4 |

## 6. Limitations (handoff §14)

1. **Sample sizes and splits:** see §4.
2. **Configurations and correction:** 14 point configurations plus 6
   ablations. Holm is applied within each stat family for the V5
   comparisons. Ablation CIs are uncorrected. White's Reality Check was not
   computed.
3. **Development data:** 2026 weeks 6–13 are development-informed and
   excluded.
4. **Participation:** 2023+ participation is not available live; V6 never
   reads it (proxy only).
5. **Depth charts:** timestamped charts exist only from 2025. Earlier
   charts are week-level approximations.
6. **Injuries:** the table has no per-row timestamp; both policies are
   approximations.
7. **Closing lines:** `spread_line` and `total_line` in `schedules` are
   closing lines. V6's independent model does not use them.
8. **Failed experiments:** see §5.6.
9. **Market-informed variants** are benchmarks, not models. M5 was not
   built (no historical lines).
10. **No profitability claim** is made before Muse evaluates V6 at real
    lines. ΔLL vs the no-vig market (A6) could not be measured here.

## 7. Running V6

```bash
cd prop-model && .venv/Scripts/pip install -r requirements.txt   # adds nflreadpy, polars, scikit-learn, lightgbm
.venv/Scripts/python train_v6.py validate && .venv/Scripts/python train_v6.py freeze    # rebuild artifacts (deterministic)
.venv/Scripts/python -m propmodel.cli --input batch.json --model-version v6 --as-of-ts 2026-12-05T16:00:00Z --output v6.json
.venv/Scripts/python v6_backtest_rows.py --input muse_rows.csv --output v6_scored.csv
.venv/Scripts/python train_v6.py ablate --preset A1_no_participation
```

**Batch row fields:** `{player | player_id, stat, team, opponent,
kickoff_utc, line?, over_odds?, under_odds?}`.

**Not the production default:** V6 is excluded from `--model-version all`
and from the site panel. The production server's deploy does not install
the Python V6 dependencies, so V6 must be enabled deliberately.

**Tests:**
- Python: **406 passed**. New: `test_v6.py` (22), `test_v6_leakage.py`
  (7), `test_v5_preservation.py` (1, byte-identical to commit 6fed940).
- TypeScript: **626 passed**.
