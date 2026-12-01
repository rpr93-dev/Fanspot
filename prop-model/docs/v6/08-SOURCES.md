# FanSpot V6 — Sources

Access status is recorded honestly. "Abstract read" means the indexed abstract
or publisher preview was read this session; "full text not read" means the
claim is taken from the abstract or from a secondary citation and is flagged as
such. Sources marked *not accessed this session* are well-established
references cited from prior knowledge — they are included because the
recommendations depend on them, but they were **not** re-verified on
2026-12-01.

---

## A. Peer-reviewed — read or abstract-verified this session

**A1. On determining probability forecasts from betting odds**
Erik Štrumbelj · *International Journal of Forecasting* 30(4):934–943 · 2014 ·
https://doi.org/10.1016/j.ijforecast.2014.02.008
- Findings: Shin-derived probabilities are more accurate than basic
  normalisation or regression; bookmakers differ in forecast accuracy; the
  advantage of Shin and the bookmaker differences shrink as market size grows.
- Depended on by: the recommendation to keep `power` and `multiplicative` as
  the two meaningful de-vig benchmarks, and to treat de-vig as a benchmark
  construction rather than a truth.
- Access: **abstract read**, full text paywalled. Limitation: the specific
  accuracy ordering is taken from the abstract, not re-derived.

**A2. Adjusting Bookmaker's Odds to Allow for Overround**
Stephen Clarke, Stephanie Kovalchik, Martin Ingram · *American Journal of
Sports Science* 5(6):45–49 · 2017 · https://doi.org/10.11648/j.ajss.20170506.12
- Findings: the additive method can produce negative probabilities;
  normalisation ignores favourite–longshot bias; the **power** method
  "universally outperforms the multiplicative method and outperforms or is
  comparable to the Shin method"; **Shin and additive are equivalent for
  two-competitor markets**.
- Depended on by: the recommendation that V5's `additive` and `shin` presets
  are not independent experiments for two-way props; the choice of `power` as
  the primary de-vig.
- Access: **abstract read**; an open-access PDF was located but the body was
  not read end to end. Limitation: the equivalence claim is reported as the
  authors state it.

**A3. Are Sports Bettors Biased toward Longshots, Favorites, or Both? A
Literature Review**
Fabrizio Angelini (?), Paolo De Angelis (?) · *Risks* 9(1):22 · 2021 ·
https://doi.org/10.3390/risks9010022
- Findings: both longshot and favourite bias appear in the population;
  **two-outcome markets where the favourite has p > 0.5 often produce favourite
  bias**; multi-outcome markets more often show longshot bias; restricted odds
  ranges explain why single studies find only one bias.
- Depended on by: the conclusion that "no-vig selection vs shorter-priced
  selection" does **not** establish favourite–longshot bias, and that a
  two-sided NFL prop's prior is favourite bias.
- Access: **abstract read** (MDPI open access). Limitation: author names are
  reproduced as they appeared in the search index; verify before citing
  formally.

**A4. Risk aversion and favourite–longshot bias in a competitive fixed-odds
betting market**
Karl Whelan · *Economica* · 2024 · https://doi.org/10.1111/ecca.12500
- Findings: disagreement among gamblers plus bookmaker risk aversion can
  produce favourite–longshot bias in *competitive fixed-odds* markets, which
  pari-mutuel explanations cannot.
- Depended on by: the caveat that a de-vig choice is a model of bookmaker
  behaviour, not just arithmetic.
- Access: **abstract read**. Limitation: not used quantitatively.

**A5. nflWAR: a reproducible method for offensive player evaluation in American
football**
Ronald Yurko, Samuel Ventura, Maksim Horowitz · *Journal of Quantitative
Analysis in Sports* 15(1) · 2019 · https://doi.org/10.1515/jqas-2018-0010
- Findings: multinomial-logistic expected points → GAM win probability →
  **multilevel models** for player contribution → **resampling designed for
  football** to quantify uncertainty; reproducibility as a first-class goal.
- Depended on by: (i) partial pooling as the default for small per-player
  samples; (ii) resampling at the game level; (iii) the team→play→player
  anchoring recommended for team opportunity features.
- Access: **abstract read**. Limitation: the WAR framing is about evaluation,
  not forecasting; only the architecture transfers.

**A6. Going deep: models for continuous-time within-play valuation of game
outcomes in American football with tracking data**
Ronald Yurko, Francesca Matano, Lee F. Richardson, Nicholas Granered, Taylor
Pospisil, Konstantinos Pelechrinis, Samuel L. Ventura · *JQAS* 16(2):163–182 ·
2020 · https://doi.org/10.1515/jqas-2019-0056
- Findings: continuous-time within-play valuation with player tracking.
- Depended on by: the decision **not** to pursue tracking data in V6 (data
  cost), documented as a deliberate exclusion.
- Access: **citation verified** (publisher listing); body not read.

**A7. Using random forests to estimate win probability before each play of an
NFL game**
Dennis Lock, Dan Nettleton · *JQAS* 10(2):197–205 · 2014 ·
https://doi.org/10.1515/jqas-2013-0100
- Findings: random forests combine pre-play variables into win-probability
  estimates that resemble true win probability; trained on 2001–2012
  play-by-play.
- Depended on by: the claim that tree ensembles are competitive for football
  **probability** estimation at play-level sample sizes — used as a scale
  argument, explicitly *not* as evidence at 2–15k player-games.
- Access: **abstract read**; a PDF copy is hosted at
  `homepage.divms.uiowa.edu/~dzimmer/sports-statistics/nettletonandlock.pdf`.

**A8. Conformalized Quantile Regression**
Yaniv Romano, Evan Patterson, Emmanuel J. Candès · *NeurIPS* 32 · 2019 ·
https://proceedings.neurips.cc/paper_files/paper/2019/file/5103c3584b063c431bd1268e9b5e76fb-Paper.pdf
- Findings: combining quantile regression with conformal prediction gives
  intervals that adapt to heteroscedasticity **and** attain valid finite-sample
  coverage regardless of the quantile estimator's accuracy; the conformity
  score is `E_i = max(q_lo(x_i) − y_i, y_i − q_hi(x_i))`.
- Depended on by: the entire Stage-3 distribution design, and the exact
  conformal formula in `04-MODEL-ARCHITECTURE.md` §5.2.
- Access: **paper PDF read** (sections 1–3).

**A9. A Gentle Introduction to Conformal Prediction and Distribution-Free
Uncertainty Quantification**
Anastasios N. Angelopoulos, Stephen Bates · *Foundations and Trends in Machine
Learning* 16(4):494–591 · 2023 · https://doi.org/10.1561/2200000101
(arXiv:2107.07511)
- Findings: conformal prediction gives distribution-free, non-asymptotic
  coverage guarantees with any pre-trained model; marginal vs conditional
  coverage distinction.
- Depended on by: the explicit warning that split conformal guarantees
  **marginal** coverage only, and the recommendation to report coverage by
  workload bucket.
- Access: **abstract + section 2.2 read** (the CQR walkthrough).

**A10. Verified Uncertainty Calibration**
Ananya Kumar, Percy Liang, Tengyu Ma · *NeurIPS* 32 · 2019 ·
https://proceedings.neurips.cc/paper_files/paper/2019/file/f8c0c968632845cd133308b1a494967f-Paper.pdf
- Findings: calibration error is typically underestimated by binned estimators;
  ECE is biased and can be reduced without improving the underlying
  probabilities; the paper proposes better estimators.
- Depended on by: the rule "ECE is diagnostic only, Brier/log loss are
  primary", and the reading of V5's ECE 0.0805 → 0.0034 result.
- Access: **paper PDF read** (setup and definition sections).

**A11. Beta calibration: a well-founded and easily implemented improvement on
logistic calibration for binary classifiers**
Meelis Kull, Telmo Silva Filho, Peter Flach · *AISTATS*, PMLR 54:623–631 · 2017
- Findings: beta calibration is a principled family that contains
  Platt scaling; better than Platt when the calibration map is asymmetric.
- Depended on by: recommending `beta` over `platt` above n ≈ 500.
- Access: **verified in the prior V5 session** (proceedings.mlr.press); not
  re-read on 2026-12-01. Limitation: this session relied on the earlier read.

---

## B. Peer-reviewed — cited, **not accessed this session**

These are standard references. They are listed because recommendations depend
on them; each was taken from prior knowledge, not re-verified on 2026-12-01.

| Ref | Work | Depended on by |
|---|---|---|
| B1 | **Shin, H. S. (1993)**, "Measuring the incidence of insider trading in a market for state-contingent claims", *Economic Journal* 103:1141–1153 | The `shin` de-vig implementation (already in V5) |
| B2 | **Snowberg, E. & Wolfers, J. (2010)**, "Explaining the favorite–long shot bias: Risk love and misperceptions", *Journal of Political Economy* 118(4):723–746 | The FLB discussion; the two competing explanations |
| B3 | **Gneiting, T. & Raftery, A. E. (2007)**, "Strictly proper scoring rules, prediction, and estimation", *JASA* 102(477):359–378 | CRPS and log score as primary distribution metrics |
| B4 | **Murphy, A. H. (1973)**, "A new vector partition of the probability score", *Journal of Applied Meteorology* 12:595–600 | The Brier decomposition REL/RES/UNC |
| B5 | **Brier, G. W. (1950)**, "Verification of forecasts expressed in terms of probability", *Monthly Weather Review* 78:1–3 | The Brier score |
| B6 | **Diebold, F. X. & Mariano, R. S. (1995)**, "Comparing predictive accuracy", *JBES* 13(3):253–263 | Paired forecast comparison |
| B7 | **Giacomini, R. & White, H. (2006)**, "Tests of conditional predictive ability", *Econometrica* 74(6):1545–1578 | Conditional predictive-ability test |
| B8 | **White, H. (2000)**, "A reality check for data snooping", *Econometrica* 68(5):1097–1126 | Multiple-testing correction across configurations |
| B9 | **Hansen, P. R. (2005)**, "A test for superior predictive ability", *JBES* 23(4):365–380 | As B8 |
| B10 | **MacKinnon, J. G. & Webb, M. D. (2017)**, "Wild bootstrap inference for wildly different cluster sizes", *Journal of Applied Econometrics* 32(2):233–254 | Cluster bootstrap with few clusters |
| B11 | **Cameron, A. C. & Miller, D. L. (2015)**, "A practitioner's guide to cluster-robust inference", *Journal of Human Resources* 50(2):317–372 | Clustered standard errors |
| B12 | **Benjamini, Y. & Hochberg, Y. (1995)**, "Controlling the false discovery rate", *JRSS-B* 57(1):289–300 | Multiplicity control |
| B13 | **Efron, B. & Morris, C. (1975)**, "Data analysis using Stein's estimator and its generalizations", *JASA* 70(350):311–319 | Empirical-Bayes shrinkage |
| B14 | **Koenker, R. & Bassett, G. (1978)**, "Regression quantiles", *Econometrica* 46(1):33–50 | Quantile regression |
| B15 | **Duan, T. et al. (2020)**, "NGBoost: Natural gradient boosting for probabilistic prediction", *AISTATS*, PMLR 108 | Distributional boosting (considered, deferred) |
| B16 | **Rigby, R. A. & Stasinopoulos, D. M. (2005)**, "Generalized additive models for location, scale and shape", *JRSS-C* 54(3):507–554 | GAMLSS (considered, deferred) |
| B17 | **Aitchison, J. (1982)**, "The statistical analysis of compositional data", *JRSS-B* 44(2):139–177 | Why a Dirichlet team model is theoretically available — and deliberately not built |
| B18 | **Bates, J. M. & Granger, C. W. J. (1969)**, "The combination of forecasts", *Operational Research Quarterly* 20(4):451–468 | Forecast combination; the blend analysis |
| B19 | **Genre, V., Kenny, G., Meyler, A., Timmermann, A. (2013)**, "Combining expert forecasts: Can anything beat the simple average?", *IJF* 29(1):108–121 | Why an equal-weight blend is a stronger benchmark than a fitted-weight blend |
| B20 | **Bailey, D. H. & López de Prado, M. (2014)**, "The deflated Sharpe ratio", *Journal of Portfolio Management* 40(5):94–107 | Selection bias under multiple trials |
| B21 | **Sullivan, R., Timmermann, A., White, H. (1999)**, "Data-snooping, technical trading rule performance, and the bootstrap", *Journal of Finance* 54(5):1647–1691 | The data-snooping framing applied to rule sets |
| B22 | **Romer, D. (2006)**, "Do firms maximize? Evidence from professional football", *JPE* 114(2):340–365 | The expected-points tradition behind EPA/`pass_oe` |
| B23 | **Kull, M., Silva Filho, T., Flach, P. (2019)**, "Beyond sigmoids: How to obtain well-calibrated probabilities from binary classifiers with beta calibration", *Electronic Journal of Statistics* 13(2):5052–5080 | Beta calibration, extended |
| B24 | **Niculescu-Mizil, A. & Caruana, R. (2005)**, "Predicting good probabilities with supervised learning", *ICML* | Platt/isotonic guidance (also cited by scikit-learn) |
| B25 | **Zadrozny, B. & Elkan, C. (2002)**, "Transforming classifier scores into accurate multiclass probability estimates", *KDD* | Isotonic calibration (PAV) |
| B26 | **Platt, J. (1999)**, "Probabilistic outputs for support vector machines…", *Advances in Large Margin Classifiers* | Platt scaling |
| B27 | **Bergmeir, C. & Benítez, J. M. (2012)**, "On the use of cross-validation for time series predictor evaluation", *Information Sciences* 191:192–213 | Why random K-fold is wrong here |
| B28 | **Page, E. S. (1954)**, "Continuous inspection schemes", *Biometrika* 41(1/2):100–115 | The CUSUM ancestor of V5's change-point test |
| B29 | **Levitt, S. D. (2004)**, "Why are gambling markets organised so differently from financial markets?", *Economic Journal* 114(495):223–246 | Book prices as informative (quoted in `REPORT_V4`) |
| B30 | **Ottaviani, M. & Sørensen, P. N. (2008)**, "The favorite-longshot bias: An overview of the main explanations", in *Handbook of Sports and Lottery Markets* | FLB taxonomy |

---

## C. Data and official documentation — verified this session

**C1. nflreadpy**
nflverse · docs https://nflreadpy.nflverse.com · repo
https://github.com/nflverse/nflreadpy
- Verified: the load-function index (`load_player_stats`, `load_schedules`,
  `load_snap_counts`, `load_injuries`, `load_depth_charts`,
  `load_ftn_charting`, `load_participation`, `load_nextgen_stats`,
  `load_ff_opportunity`, `load_pfr_advstats`, `load_ff_playerids`); returns
  Polars; documented as "Lifecycle: experimental".
- Depended on by: the entire data-access recommendation.

**C2. nfl_data_py deprecation**
https://github.com/nflverse/nfl_data_py
- Verified: "nfl_data_py has been deprecated in favour of nflreadpy… No further
  nfl_data_py maintenance or updates are planned"; repository archived
  2025-09-25.
- Depended on by: the instruction not to add `nfl_data_py` calls.

**C3. nflverse data update and availability schedule**
https://nflreadr.nflverse.com/articles/nflverse_data_schedule.html
- Verified: FTN charting updates every 6 hours in season; **participation data
  prior to 2023 is from NFL NGS, that source died during the 2023 season, and
  2023+ participation is courtesy of FTN and "provided after all post-season
  games are completed. It does not update during the season!"**
- Depended on by: the "training-only, not live" classification of
  participation features.

**C4. nflverse-data release assets**
`https://api.github.com/repos/nflverse/nflverse-data/releases?per_page=100`
(25 releases) and direct asset downloads.
- Verified by download: `player_stats/player_stats.parquet` (HTTP 200, 5.4 MB),
  `snap_counts_2024` (200), `injuries_2024` (200), `depth_charts_2024` (200),
  `schedules/games.parquet` (200), `ftn_charting_2024` (200),
  `pbp/play_by_play_2024` (200, 22 MB); **404** for
  `ff_opportunity/ff_opportunity_2024.parquet`,
  `participation/participation_2024.parquet`, `nextgen_stats/ngs_2024.parquet`
  (wrong asset names — the correct ones are `pbp_participation_*` and
  `ngs_{year}_{type}`).
- Depended on by: every URL and coverage claim in `02-DATA-SOURCES.md`.

**C5. Verified dataset schemas (live loads, 2026-12-01)**
`nfl.read_player_stats`, `load_snap_counts`, `load_injuries`,
`load_depth_charts` (2010/2016/2019/2022/2023/2024/2025), `load_schedules`,
`load_pfr_advstats` (pass/rush/rec/def), `load_ftn_charting`,
`load_participation` (2016/2023/2025), `load_nextgen_stats`,
`load_ff_opportunity` (2009/2012/2016/2025), `load_ff_playerids`.
- Printouts reproduced in `02-DATA-SOURCES.md`. The depth-charts schema change
  at 2025 and the absence of a `gameday` column in `stats_player` were both
  discovered this way.

**C6. scikit-learn user guide, "Probability calibration"**
https://scikit-learn.org/stable/modules/calibration.html
- Findings (as cited in the V5 report): sigmoid/Platt works best for small
  calibration sets; isotonic needs roughly > 1,000 samples.
- Access: **relied on the V5 session's read**, not re-fetched on 2026-12-01.

**C7. LightGBM documentation — quantile objective**
https://lightgbm.readthedocs.io
- Used for: `objective="quantile"`, `alpha`, and the parameter names in the
  recommended configurations.
- Access: **standard library API**, not re-fetched; parameter names are those of
  the current stable release and must be checked against the pinned version at
  implementation time.

---

## D. Practitioner / applied sources — read this session (not peer-reviewed)

These carry the empirical regularities about NFL usage. They are **not**
peer-reviewed and are labelled [D] in the research report.

**D1. Unabated — "The Biggest Mistake You're Making When Betting NFL Player
Props"** (2026) ·
https://unabated.com/post/the-biggest-mistake-youre-making-when-betting-nfl-player-props
- Findings: sportsbooks set prop numbers at the **median**, not the mean,
  because NFL player distributions are positively skewed with a floor at zero;
  treating a mean projection as the answer key produces "far too many overs".
- Depended on by: the central audit finding that MAE against a median line
  disadvantages a mean-forecasting model, and the recommendation to report
  `MAE(p50)`.

**D2. Unabated — "Getting Precise About Closing Line Value"** (2026) ·
https://unabated.com/post/getting-precise-about-closing-line-value
- Findings: prop markets have low limits and few market-making books, so CLV
  "doesn't mean anything in props" to the same degree as sides/totals; market
  efficiency depends on liquidity.
- Depended on by: the framing that props are *less* efficient but that CLV is a
  weak validation signal there.

**D3. Unabated — "Profitable Prop Betting In 3 Easy Steps"** (2026) ·
https://unabated.com/post/profitable-prop-betting-in-3-easy-steps
- Findings: prop markets are less efficient than major markets; a projection
  source is the practical route; blending projections with market-based
  projections is a commercial practice.
- Depended on by: the "two reported models" recommendation.

**D4. 4for4 — "Leveraging Weekly Player Consistency in Daily Fantasy Football"**
(2016) ·
https://www.4for4.com/2016/preseason/leveraging-weekly-player-consistency-daily-fantasy-football
- Findings: coefficient of variation by stat — QB pass attempts 28 % vs passing
  yards 31 % vs passing TDs 72 %; RB carries 43 % vs rushing yards 65 % vs
  rushing TDs 163 %.
- Depended on by: the opportunity-over-efficiency ordering (R1).

**D5. 4for4 — "The Most Predictable Wide Receiver Stats"** (2024) ·
https://www.4for4.com/2024/preseason/most-predictable-wide-receiver-stats
- Findings: year-over-year correlations — targets/game 0.70, yards/game 0.67,
  aDOT 0.65, yards per route run 0.56, yards per reception 0.42.
- Depended on by: T1.2/T1.3 priority.

**D6. PFF — "Refining 'Coach, I was open'"** (2024) ·
https://www.pff.com/news/nfl-refining-coach-i-was-open-a-model-comparing-actual-vs-predicted-target-shares
- Findings: target share explains ~41 % of next-week target-share variance
  ("one of the most stable opportunity metrics in football"); a predicted-share
  metric adds ~7 % R².
- Depended on by: the target-share feature and the "usage is sticky" claim.

**D7. SumerSports — "Sticky Stats: Predictive NFL Metrics"** (2025) ·
https://sumersports.com/the-zone/sticky-football-stats-predictive-nfl-metrics
- Findings: target share year-over-year ≈ 0.70 since 2021; WR/TE usage stats
  are the stickiest.
- Depended on by: R1.

**D8. Sharp Football Analysis — "Wide Receiver Stats That Matter"** (2023/2024) ·
https://www.sharpfootballanalysis.com/fantasy/wide-receiver-stats-that-matter-fantasy-football-2024
- Findings: WR targets/game R² 0.59, yards/route 0.22; yards per team pass
  attempt correlates better with scoring than raw targets.
- Depended on by: R1 and the air-yards-share feature.

---

## E. Software and repositories referenced

| Item | Use |
|---|---|
| `nflverse/nflverse-data` | all datasets |
| `nflverse/nflreadpy` | loading layer |
| `nflverse/nflfastR` | the pbp schema and `pass_oe`/EPA definitions |
| `ffverse/ffopportunity` | `ff_opportunity` expected-yards data |
| scikit-learn (`ElasticNet`, `SimpleImputer`, `StandardScaler`) | point model |
| LightGBM (`LGBMRegressor`) | point and quantile models |
| NumPy / pandas / Polars | data handling |

---

## F. Explicit non-sources

- The **Muse V4 report** was never available to the repository; V5 and this
  report rely on the numbers quoted in the briefs.
- No free, licensed, machine-readable **historical NFL prop line archive** was
  found or verified. Every line-level claim in this package is either
  analytical or quoted from the brief. This is the package's largest evidence
  gap.
- No peer-reviewed paper on **weekly NFL player-stat forecasting** with
  validated out-of-sample results was located. Claims about forecasting
  regularities therefore rest on practitioner analyses (section D) and on the
  original empirical work in `01-RESEARCH-REPORT.md` §4.
