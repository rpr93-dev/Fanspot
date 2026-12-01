# FanSpot NFL Prop Model V6 — Research Report

*Compiled 2026-12-01. Companion files: `02-DATA-SOURCES.md`, `03-FEATURE-SPECIFICATION.md`,
`04-MODEL-ARCHITECTURE.md`, `05-EXPERIMENT-ROADMAP.md`,
`06-CLAUDE-IMPLEMENTATION-HANDOFF.md`, `07-MUSE-BACKTEST-SPEC.md`, `08-SOURCES.md`.

Evidence is labelled throughout:

- **[P]** peer-reviewed / published.
- **[D]** verified in a dataset or repository this session (command shown).
- **[E]** original empirical result computed for this report.
- **[R]** engineering recommendation (judgement, not evidence).
- **[H]** untested hypothesis.

---

# 1. Audit of the V5 backtest

## 1.1 The "market blend" direction — resolved

**Finding.** `point_075` is **75 % market / 25 % model**. The report's prose
("75 % model and 25 % market") is wrong, and so is the framing of the result.

**Code evidence [D].** `propmodel/v5/market.py`:

```python
def point_blend_mean(model_mean: float, line: float, weight: float) -> float:
    w = min(max(weight, 0.0), 1.0)
    return (1 - w) * model_mean + w * float(line)
```

`propmodel/v5/selection.py:36` passes `cfg.market_blend_weight` directly as
`w`; `presets/v5/market_point_075.json` sets `"market_blend_weight": 0.75`;
`presets/v5/INDEX.json` documents "1.0 = market-only benchmark". There is no
ambiguity in the implementation. The prose is the only defect.

**Mathematical confirmation [E].** The bias column is an exact affine function
of `w`:

```
bias(w) = (1 − w)·bias_model + w·bias_line          (identity, since bias is linear)
        = (1 − w)(−0.46) + w(−2.28)
        = −0.46 − 1.82 w
```

| w | predicted bias | reported bias |
|---:|---:|---:|
| 0.00 | −0.46 | −0.46 |
| 0.25 | −0.915 | −0.91 |
| 0.50 | −1.37 | −1.37 |
| 0.75 | −1.825 | −1.82 |
| 1.00 | −2.28 | −2.28 |

The fit is exact to rounding. Independently, MAE at `w = 1` is 14.41 against
the DK line's own MAE of 14.40 — a 0.01 difference consistent with one or two
rows dropping out of the blend path. Under the "75 % model" reading, `w = 1`
would be the pure model, whose MAE is 15.65. The numbers are only coherent
with `w` = market share.

## 1.2 Why the blend result is not evidence of model value

Two separate defects, both fatal to the stated conclusion.

**(a) Monotone improvement toward the benchmark means zero optimal model
weight.** MAE is 15.65 → 15.16 → 14.80 → 14.55 → 14.41 as `w` goes 0 → 1. A
convex combination `(1−w)f + w·g` that improves *monotonically* all the way to
`g` has its optimum at `w = 1`. There is no interior minimum, therefore no
weight at which the model contributes. The correct reading is "the market is a
better point forecast than the model on this criterion", which is exactly the
reading V5 tried to avoid.

**(b) The criterion is misaligned with the forecast's target.** MAE is
minimised by the **median**. FanSpot's projection is a **mean**
(`V4Result.projection` is `D.mean_of(dist)`, and the whole compound-variance
machinery is built around `Var(Y)`). DK prop lines are **median-type** — the
practitioner literature is explicit that books set the number at the outcome
with 50/50 probability, not at the mean, precisely because the outcome
distribution has a floor at zero [D, Unabated 2026, `08-SOURCES.md` §D1].

This study measures the gap directly on the repo frame [E]:

| stat | mean | median/mean | implied line bias if the line is the median |
|---|---:|---:|---:|
| passing_yards | 221.0 | 1.000 | 0.0 |
| rushing_yards | 53.6 | 0.840 | −8.6 yds |
| receiving_yards | 47.5 | 0.842 | −7.5 yds |
| receptions | 2.83 | 0.708 | −0.83 rec |
| passing_tds | 1.39 | 0.719 | −0.39 TD |

So for rushing, a perfectly set median line is ~8.6 yards below the mean
outcome **by construction**. Any mean-projecting model loses ~8.6 yards of
bias against that line, and MAE will prefer the line whenever the model's
median is no better than the line's. The reported bias at `w = 1` was −2.28
pooled, i.e. the lines in Muse's sample sat about 2.3 units below realised
means — the same sign and comparable magnitude to the median/mean gap
expected from these ratios.

**Consequence for V6.** (i) Report MAE against the model's `p50`, separately
from the mean, whenever comparing to a book line. (ii) Never present a
mean/median blend as a "projection". (iii) Prefer proper scoring rules
(CRPS, log score of the full distribution) over MAE for distributional
comparison. MAE is admissible only for like-for-like statistics.

## 1.3 "Market EV selection" vs "shorter-priced side"

### The mathematical result

Let the two raw implied probabilities be `q_o, q_u` with `S = q_o + q_u = 1 + m`,
and let a method produce `p_i = q_i / S`. American odds are converted as
`payout_i = 1/q_i − 1`.

```
EV_i = p_i · payout_i − p_j
     = (q_i/S)(1/q_i − 1) − q_j/S
     = 1/S − (q_i + q_j)/S
     = 1/S − 1
     = −m/S
```

**`EV_i` is the same on both sides, for every two-way market, for every price.**
With a push probability `π` refunded, the same algebra gives
`EV_i = (1−π)/S + π − 1`, again identical on both sides.

Therefore "select the side with the higher no-vig market probability" is not a
selection rule at all: it is a rule that always evaluates to a tie, resolved by
whatever the implementation does next. In `propmodel/v5/selection.py` that
next step is:

```python
side = "over" if ev_o >= ev_u else "under"        # over wins every tie
```

With `ev_o` and `ev_u` both equal to `−m/S` up to float noise, the side is
decided by the last bit of a subtraction. That is not a strategy, and its
historical record tells you nothing about favourite–longshot bias.

### Worked examples

**Example 1 — symmetric market.** Over −110, under −110.
`q_o = q_u = 100/210 = 0.476190…`? No: `payout = 100/110 = 0.909091`, so
`q = 1/(1+0.909091) = 0.523810`, `S = 1.047619`, `m = 4.7619 %`.

| side | p (no-vig) | payout | EV |
|---|---:|---:|---:|
| over | 0.500000 | 0.909091 | −0.045455 |
| under | 0.500000 | 0.909091 | −0.045455 |

`1/S − 1 = 0.954545 − 1 = −0.045455`. Both sides identical; the tie-break
returns **over** on 100 % of such markets.

**Example 2 — a real favourite.** Over −150, under +130.
`q_o = 0.600000`, `q_u = 100/230 = 0.434783`, `S = 1.034783`.

| side | p (no-vig) | payout | EV (direct) | EV (`1/S − 1`) |
|---|---:|---:|---:|---:|
| over | 0.579832 | 0.666667 | −0.033613 | −0.033613 |
| under | 0.420168 | 1.300000 | −0.033613 | −0.033613 |

Identical to 6 dp. The favourite is **not** the higher-EV side; both are
equally bad, and both are the same badness. What differs between the two rules
is the *side chosen* (favourite vs the tie-break side), not the EV.

**Example 3 — what a real rule looks like.** Selection must use a probability
the market does not already contain. With a model probability `p̂_o`:

```
EV_o = p̂_o(1−π)·payout_o − (1 − p̂_o(1−π) − π)
```

Now the two sides differ, and the comparison is a genuine test of the model.
A "select the shorter-priced side" rule is a *market-agnostic heuristic*
(bet favourites); a "select max model EV" rule is a *model test*. Comparing
the two measures the heuristic, not the model.

### Is the observed behaviour favourite–longshot bias?

**No, not from this evidence.** The published FLB literature finds bias in
multi-outcome markets and, in two-outcome US markets, a *reverse* bias in some
sports and a forward bias in others; the review by Angelini & De Angelis
(*Risks* 2021) concludes that both biases appear in the population and that
two-outcome markets "often produce favorite bias" [P]. A two-sided NFL prop is
a two-outcome market, so the prior is favourite bias — but demonstrating it
requires *outcome* data by price bucket with clustered intervals, not a
comparison of two selection rules one of which is degenerate.

### Alternative de-vig methods — and a trap in V5

Multiplicative, additive, power and Shin are implemented in
`propmodel/v5/market.py`. Verified independently [P]:

- **Clarke, Kovalchik & Ingram (2017)**, *American Journal of Sports Science*
  5(6):45–49, show the **power** method "universally outperforms the
  multiplicative method and outperforms or is comparable to the Shin method",
  and state that **Shin and additive are equivalent for two-competitor
  markets**. That is directly relevant here: for two-way NFL props, V5's
  `shin` and `additive` presets are not independent experiments.
- **Štrumbelj (2014)**, *IJF* 30(4):934–943, finds Shin-derived probabilities
  are more accurate than basic normalisation, and that the advantage shrinks
  as market size grows [P].
- Any de-vig is a **benchmark construction**, not a truth. V5's own docstring
  says this correctly.

**Recommendation [R].** Keep `multiplicative` and `power` as the two
meaningful benchmarks; report `additive`/`shin` once as a sensitivity check and
document that they coincide. Do not run 4 × 5 blend experiments.

### Recommended unit tests (all cheap, all deterministic)

1. `devig(-110, -110, m)` returns `(0.5, 0.5)` for every method, to 1e-12.
2. `abs(sum(devig(a, b, m)) - 1) < 1e-9` over a grid of 200 price pairs
   including ±100, −10000, +5000, and asymmetric pairs.
3. **EV equality property:** for 200 price pairs,
   `abs(ev(o, p_o) - ev(u, p_u)) < 1e-12` where `p` is the de-vigged pair.
   This is the regression test for the §1.3 identity.
4. `devig` is monotone: `q_o > q_u ⇒ p_o > p_u` for every method.
5. `additive` and `shin` agree within 5e-3 for two-way markets with `m < 0.08`.
6. **Tie-break determinism:** with `p_model = p_market`, selection is
   documented (not accidental) — assert the chosen side and assert that a
   1e-12 perturbation does not flip it.
7. `point_blend_mean(m, l, 0) == m` and `point_blend_mean(m, l, 1) == l`
   exactly (bit-for-bit), and the blend is monotone in `w`.

## 1.4 Passing error attribution

V5 compared "attempts MAE" to "yards-per-attempt MAE". Those are different
units and cannot be compared. V5's log-error variance decomposition was the
better attempt, but it has three problems:

1. **It is window-dependent, not statistic-dependent.** V5 uses volume 8 games
   / efficiency 16 games. That asymmetry alone moves the attribution. [E] With
   matched 4-game windows the attempt share is **0.66**; with V5's windows it
   is **0.71**. The reported 0.68 is not a property of passing, it is a
   property of the window choice.
2. **Log-ratios drop zero-yard games** and are undefined for `y = 0`; passing
   yards are almost never zero, but the same method applied to rushing or
   receiving silently deletes exactly the hard cases.
3. **Variance shares from a sum do not sum to 1** unless every covariance term
   is reported, and V5 reported only the "2·cov" of the two *main* terms.

**Unit-consistent alternative [E].** With `ŷ = â·ê` and `y = a·e`:

```
ŷ − y = (â − a)·e          volume effect  (with realised efficiency)
      + a·(ê − e)          efficiency effect (with realised volume)
      + (â − a)(ê − e)     interaction
```

Both counterfactual terms are in **yards**, so they are directly comparable:

| decomposition | n | MAE | MAE if efficiency were perfect | MAE if volume were perfect |
|---|---:|---:|---:|---:|
| 4-game matched windows | 1,215 | 63.09 | 49.91 | 47.09 |
| V5 windows (vol 8 / eff 16) | 374 | 61.17 | 49.55 | 43.09 |

Variance shares (matched): attempts 0.664, efficiency 0.567, interaction 0.055,
**sum of covariance terms −0.286**. The two effects are strongly negatively
correlated: the model over-predicts volume in exactly the games where it
under-predicts efficiency, which is what a "volume × efficiency" product does
when both are estimated from the same noisy sample.

**Interpretation.** "Attempts cause two-thirds, efficiency one-third" is not
supportable. A defensible statement is: *neither component dominates; a
forecast with perfect volume knowledge still carries ~47 yards of MAE, and one
with perfect efficiency knowledge ~50.* Attribution to a single cause is not
identified from this design.

## 1.5 Statistical validity

### Multiple testing

The repository ships 40 presets (`presets/v5/INDEX.json`), of which ~15 are
blend/de-vig variants and ~12 are gate/EV thresholds. At α = 0.05, ~2 of 40
null configurations will "win" by chance. The Bonferroni threshold is
0.00125; Holm is slightly more powerful. The V5 report correctly refuses to
pick a threshold on the holdout, but does not correct the *width* of any
interval for the search.

**Procedure [R].** Pre-register one primary endpoint per stat (MAE for point,
CRPS for distribution, incremental log loss for probability). Count every
configuration evaluated, including abandoned ones. Report Holm-adjusted
p-values for the secondary family. For the "does the model beat the market"
question, use White's Reality Check (2000) or Hansen's SPA (2005) over the
full configuration set — both are designed for exactly this data-snooping
problem [P].

### Correlated observations

Player-games within a game share the same weather, opponent, game script and
quarterback; a quarterback's passing over and his receiver's receiving over
are not independent events. V4's `select_headlines` already encodes this
insight (`_FAMILY` de-duplication) but the evaluation does not: V5's
intervals are two-way clustered (player and game-week) in `REPORT_honest`,
which is correct in spirit. Cluster counts matter: with 32 teams × 18 weeks,
the game cluster count is ~570, adequate; the *team-week* cluster count is
~570 too; the player cluster count for passing is ~100 QB-seasons, which is
thin.

**Recommendation [R].** Cluster by **game** (primary) and **player**
(secondary), report the wider interval, and use the wild cluster bootstrap
when the number of clusters is below ~50 (MacKinnon & Webb 2017 [P]).

### Paired comparisons

Every model comparison must be on **identical rows**. V5's harness does this
for V4/V5 equivalence; it must also be enforced when a model abstains
(`INSUFFICIENT_HISTORY`, `AVAILABILITY_OUT`). Report coverage separately and
report the comparison on the intersection; a model that abstains from the hard
rows looks better on the easy ones.

**Test [R].** Diebold–Mariano (1995) on per-row loss differentials, with a
cluster-robust variance; Giacomini–White (2006) for conditional ability
[P]. Both reduce to "is the mean loss differential distinguishable from zero
once serial and cross-sectional correlation are handled".

### Calibration vs discrimination

A model can be perfectly calibrated and useless: predicting the base rate for
every player is calibrated. The Brier score decomposes (Murphy 1973 [P]) into
reliability, resolution and uncertainty:

```
Brier = REL − RES + UNC
```

V5's calibration result reduced ECE from 0.0805 to 0.0034 but did not improve
Brier relative to the market. That is the signature of a change in **REL only**:
the map learned the base rate and removed the overconfidence, but added no
**RES** (no ability to separate winners from losers). Reporting ECE alone hides
this; reporting Brier and its decomposition makes it explicit.

Also note ECE is not a proper scoring rule and is biased with finite samples
(Kumar et al. 2019 show ECE underestimates true calibration error and can be
gamed by binning) [P]. Use Brier/log loss as primary, ECE as diagnostic.

### Selection bias and holdout contamination

- **2026 weeks 6–13 are spent.** The V5 default (statistical gates off) was
  chosen after seeing them. Any V6 result on those weeks is a fitted quantity.
- **The 2026 weeks 1–5 "forward" sample in `REPORT_honest.md` was used to
  write that report.** It is no longer forward.
- The only genuinely untouched data in the repo is 2025 (used as a "check"
  season by V5, so partially informed) and 2026 weeks 14+ (not yet played at
  the time of writing).

**Recommendation [R].** Designate **2025 as the confirmation season** and
**2026 weeks 1–5 as a secondary confirmation**, freeze the configuration before
looking, and treat everything else as development.

### Pooled MAE

`REPORT_honest.md`'s "pooled 21.63" is the **unweighted mean of five stat-level
MAEs** (73.57, 16.26, 17.32, 1.37, 0.38 → unweighted mean 21.78, so 21.63 is
either computed on slightly different per-stat values or weighted differently;
the point is unaffected). That statistic gives a reception (MAE 1.37) the same
weight as a passing yard (MAE 73.57). It is not a measure of anything. Any pooled number
must be either (a) a per-stat vector, or (b) a *standardised* loss
(`MAE / sd(actual)` or `MAE / MAE_baseline`) with the standardisation stated.
V5's headline table (15.65 vs 14.40) is pooled in the same uninterpretable way.

## 1.6 Which V5 findings survive

| V5 claim | Status after this audit |
|---|---|
| Leakage from synthetic gamedays; fixed and test-covered | **Reliable.** Code-level fix in `schedule.py`, with 9 targeted tests. |
| Calibration improves reliability but not market-relative performance | **Reliable, and stronger than stated** — it is evidence of no added resolution. |
| Logistic residual models find little incremental signal | **Reliable** at n ≈ 2.5k; a GBDT would be worse, not better. |
| QB role mixture removes a real bias | **Promising, underpowered** (n = 36 for fitting; CIs span 0). Keep as a hypothesis. |
| Passing error is mostly attempts (68 %) | **Not replicated** (§1.4). |
| Market blend "promising" | **Rejected as evidence** (§1.2). |
| Rushing edge is side selection on a skewed distribution, not better projections | **Plausible and now supported by shape evidence** (§4.4): residual skew 0.58 even after conditioning. |
| Gates fail to help | **Reliable for V4's gate set**, but confounded with the leakage fix. |

---

# 2. Literature review: forecasting individual NFL player statistics

## 2.1 What the published record actually contains

The academic literature on *player-stat* forecasting is thin compared with
team-level or in-game modelling. The strongest peer-reviewed work is about
**valuation**, not **forecasting**:

- **Yurko, Ventura & Horowitz (2019)**, "nflWAR: a reproducible method for
  offensive player evaluation in American football", *JQAS* 15(1) [P]. Their
  pipeline is the closest published analogue to what V6 needs: multinomial
  logistic expected points per play → GAM win probability → **multilevel
  model** to isolate player contributions → **resampling designed for
  football** to quantify uncertainty. Two transferable lessons: (i) partial
  pooling across players is the right default when per-player samples are
  small; (ii) uncertainty must be resampled at the *game* level, because plays
  within a game are not exchangeable.
- **Yurko et al. (2020)**, "Going deep: models for continuous-time within-play
  valuation … with tracking data", *JQAS* 16(2):163–182 [P]. Shows what
  tracking data buys; also shows the data cost. Not applicable to V6.
- **Lock & Nettleton (2014)**, "Using random forests to estimate win
  probability before each play of an NFL game", *JQAS* 10(2):197–205 [P].
  Evidence that tree ensembles are competitive for **probability** estimation
  in football with tens of thousands of play rows — a scale argument for
  GBDT being reasonable at the play level, *not* at the 2–15k player-game
  level.

Peer-reviewed work on *weekly player projections* is essentially absent. The
honest statement is that the applied literature (PFF, SumerSports, 4for4,
Sharp Football, Unabated) is where the empirical regularities live, and it is
not peer-reviewed. Treat it as [D]-class evidence about **regularities**, not
as validated methodology.

## 2.2 Regularities with converging evidence

**R1. Opportunity persists; efficiency reverts.** This is the most robust
finding across sources and is measurable directly:

- 4for4's year-over-year correlations for WRs: targets/game 0.66–0.70,
  yards/target **0.22**, TD rate 0.12 [D, not peer-reviewed].
- Sharp Football: WR targets/game R² 0.59 vs yards/route 0.22 [D].
- SumerSports: target share year-over-year ≈ 0.70 since 2021 [D].
- PFF: target share explains 41 % of next-week target-share variance, which
  they describe as unusually high for football [D].
- This report's own replication [E]: see §4.2.

**R2. Categorical shape matters more than the point estimate.** Touchdowns
and receptions are lumpy; passing yards are nearly symmetric. Measured in §4.4.

**R3. The market is a strong benchmark, and MAE against a median line is a
biased comparison.** [P for the mean/median distinction as practised; see
§1.2.]

**R4. Prop markets are less efficient than sides/totals — but that is not the
same as beatable.** Practitioner sources are consistent: props have low
limits, few market-making books, and thin sharp money, so "closing line value"
is a much weaker signal there than on sides [D, Unabated]. This is the
strongest *a priori* case for a prop model; it is also why the model must be
scored against a **no-vig** benchmark rather than against "did we win".

## 2.3 Method families and their fit to this problem

| Family | Evidence | Fit for V6 |
|---|---|---|
| Recency-weighted mean + EB shrinkage | Incumbent (V3–V5) | **Keep as baseline.** It is hard to beat at n≈2k/stat and it is the honest null. |
| Opportunity × efficiency decomposition | Standard in practice | **Reparameterisation, not a model** (§3.1). Keep the features, not the architecture. |
| Regularised linear (ElasticNet) | Standard | **Primary point model.** Interpretable, stable at this n. |
| Gradient boosting (LightGBM) | Strong tabular evidence; Lock & Nettleton for football probabilities | **Primary distribution model** via quantile objective. Keep depth ≤ 4. |
| Quantile regression + conformal | Romano et al. 2019 [P] | **Recommended** for intervals with a coverage guarantee. |
| Distributional regression (NGBoost, GAMLSS) | Duan et al. 2020 [P]; Rigby & Stasinopoulos 2005 [P] | Attractive but heavier; a per-stat parametric family (gamma/NB) already exists in V4. |
| Hierarchical / multilevel | Yurko et al. 2019 [P] | **Yes, in the cheap form**: EB/partial pooling, not a full Bayesian sampler. |
| Neural networks | No evidence at this n | **No.** |
| Joint team–player generative (Dirichlet) | Compositional-data theory exists (Aitchison 1982 [P]) | **No for V6.** Feature-level team context instead. |

## 2.4 What is genuinely uncertain

- Whether **role/participation** features add point accuracy or only reduce
  tail risk. [H] — testable in E3.
- Whether **vacated opportunity** can be estimated pregame better than "last
  game's share plus a bump". [H]
- Whether **weather** adds anything beyond the market total. [H]
- Whether the **QB role mixture** generalises. [H]

---

# 3. Direct vs decomposed forecasting

## 3.1 The identity that dissolves the debate

Let `â = mean(a_{t-k..t-1})` and `ê = Σy / Σa` over the same window. Then

```
ŷ = â · ê = mean(a) · (Σy / Σa)
          = mean(a) · (k·mean(y)) / (k·mean(a))
          = mean(y)
```

**The "decomposed" forecast is exactly the direct k-game mean whenever the two
components use the same window and no component-specific adjustment.** [E]
Verified numerically on the repo frame: `mae_both` equals `mae_direct_k` to
two decimals for all five stats (65.57/65.57, 27.25/27.25, 27.95/27.95,
1.51/1.51, 7.25/7.25) and the R² values are identical.

Every difference in V4/V5 therefore comes from:

1. **Window asymmetry** (volume 8 games, efficiency 16 games) — the dominant
   source;
2. **Component-specific shrinkage** (EB only on efficiency);
3. **Component-specific adjustment** (opponent on efficiency only, game script
   on volume only);
4. **Non-linearity** introduced by adjustments applied after the product
   (`clamp`, `role_factor`).

This has a direct consequence for V6: **the direct-vs-decomposed experiment is
only interesting as an experiment about where the shrinkage goes.** Framing it
as a choice of architecture is a category error, and V3–V5's repeated
re-litigation of it produced no information.

## 3.2 Error propagation and conditional expectation

Even with different windows, the product is not an unbiased estimate of
`E[Y]`:

```
E[Y] = E[N]·E[e] + Cov(N, e)
```

so `E[N]·E[e]` omits the covariance term. In this data the volume and
efficiency estimates are **negatively correlated** (correlation of `v̂` and `ê`
in the one-step experiment: passing 0.44, rushing 0.68, receiving 0.67,
receptions 0.80 — these are correlations of the *forecasts*, i.e. of persistent
player quality, not of the errors). The relevant quantity is the covariance of
the **errors**, which is what produced the −0.29 covariance share in §1.4. A
model that multiplies two noisy estimates inherits that negative covariance and
under-disperses the implied distribution relative to the true one unless the
variance formula carries the covariance term. V4's compound variance
(`Var(Y) = E[N]g₂ + Var(N)e² + E[N]²Var(ê)`) omits `2·E[e]·Cov(N, ê)`.

**Recommendation [R]:** in V6, do not estimate the distribution from the
product. Estimate it **directly** (quantile regression) or add the covariance
term explicitly. The direct route is simpler and is what the data supports.

## 3.3 Received recommendation

**Point forecast:** direct, with component features.
**Distribution:** direct quantile model on the same features.
**Decomposition:** retained only as (a) a feature generator (`â`, `ê` as
separate columns) and (b) a diagnostic to attribute error, never as the
production point estimate.

---

# 4. Evidence from the repo's own data

Method: the cached weekly frame `prop-model/cache/5db0d5f7aa7a296515f128f9.pkl`
(66,849 regular-season player-weeks, 2023–2026), one-step-ahead walk-forward,
identical rows for every candidate, expanding season-to-date mean as the
baseline. Script: `docs/v6/study_v6_replication.py`. All numbers below are [E].

Sample sizes (player-games meeting a minimum involvement):

| population | rows |
|---|---:|
| QB, ≥ 10 attempts | 2,063 |
| RB/FB, ≥ 5 carries | 3,213 |
| WR/TE, ≥ 3 targets | 7,382 |
| any skill player, ≥ 1 target (receptions) | 15,715 |

## 4.1 Recent-form forecasts lose to a season-to-date mean

One-step-ahead, last-3-games information:

| stat | MAE direct-3 (= compound) | MAE expanding season mean | R² vs expanding | sd(y) | mean(y) |
|---|---:|---:|---:|---:|---:|
| passing_yards | 65.57 | **59.84** | −0.174 | 75.4 | 230.6 |
| rushing_yards | 27.25 | **26.28** | −0.069 | 36.2 | 57.8 |
| receiving_yards | 27.95 | **25.84** | −0.173 | 35.8 | 51.4 |
| receptions | 1.51 | **1.46** | −0.096 | 2.29 | 2.88 |
| passing_attempts | 7.25 | **6.67** | −0.150 | 8.32 | 31.9 |

Recent-form-only forecasts are **worse than the player's season average in
every stat**, by 2–10 %. This is consistent with V3–V5 never beating the
weighted-8 baseline, and it is a warning about `volume_halflife = 4.0` and
`efficiency_halflife = 10.0`: the recency weighting is aggressive relative to
what the data supports at these sample sizes. It does **not** prove a longer
half-life is better (the season mean is a different estimator, not a tuned
half-life) — it makes "half-life" a first-class hyperparameter for E2 rather
than a design prior.

**Caveat, stated plainly:** the expanding mean uses more games, so this is
partly a bias–variance comparison rather than a recency comparison. The
correct follow-up is a half-life sweep on identical rows; that is E2.

## 4.2 Is opportunity more predictable than efficiency?

One-step R² of three candidates, all using the same rows and the same
expanding-mean baseline:

| stat | volume only (`v̂·ē`) | efficiency only (`v̄·ê`) | both | baseline |
|---|---:|---:|---:|---:|
| passing_yards | −0.119 | −0.119 | −0.174 | 59.84 MAE |
| rushing_yards | −0.001 | −0.049 | −0.069 | 26.28 MAE |
| receiving_yards | −0.061 | −0.137 | −0.173 | 25.84 MAE |
| receptions | −0.053 | −0.054 | −0.096 | 1.46 MAE |

Reading: **volume-only is never worse than efficiency-only** and is clearly
better for rushing and receiving. So "opportunity is more predictable than
efficiency" is directionally supported — but the effect is smaller than the
practitioner literature implies, and **no recent-form candidate beats the
season mean**. Both statements are true and both matter: the *ordering* of
information value is as expected, the *absolute* value of recent form is
weaker than assumed.

## 4.3 Distribution shape

Unconditional, by stat:

| stat | mean | sd | skew | zero share | negative share | median/mean |
|---|---:|---:|---:|---:|---:|---:|
| passing_yards | 221.0 | 77.8 | **0.11** | 0.00 | 0.00 | 1.000 |
| rushing_yards | 53.6 | 35.2 | **1.25** | 0.0003 | 0.0028 | 0.840 |
| receiving_yards | 47.5 | 34.4 | **1.29** | 0.018 | 0.0027 | 0.842 |
| receptions | 2.83 | 2.37 | **1.27** | 0.107 | 0.00 | 0.708 |
| passing_tds | 1.39 | 1.14 | 0.68 | 0.242 | 0.00 | 0.719 |

Residual skew **after** conditioning on the last-3-game mean:

| stat | n | residual skew | residual sd |
|---|---:|---:|---:|
| passing_yards | 1,768 | **0.15** | 82.1 |
| rushing_yards | 2,718 | **0.58** | 35.6 |
| receiving_yards | 6,197 | **0.49** | 35.6 |

**This settles the V5 rushing question.** Rushing-yard asymmetry is not a
sample artefact: unconditional skew is 1.25 across 3,213 games and residual
skew is 0.58 after conditioning. It is a property of the statistic. V4's
gamma/normal blend for rushing and receiving (`DEFAULT_YARDS_GAMMA_WEIGHT`
0.5/0.5) is directionally correct; `passing_yards: 0.0` (pure symmetric) is
also correct — measured skew 0.11 with residual 0.15. The model's *distribution
family* choices are among the better-justified parts of V4.

**Implication for V6.** Keep and formalise: gamma/lognormal for
rushing/receiving yards, (near-)normal or a symmetric heavy-tailed family for
passing yards, negative binomial (zero-inflated/hurdle where needed) for
receptions and TDs. Quantile regression gets all of this for free and is the
recommended route — it needs no family assumption and the conformal wrapper
delivers coverage.

**Negative yardage exists** (0.28 % of rushing games, 0.27 % of receiving).
Gamma and lognormal cannot represent it. This is a real argument for the
quantile approach over a parametric family fit.

## 4.4 Consequence for selection

Given median/mean ratios of 0.84 (rushing), 0.84 (receiving), 0.71
(receptions), a book line on these markets sits materially below the model's
mean projection **even when both are correct**. V4's `select_pick` chooses the
side by EV at the recorded price using the model's `P(over)` at the line,
which is the right construction; but the *reported edge* `mu − line` is
inflated by the mean/median gap and must not be used to rank or to gate. V5's
`edge`/`edge_z` fields are computed from the mean
(`edge = mean_of(used) - line`) and are therefore **biased upward for skewed
stats by construction**. This is a concrete bug-class to fix in V6: report
`p50 − line` alongside, and rank by probability, never by raw edge.

---

# 5. Data sources

Full inventory, verified field lists, loading code and leakage analysis in
`02-DATA-SOURCES.md`. Summary of what changed the plan:

- **`nfl_data_py` is deprecated and archived (2025-09-25).** `nflreadpy` is the
  successor; it returns **Polars**, not pandas. V6 needs a `.to_pandas()` (or
  a Polars-native) boundary, and must not add `nfl_data_py` calls [D].
- **`stats_player` has no game dates** — only `game_id`, `season`, `week`.
  This is the root cause of the V5 leak; any new loader must join
  `schedules` for `gameday` [D].
- **`snap_counts` has no GSIS id** — it keys on `pfr_player_id`, joinable via
  `ff_playerids` (`pfr_id` ↔ `gsis_id`), 12,545 rows [D].
- **`depth_charts` changed schema in 2025**: pre-2025 it is weekly
  (`season, week, depth_team, …`) with no timestamp; 2025+ is an hourly
  snapshot table (`dt`, `pos_rank`, `pos_slot`, 554,215 rows for 2025) [D].
  Only the 2025+ form supports genuine point-in-time reconstruction.
- **`participation` 2023+ is released after the post-season** according to
  nflverse's own update-schedule documentation [D]. It is usable for
  retrospective training, **not** for a live feature.
- **`schedules` contains closing `spread_line`, `total_line`, `over_odds`,
  `under_odds`, plus recorded `temp`, `wind`, `roof`, `surface`.** All are
  post-hoc values; using them as features is leakage unless replaced by
  pregame forecasts [D].

---

# 6. Architecture comparison

| Candidate | Why / why not | Missing values | Categoricals | Overfit risk at n≈2k/stat | Probability output |
|---|---|---|---|---|---|
| Recency mean + EB | Honest baseline, already implemented | native | n/a | none | via assumed family |
| **ElasticNet** | 20–40 features, n 2–15k; stable, interpretable, shrinks redundant features | median + indicator | one-hot/target-encode | **low** | no |
| **LightGBM (point)** | strong tabular baseline; handles interactions and missingness natively | native | native | **moderate** — cap depth/leaves | no |
| **LightGBM (quantile, α grid)** | gives the whole distribution without a family assumption | native | native | moderate | **yes** |
| CatBoost | good with categoricals, ordered boosting; another dependency | native | native | moderate | via quantile |
| XGBoost | equivalent to LightGBM for this purpose; no reason to run both | native | needs encoding | moderate | via quantile |
| GAM | interpretable non-linearity; good for smoothly-varying age/usage effects | needs imputation | needs encoding | low | no |
| Hierarchical Bayesian | correct for partial pooling; Yurko et al. precedent | native (in model) | native | low | **yes** |
| NGBoost / GAMLSS | distributional regression with a parametric head | needs care | needs encoding | moderate | **yes** |
| Neural net | no evidence at this n | — | — | **high** | yes |

**Recommended suite [R].** ElasticNet (point, interpretable, the "did we learn
anything linear" test) + LightGBM quantile (distribution) + conformal wrapper.
Two models, one dependency (`lightgbm`), one wrapper. Everything else is a
later experiment, and CatBoost/XGBoost are only justified if LightGBM's
categorical handling proves inadequate — which it will not for ~6 categorical
columns.

**Starting configurations** (initial research settings, *not* tuned optima):

```python
# ElasticNet, per stat, on standardised numeric features
ElasticNet(alpha=0.01, l1_ratio=0.3, max_iter=5000, random_state=0)

# LightGBM quantile, per stat, per alpha
LGBMRegressor(objective="quantile", alpha=a,
              n_estimators=600, learning_rate=0.03,
              num_leaves=15, max_depth=4, min_child_samples=40,
              subsample=0.8, subsample_freq=1, colsample_bytree=0.7,
              reg_lambda=1.0, random_state=0, verbose=-1)
```

Justification: 600 × 0.03 with 15 leaves is deliberately small-capacity for
~2k rows and ~40 features; `min_child_samples=40` prevents leaves being fit to
individual players; `reg_lambda=1` is the LightGBM default and is retained
rather than searched. With 5 alphas × 5 stats = 25 fits per fold, all cheap.

**Separate models per stat: yes.** The loss scale differs by two orders of
magnitude (TDs ~1, passing yards ~220), the features differ (targets vs
attempts), and the distributional family differs. A shared model would need
stat-specific scaling and would still not share much information.

---

# 7. Probabilistic forecasting

- **Recommended: quantile regression + conformalisation.** Fit
  `q̂_α(x)` for α ∈ {0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95}, sort to enforce
  monotonicity, then split-conformalise each interval on a chronological
  calibration block (Romano, Patterson & Candès 2019 [P]; Angelopoulos &
  Bates 2023 [P]).
- **Conformal gives finite-sample marginal coverage** with no distributional
  assumption — which is exactly the guarantee V4's `sd_scale` multipliers
  approximate by hand.
- **Caveat to state:** split conformal guarantees *marginal* coverage, not
  conditional. Coverage by workload bucket will still vary (V5 measured
  0.60–0.82 across buckets). Report coverage by bucket; do not claim
  conditional validity.
- **Discrete stats.** For receptions and TDs, quantile regression on integers
  produces fractional quantiles. Two acceptable routes: (a) fit the quantile
  model, then discretise by rounding with a CDF built from the fitted
  quantiles (interpolate between them), or (b) keep the negative-binomial
  family V4 already has and calibrate its dispersion. Route (a) is simpler and
  shares machinery; route (b) is better for the extreme low end (P(0
  receptions), P(0 TDs)) where interpolation is poor. **Recommendation: (a)
  for yards, (b) for receptions/TDs**, with a PIT check for both.
- **Deriving P(over) from a distribution:** interpolate the CDF at the line,
  including the push mass at integer lines:
  `P(push) = F(L⁺) − F(L⁻)`, `p_over = (1 − F(L⁺)) / (1 − P(push))`. Do not
  report a "confidence" that is not derived from this quantity.
- **Do not** use a normal approximation for TDs (V3 did; `PROP_ENGINE_BRIEF.md`
  flags it as a known weakness).

---

# 8. Calibration

**The result that matters.** V5 reduced ECE from 0.0805 to 0.0034 with a
market-informed logistic map and still did not beat the market's Brier score.
That is not a paradox:

```
Brier = REL − RES + UNC
```

Improving calibration lowers REL. It cannot lower Brier unless RES
(discrimination) also rises. A market-informed calibration map has access to
the market's discrimination and therefore cannot *exceed* it — it can only
approach it. **A model whose market-informed calibration cannot beat the
market is a model with no information the market lacks.** That is the correct
reading of the V5 result, and V6 must be designed so this test is primary.

**Recommended methodology [R]:**

1. **Chronological, per stat, expanding window.** Fit the map on weeks strictly
   before the evaluation week. V5's `calibration.walk_forward` already does
   this correctly; reuse it.
2. **Methods:** Platt and beta at minimum (beta is a strict improvement in
   flexibility and well-founded — Kull et al. 2017 [P]); isotonic only with
   > 1,000 rows because it overfits below that (scikit-learn's own guidance
   [P]); shrink as a sanity check. Drop the `market` method as a *scoring*
   model — keep it only as a diagnostic of "how much does the market know that
   we do not".
3. **Report every map with `trained_through` and `n_train`, and refuse to
   apply a map trained past the cutoff** (V5 already enforces this — keep it).
4. **Primary metric: incremental log loss vs no-vig market**, with a paired
   cluster bootstrap CI. Secondary: Brier decomposition, calibration slope and
   intercept, reliability diagram.
5. **Never report ECE as the headline.** It is not proper and is sample-size
   biased (Kumar et al. 2019 [P]).
6. **Distribution calibration** (PIT histogram, coverage by bucket) is a
   separate deliverable from probability calibration; V4 confuses them.

---

# 9. Validation design

**Available history by feature block** (this constrains everything):

| block | earliest usable season |
|---|---:|
| weekly player stats, pbp, schedules | 1999 |
| ff_opportunity | 2009 |
| injuries | 2009 |
| snap counts | 2013 |
| NGS | 2016 |
| participation (NGS) | 2016 |
| pfr_advstats | 2018 |
| FTN charting | 2022 |
| participation (FTN, post-season release) | 2023 |
| timestamped depth charts | 2025 |

**Recommended split [R]:**

| period | role |
|---|---|
| 2016–2021 | training (expanding) |
| 2022–2023 | validation (model/hyperparameter selection) |
| 2024 | validation, second block (stability check) |
| **2025** | **confirmation — evaluated once** |
| 2026 wk 1–5 | secondary confirmation (already partially informed by `REPORT_honest.md`) |
| 2026 wk 6–13 | **development only — never report as validation** |
| 2026 wk 14+ | untouched prospective |

This gives ~6 seasons of training, 3 of validation, 1 of confirmation. It is
enough for **one** decision per stat, not for a search.

**Procedures:**

- **Expanding-window walk-forward inside each block**; no random K-fold
  (temporal leakage: a player's week 10 would train on week 12).
- **Nested chronological selection:** hyperparameters chosen on the inner
  validation seasons, scored on the outer block.
- **Freeze before confirmation:** write the config hash, feature list, and
  code hash to a manifest; the confirmation run is one shot. V5's
  `forward/forward_test.py` snapshot machinery is the right pattern — extend
  it rather than replacing it.
- **Multiple-testing accounting:** log every configuration ID evaluated.
  Report Holm-adjusted p-values within each stat's family.
- **Paired, clustered inference:** cluster by game; player-clustered as a
  sensitivity; wild cluster bootstrap when clusters < 50.

---

# 10. Evaluation metrics

**Point:** per stat — MAE, RMSE, median absolute error, bias, and
`MAE / MAE_baseline`. Report the model's **median** (`p50`) against the line as
well as its mean, because the line is a median (§1.2).

**Distribution:** CRPS (Gneiting & Raftery 2007 [P]), quantile (pinball) loss
averaged over the α grid, 50/80/90 % interval coverage and width, PIT histogram
uniformity (KS statistic).

**Probability:** Brier, log loss, Brier decomposition (REL/RES/UNC),
calibration slope and intercept, reliability diagram, and — primary —
**incremental log loss vs no-vig market** with a CI.

**Baselines, all on identical rows:** last-3 mean, last-5 mean, weighted-8
(half-life 8), season-to-date mean, EWMA, V3, V4, V5, the DK line as a point
benchmark, the model's `p50` as a point benchmark, and no-vig market
probabilities.

**Do not** report a pooled MAE across stats. If a single number is demanded,
report the mean of per-stat **standardised** losses with the standardisation
stated.

---

# 11. Limitations of this research

1. **No prop lines with outcomes were available.** Nothing here about ROI,
   win rate, or realised calibration is empirical. The V5 line-level numbers
   are quoted from the brief, not reproduced.
2. **The empirical study uses 2023–2026 only** (the repo cache), and 2026
   weeks 6–13 are development-informed. Its conclusions about recency and
   volume-vs-efficiency are therefore *indicative*, not confirmatory.
3. **`nfl_data_py` was replaced by `nflreadpy` mid-project; the repo's loader
   still targets the archived package.** I verified `nflreadpy` loads all ten
   datasets, but did not migrate the repo (out of scope; specified for Claude
   Code instead).
4. **Participation/release-timing documentation was read from nflverse's
   update-schedule page, not tested over time.** The claim "2023+ participation
   is released after the post-season" is [D] from documentation; a live check
   during a future season is required before relying on it.
5. **The literature on weekly player-stat forecasting is thin.** Several
   load-bearing regularities come from practitioner sources, labelled as such.
6. **Test suite could not be executed in this environment** —
   `pytest tests/test_v5.py` fails collection with
   `ModuleNotFoundError: No module named 'tests.test_v4'`, a path/rootdir
   issue independent of this work. Claude Code must run the suite inside the
   project venv and report the real baseline count before changing anything.
7. **Scan/typo risk:** every dataset field named in `02-DATA-SOURCES.md` was
   printed from a live load this session; fields not so printed are marked
   "documentation only" or omitted.
