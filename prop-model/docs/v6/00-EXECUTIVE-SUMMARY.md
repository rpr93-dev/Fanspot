# FanSpot NFL Prop Model V6 — Executive Summary

*Research completed 2026-12-01. Read `01-RESEARCH-REPORT.md` for evidence,
`06-CLAUDE-IMPLEMENTATION-HANDOFF.md` before writing any code,
`07-MUSE-BACKTEST-SPEC.md` before scoring anything.*

---

## 1. The hypothesis under test

The V6 brief proposed that the model needs **better predictive information and a
better forecasting architecture**, not more adjustments to existing formulas.

**Verdict: partly right, and the important part is not the part that was
assumed.**

- **"Needs better information" — supported.** The model has never used snap
  counts, route participation, depth charts, injury designations, or
  play-level personnel, all of which are free from nflverse and carry more
  signal about *opportunity* than anything currently in the feature set.
- **"Needs a better architecture" — weakly supported, and mis-specified.**
  The largest measured problems are **evaluation artefacts**, not modelling
  gaps. Until those are fixed, no architecture change can be shown to help.

That reframing is the single most important output of this research.

## 2. Five findings that change the plan

**F1. The decomposition is not a different model.** With matched windows,
"attempts × yards-per-attempt" is *algebraically identical* to the direct
k-game mean, because `mean(v) × (Σy / Σv) = mean(y)`. Verified on the repo's
own 66,849-row frame: the compound and direct forecasts produce identical
MAE for all five stats (they are the same number, not merely close). Every measured difference between "direct" and
"decomposed" in V3–V5 therefore comes from **window asymmetry and
component-specific adjustments**, not from the functional form. V5's
volume-8 / efficiency-16 split is one such asymmetry; with V5's windows the
attempts share of passing error rises from 0.66 to 0.71, with matched windows
it is 0.66. Do not rebuild a "decomposition architecture"; move the shrinkage.

**F2. MAE was comparing a mean forecast to a median line.** This study measures
the population median/mean ratio directly: rushing 0.840, receiving 0.842,
receptions 0.708, passing yards 1.000. DK prop lines are median-type
(Unabated's practitioner documentation says so explicitly). So an MAE
comparison between a mean projection and a median line is **not a fair
forecast comparison** — MAE is minimised by the median, and the model is
deliberately projecting the mean. This alone can explain most of the
"DK lines beat the model on MAE" result, and it makes the `point_*` blend
family incoherent (it mixes a mean with a median and produces neither).

**F3. The market blend table is backwards, and it is not evidence of model
value.** In `propmodel/v5/market.py::point_blend_mean`, `w` is the **market**
weight: `(1-w)·model + w·line`. The table's bias progression
(−0.46, −0.91, −1.37, −1.82, −2.28) is exactly linear in `w` with
`bias(w) = −0.46 − 1.82w`, and MAE at `w=1` is 14.41 against the DK line's own
14.40. So `point_075` is **75 % market / 25 % model**, and the "improvement" is
straight interpolation toward the line. MAE falls monotonically across the
whole grid: the optimal model weight on this metric is **zero**. A blend that
improves monotonically toward the benchmark is not evidence that the model
adds information — it is evidence that it does not.

**F4. "Select by no-vig market probability" is a degenerate rule, not a
strategy.** For any two-way market, EV evaluated at the de-vigged
probabilities is *identical on both sides*:
`EV_i = p_i·(1/q_i − 1) − p_j = 1/S − 1` where `S = q_o + q_u`. The rule
therefore always ties, and the observed side is decided by floating-point
noise and the `>=` tie-break (which favours over). The difference between this
rule and "shorter-priced side" is **not** evidence of favourite–longshot bias.
It is evidence that one of the two rules was never a rule.

**F5. V5's "error is mostly attempts (68 %), not efficiency (27 %)" does not
replicate.** On the repo frame the attempt share is 0.66 with matched windows
and 0.70 with V5's windows; efficiency is 0.57 and 0.51 respectively, with a
−0.29 covariance term. The two components are **not separable causes**: they
are strongly negatively correlated, and a counterfactual with perfect volume
knowledge still leaves 47 yards of MAE while perfect efficiency knowledge
leaves 50. A decomposition whose shares sum to 1.3 is describing a covariance,
not an attribution.

## 3. Recommended V6 architecture (small, defensible)

1. **Target: the conditional distribution, not the mean.** Per stat, fit
   quantile models (LightGBM `objective="quantile"`, α ∈ {0.1, 0.25, 0.5, 0.75,
   0.9}) on the same feature matrix as the point model, then enforce
   monotonicity by sorting and wrap with **split-conformal** calibration for
   finite-sample coverage. Conformalised quantile regression is the one
   published method here with a guarantee rather than a hope
   (Romano et al. 2019).
2. **Keep the direct point forecast.** It is the incumbent, it is
   competitive with simple baselines, and F1 shows the decomposition is a
   reparameterisation. Add **component features** (projected attempts, target
   share, carry share) rather than replacing the target with a product.
3. **Anchor on team opportunity, as features.** Team plays/game, neutral-situation
   pass rate, `pass_oe`, implied team total, opponent pace — all computable
   from play-by-play, all verified available back to 1999. Do **not** build a
   joint Dirichlet/Monte-Carlo team simulator in V6: the data supports the
   features, not the generative model, and the complexity is not justified.
4. **Add the role/participation block.** Snap share, route participation,
   target share, carry share, depth-chart rank, injury designation,
   vacated-opportunity shares. This is where the missing predictive
   information actually is.
5. **Two reported models, never mixed.** `independent` (never sees a line) and
   `market_informed` (line as an input). Point accuracy is reported for both;
   only the independent model's accuracy is evidence about football.
6. **Calibrate chronologically, per stat, and score against the no-vig
   market.** Primary probability endpoint is **incremental log loss vs no-vig
   market**, not ECE.

## 4. Highest-priority new data sources (all free, all verified this session)

| Source | Verified coverage | Why it matters |
|---|---|---|
| `snap_counts` | 2013–2026 | Role/participation; the biggest non-line gap. Join via `pfr_player_id` → `ff_playerids` |
| `pbp` (`pass_oe`, `epa`, personnel) | 1999–2026 | Team opportunity and efficiency context |
| `injuries` | 2009–2026 | Availability; **no timestamp** — week-level cutoff only |
| `depth_charts` | 2001–2026, but **hourly `dt` only from 2025** | Starter/backup identification |
| `ff_opportunity` | 2009+ | Expected yards/FP: a better efficiency prior than raw YPA |
| `ftn_charting` | 2022–2026 | Play-action, motion, blitzers, catchable balls |
| `pfr_advstats` | 2018–2026 | Pressure, drops, broken tackles, coverage |
| `nextgen_stats` | 2016–2024 | CPOE, aDOT, time to throw (carries `player_gsis_id`) |
| `participation` | 2016–2022 (NGS); 2023+ (FTN, released **post-season**) | Routes run, coverage type |

**Critical dependency note:** `nfl_data_py` was **archived on 2025-09-25** and is
unmaintained. The supported package is **`nflreadpy`** (Polars-based, lifecycle
"experimental"). V6 must not add new `nfl_data_py` calls.

## 5. Highest-priority features

1. Snap share (rolling 4, EB-shrunk) and its 1-week delta.
2. Route participation / routes run (2023+ direct; snap share proxy before).
3. Target share and air-yards share, **with vacated-opportunity adjustment**.
4. Carry share and red-zone/goal-line share.
5. Team plays/game and neutral pass rate (rolling 8, opponent-adjusted).
6. `pass_oe` (rolling 8).
7. Depth-chart rank at position (2025+ timestamped; earlier: weekly).
8. Injury report status, strictly week-cut.
9. Rest days and travel (from `schedules`).
10. Opponent per-opportunity rate allowed, EB-shrunk (already implemented in V4).

## 6. What should **not** be implemented

- A neural network. ~2–15k rows per stat does not support one; nothing in the
  literature shows a benefit at this sample size.
- A full hierarchical Dirichlet team-allocation simulator. Features, yes;
  generative joint model, no.
- CatBoost *and* LightGBM *and* XGBoost. Pick one (LightGBM) plus ElasticNet.
- Unrestricted hyperparameter search on the holdout. It is the fastest way to
  manufacture a false positive.
- Market blending as a *model improvement*. It is a **benchmark**, and F2/F3
  show it can improve MAE while destroying the forecast's meaning.
- Gradient-boosted **residual** models at n ≈ 2.5k decisive rows (V5 already
  rejected this correctly — keep that decision).

## 7. Recommended implementation order

| Step | Work | Gate |
|---|---|---|
| 0 | Freeze V3/V4/V5; add `market_only` and `median_benchmark` rows | No code change to existing versions |
| 1 | Rebuild the evaluation harness: per-stat, clustered, paired, distribution-aware | Reproduces DK-line MAE 14.40 ± 0.05 on the V5 row set |
| 2 | Add the role/participation feature block + point-in-time builder | Leakage tests pass for 3 target games |
| 3 | ElasticNet point model on the new matrix | Beats V5 on ≥ 3 of 5 stats, paired bootstrap |
| 4 | Quantile + conformal distribution | 80 % coverage in [0.76, 0.84] out-of-sample |
| 5 | Probability model vs no-vig market | Incremental log loss < 0 on ≥ 4 of 5 stats |
| 6 | FTN/PFR/NGS feature ablation | Only ship if incremental gain survives Holm correction |

## 8. Major risks

1. **The line may simply be better.** The model has never beaten a no-vig
   market benchmark on Brier or log loss. If Step 5 fails, the honest product
   is "distribution and disagreement detector", not "edge finder".
2. **Holdout contamination.** 2026 weeks 6–13 are spent. With 4 seasons of
   usable stats and a 2025 test season, the effective independent test set is
   ~1 season per stat — enough for one decision, not for a search.
3. **Role data is recent.** Timestamped depth charts start in 2025; FTN
   charting in 2022; participation 2023+ is released after the season. Any
   feature from these blocks has ≤ 4 seasons of history and **must** be
   ablated, not assumed.
4. **Small-sample role cells.** V5's QB mixture was fitted on n = 36. Treat
   every such constant as a hypothesis with a confidence interval, not a
   parameter.

## 9. Honest bottom line

V6 should be expected to improve **distributional accuracy and honesty**, and
**may** improve point accuracy on receiving and rushing via participation
features. Nothing in this research supports an expectation that V6 will beat
the closing line on point accuracy or probability scoring. The measurable
programme is: fix the evaluation, add participation information, model the
distribution properly, and report the result against the market — including
the result "the market wins".
