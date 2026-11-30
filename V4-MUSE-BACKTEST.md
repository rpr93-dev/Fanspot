# NFL Prop Model V4 — Backtest Handoff for Muse

This document is self-contained. It tells you what changed between V3 and V4,
how to run each version, what every output field means, which experiments
we need, and which metrics to return. Nothing here claims that V4 is
profitable or better than V3 against sportsbook lines. That is the question
this backtest has to answer.

- Repository: Fanspot, `prop-model/` (Python 3.13, pandas/numpy only; no scipy).
- V4 default config hash: `3422b2f86a29`. It is stamped on every V4 row as `v4.config_hash`.
- V3 is the unchanged production model: `propmodel.model.project` with the
  server's tuned weights (`cache/tuned_weights_avg.json`).

> **Important scope note.** The V3 evaluation we were given talks about
> "playable" picks, "headline" picks, a "Baltimore passing-side rule" and
> "RB-trap invalidations". **None of these exist in this repository's code.**
> In this repo, V3 issues a side on every priced row (`projection >= line` →
> OVER) and shows its top 3 rows by normal-approximation probability as
> "Best edges". If your harness applies its own playable or invalidation
> layer to V3, please (a) send us the rule definitions and (b) report V3 both
> with and without that layer. That way the V3-vs-V4 comparison is not
> confounded by a selection layer that only one side has.

---

## 1. Every major change, V3 → V4

| # | Area | V3 | V4 | Switch |
|---|---|---|---|---|
| 1 | Projection structure | Recency-weighted per-game mean (half-life 8, last 8 games), winsorized, partly blended with a volume × efficiency estimate | **Volume × efficiency.** Volume = recency-weighted opportunities (attempts / carries / targets) over the last 8 games, half-life 4. Efficiency = per-opportunity rate over the last 16 games, half-life 10, as a ratio of sums | `use_decomposition`, `no_decomposition_stats`, `volume_games`, `volume_halflife`, `history_games`, `efficiency_halflife` |
| 2 | Efficiency shrinkage | Shrunk toward `position_mean_per_game / player_median_volume`. That is not an efficiency, and it biases high-volume players low (**confirmed bug**, §6) | Empirical-Bayes shrinkage toward the league per-opportunity rate at the player's position. Pseudo-counts were fitted by method of moments on 2023–2024 | `use_efficiency_shrinkage`, `eff_prior_opps` |
| 3 | Opponent adjustment | Total stat allowed vs league, applied to the whole projection (mixes defensive efficiency with game-script volume) | Per-opportunity rate allowed, applied to efficiency only, shrunk by opportunities faced, ±15% cap, half strength | `use_opponent`, `opponent_weight`, `opp_prior_opps`, `opp_factor_bounds` |
| 4 | Game script | Implied team total scales the projection: passing weight 0.25, receiving 0.9 (inconsistent; receiving volume *is* passing volume) | Scales volume only, one pass-volume weight of 0.25 for QBs and pass-catchers. **Not validated** (no historical Vegas lines in cache) | `use_game_script`, `script_weight`, `script_factor_bounds` |
| 5 | Winsorizing | On (caps big games, which biases right-skewed stats low) | Off | `winsorize` |
| 6 | Uncertainty | Weighted game-log SD × √(1 + 1/ESS) × one fitted multiplier; normal for every continuous stat, gamma Monte Carlo for counts | Compound variance `E[N]·g² + Var(N)·e² + E[N]²·Var(ê)`, volume variance shrunk to the position's pooled CV², per-stat calibration scale | `sd_scale`, `questionable_var_mult` |
| 7 | Distribution family | Normal (yards, receptions, passing TDs), so P(over) is symmetric around the projection | Integer-valued. Yards: gamma/normal blend (passing 0 % gamma, rushing/receiving 50 %). Receptions/completions: negative binomial (NB) volume thinned by a binomial. TDs/INTs: NB. Explicit `p_over`, `p_under`, `p_push` | `yards_gamma_weight` |
| 8 | Pick side | `projection >= line` → OVER; price ignored; break-even fixed at 52.4 % | Side with the higher **expected value at the recorded DraftKings American odds** | — |
| 9 | Confidence | Data-quantity point system; shown not to separate accuracy (V3's own report) | Bucket on P(win \| no push): high ≥ 0.60, medium ≥ 0.55, else low. Only playable picks can be medium or high. Calibration map interface exists; identity by default (nothing fitted) | `confidence_high`, `confidence_medium`, `calibration_path` |
| 10 | Playable gate | None in repo | Every priced pick is evaluated against the rules in §4. Playable = no rule fires | `rules`, `min_ev`, `max_prob_edge`, `min_games_playable` |
| 11 | Headline picks | Top 3 rows by pick probability, always 3 | Playable picks with EV ≥ 0.06 and P(win) ≥ 0.56, ranked by EV. At most 1 per player, 2 per game, 1 per (team, stat family, side); max 5. **Zero is a valid answer.** | `headline_*` |
| 12 | Market information | Diagnostic warning only | Unchanged by default (`market_blend_weight = 0`: an independent model). Optional market-informed blend for experiments. No-vig market probability is always reported separately as `p_market_*` | `market_blend_weight` |

Unchanged in V4: data source (nflverse weekly), player resolution, pregame
role layer (`role.py`), availability OUT → abstain, as-of convention.

## 2. How to run each version

```bash
cd prop-model
# V3 (default; byte-compatible with the old output plus two appended columns)
.venv/Scripts/python -m propmodel.cli --input batch.json --as-of 2025-11-27 --weights-json cache/tuned_weights_avg.json --output v3.json
# V4
.venv/Scripts/python -m propmodel.cli --input batch.json --as-of 2025-11-27 --model-version v4 --output v4.json
# Both versions in one run (each target emitted once per version)
.venv/Scripts/python -m propmodel.cli --input batch.json --as-of 2025-11-27 --model-version both --weights-json cache/tuned_weights_avg.json --output both.json
# V4 with overrides (unknown keys are rejected; dict fields merge into defaults)
.venv/Scripts/python -m propmodel.cli ... --model-version v4 --v4-config ablation.json
```

On macOS/Linux the interpreter is `.venv/bin/python`.

Batch rows: `{player, stat, team, opponent, line?, over_odds?, under_odds?, market_stat?, status?, role?, player_id?, prior?}`.
Pass `line` plus both DraftKings American prices **as recorded before
kickoff** to get V4's priced pick (`v4.market`). Never pass closing or
post-kickoff prices for an earlier prediction.

As-of convention: `--as-of D` projects an event on date D using games
strictly before D.

The walk-forward harness used for the numbers in §5 is `eval_v4.py`:

```bash
.venv/Scripts/python eval_v4.py --seasons 2023 2024 --per-week-cap 12 --out eval_out   # dev
.venv/Scripts/python eval_v4.py --seasons 2025      --per-week-cap 12 --out eval_out   # check
.venv/Scripts/python eval_v4.py --seasons 2025 --v4-config ablation.json               # any ablation
```

## 3. Output fields

Every row carries the V3 schema: `player, stat, my_projection, low, high,
p10…p90, pred_sd, confidence, n_games, opponent_factor, script_factor,
refused_reason, warnings, …`. Two columns are appended: `model_version` and
`v4`.

For V4 rows, `low`/`high` are the 16th/84th percentiles, so `low`–`high` is
the central 68 % interval.

`v4` block:

| field | meaning |
|---|---|
| `dist` | Predictive distribution. `{"kind":"mix", w, mean, sd, shape, scale}` = w·gamma + (1−w)·normal censored at 0, discretized to integers via P(Y ≤ n) = F(n + 0.5). `{"kind":"pmf", pmf:[p0..pK], tail}` for counts. |
| `flags` / `blocking_flags` | Line-independent rule triggers (`thin_history`, `stale_data`, `role_uncertain`, `availability_doubtful`), and the subset whose rule is enabled. |
| `expected_volume`, `volume_sd` | Expected opportunities after the game-script factor. |
| `efficiency`, `efficiency_prior`, `efficiency_shrink_weight` | Shrunk per-opportunity rate, the league rate it was shrunk toward, and the weight on the player's own data. |
| `opponent_factor`, `script_factor` | Multipliers on efficiency and on volume, respectively. |
| `source` | `history`, `role_starter_prior`, `per_game_mean` (decomposition off) or `prior`. |
| `config_hash` | Hash of the full V4 config. |
| `market` (when priced) | `side, line, odds, p_over, p_under, p_push, p_model_over, p_model_under, p_market_over, p_market_under, ev_over, ev_under, ev, p_win, edge, edge_z, prob_edge, confidence, reasons, playable, price_assumed, headline`. |

Definitions:

- `edge` = mean − line.
- `edge_z` = edge / sd.
- `p_win` = P(side) / (P(over) + P(under)).
- `ev` = expected profit per 1 unit staked at the recorded price (a push returns the stake).
- `prob_edge` = p_win − no-vig market probability of the same side.

## 4. Rules (each individually switchable)

Set `{"rules": {"<name>": false}}` to disable one rule.

| rule | trigger | rationale | could be continuous? |
|---|---|---|---|
| `missing_odds` | no recorded price for the picked side | EV is undefined without a price | no |
| `thin_history` | < 5 played games (or a prior-fallback projection) | estimate too noisy | partly (already in the variance) |
| `stale_data` | data frame ends > 8 days before the cutoff | prices last week's world against this week's line | no |
| `role_uncertain` | relief-only sample, or contradictory pregame role | the role is the error source, not noise | yes (variance is already widened) |
| `availability_doubtful` | pregame status questionable/doubtful | volume uncertain; DraftKings voids if the player does not play | yes (`questionable_var_mult`) |
| `extreme_market_disagreement` | \|p_win − p_market\| > 0.15 | a 15-point probability gap against a liquid market is more likely a data or model error than an edge; addresses "large edges lose" | yes: `market_blend_weight` |
| `market_stat_mismatch` | book market ≠ model stat (e.g. QB `tds` priced on `passing_tds`) | grading on the wrong stat | no |
| `below_ev_threshold` | EV < `min_ev` (0.03) | not a bet | threshold sweep |

The V3 "Baltimore passing-side" and "RB-trap" rules are not in this
repository, so they could not be audited. V4 deliberately does **not**
hard-code team- or position-specific invalidations. The continuous
counterparts are the role and variance terms and the market-disagreement
rule.

## 5. What we measured, and what we could not

Data: cached nflverse weekly, 2023–2025. There are **no sportsbook lines in
the repository**, so we have **no win-rate or ROI evidence**.

Proxy lines: line = the player's last-5 mean rounded down to .5. These are
**not** real lines.

Sample: identical rows for every model, eligibility from pregame usage
only, 12 rows per week per stat, weeks 3–18.

Strict (season, week) cutoff. The old harnesses' `season < S or week < W`
mask leaked later seasons and has been fixed (§6).

V4 hyperparameters (shrinkage pseudo-counts, sd scales, family weights)
were fitted on **2023–2024 only**. 2025 was not used to fit V4. It did,
however, influence V3's original tuning, so it is not a perfectly clean
holdout for V3.

**MAE (lower is better) and 95 % player-cluster bootstrap CI of ΔMAE (V4 − V3):**

| stat | dev 23–24 V3 | V4 | w8 | last5 | CI | check 2025 V3 | V4 | w8 | last5 | CI |
|---|---|---|---|---|---|---|---|---|---|---|
| passing_yards | 69.66 | **67.74** | 69.21 | 69.11 | [−3.50, −0.44] | **56.80** | 60.46 | 59.11 | 63.93 | **[+0.89, +6.56] V4 worse** |
| rushing_yards | 26.66 | 26.48 | 27.22 | 27.24 | [−0.78, +0.59] | 26.71 | 27.41 | 27.71 | 27.81 | [−0.25, +1.60] |
| receiving_yards | 23.99 | 23.71 | 24.30 | 25.86 | [−0.97, +0.44] | 21.96 | 22.04 | 22.46 | 23.26 | [−0.98, +1.21] |
| receptions | 1.752 | 1.744 | 1.765 | 1.867 | [−0.07, +0.04] | 1.638 | 1.636 | 1.642 | 1.717 | [−0.08, +0.08] |
| passing_tds | 0.925 | 0.919 | 0.924 | 0.954 | [−0.04, +0.03] | 0.970 | 0.966 | 0.990 | 0.999 | [−0.04, +0.03] |
| interceptions | 0.712 | 0.688 | 0.718 | 0.729 | [−0.05, +0.00] | 0.669 | 0.655 | 0.678 | 0.692 | [−0.05, +0.02] |
| tds (anytime) | 0.854 | 0.880 | 0.852 | 0.872 | [−0.02, +0.07] | 1.021 | 1.008 | 1.032 | 1.056 | [−0.05, +0.03] |

n = 372 per stat (dev) and 192 per stat (2025).

**Bias (mean projection − actual):**
- Dev: V3 rushing −4.5 and receiving −5.1; V4 −0.1 and −1.5.
- 2025: V4 is biased high on passing (+9.1, V3 +5.5) and rushing (+4.1, V3 −1.7).

**Probability quality at proxy lines (log-loss, lower is better), 2025:**

| stat | V3 | V4 |
|---|---|---|
| interceptions | 0.833 | 0.656 |
| tds | 0.674 | 0.638 |
| receptions | 0.690 | 0.659 |
| receiving yards | 0.674 | 0.649 |
| completions | 0.663 | 0.642 |
| passing TDs | 0.653 | 0.654 |
| rushing yards | 0.664 | 0.669 |
| passing yards | 0.617 | **0.654 (V4 worse)** |

**Interval coverage (central 50 % / 80 %), 2025:** V4 yards 0.58–0.60 / 0.83–0.89. That is somewhat *over*-covered in 2025, after being calibrated to 0.52 / 0.83 on dev.

**Ablations (MAE change when the component is switched off; positive = the component helped):**

| stat | split | no_decomposition | no_shrinkage | no_opponent |
|---|---|---|---|---|
| passing_yards | dev | +0.81 | +0.60 | +0.10 |
| passing_yards | 2025 | **−1.84** | −0.44 | +0.49 |
| receiving_yards | dev | +0.82 | +0.46 | +0.06 |
| receiving_yards | 2025 | +0.36 | +0.15 | +0.01 |
| rushing_yards | dev | +0.50 | +0.30 | +0.19 |
| rushing_yards | 2025 | +0.03 | +0.11 | −0.03 |

Bottom line: the opponent effect is within noise everywhere. Passing-yard
decomposition helped on dev but **hurt in 2025**.

**Summary of the evidence.** V4 clearly improves *probability calibration*
for count markets and receiving. It removes V3's systematic under-projection
of rushers and receivers on dev. **It has not been shown to improve passing
yards.** On the 2025 check it is worse than V3 there, which is exactly the
category the V3 evaluation flagged. We did not retune on 2025, to keep it a
check. The leading hypothesis is that the 16-game YPA window and a lagging
league prior over-project QBs in a lower-efficiency season. Please test it
with `{"no_decomposition_stats": ["passing_yards"]}` and with
`{"history_games": 8}`.

## 6. Confirmed V3 defects (code / mathematics)

1. **Efficiency prior is not an efficiency.** In `model.project` step 2b,
   `eff_prior = position_prior / median(player volume)`. `position_prior` is
   the per-game mean over every rostered player at the position (backups
   included), so for a 35-attempt starter the "prior YPA" is far below the
   league's. Efficiency is pulled toward it with k = 2 pseudo-games.
2. **Mean-of-ratios efficiency.** Per-game yards ÷ opportunities averaged
   with equal game weight, so a 1-target, 40-yard game counts the same as a
   10-target game.
3. **Winsorizing a right-skewed stat** at median ± 3.5·MAD caps big games
   only, biasing yardage downward. This is consistent with the measured V3
   dev bias of −4.5 (rushing) and −5.1 (receiving).
4. **Symmetric normal for skewed and count stats.** For TDs and INTs the V3
   PIT is far from uniform (top-decile mass 0.19–0.27 vs 0.10), and it
   under-covers (central-50 coverage 0.22–0.32).
5. **Game-script weights are inconsistent.** Passing 0.25, receiving 0.9 for
   the same underlying team pass volume. The opponent factor (total allowed)
   also partly double-counts game script.
6. **Price-blind picks.** Side = projection vs line; the break-even is fixed
   at 52.4 % regardless of the actual DraftKings price.
7. **Grading uses closing lines.** The ledger grades pre-game picks against
   the *closing* line rather than the line the pick was made at, so the pick
   and the graded line can differ. A QB `tds` row priced on a `passing_tds`
   market is graded on total TDs (rushing TDs included).
8. **Evaluation leakage.** `eval_honest.py`, `backtest.py`, `tune.py` and
   the acceptance test used `season < S or week < W`. With several seasons
   loaded this admits later seasons' early weeks. In `eval_honest.py` it
   reached player histories (contaminating the dev numbers in
   `REPORT_honest.md`). In the others it reached the position prior. Fixed
   with `data_pipeline.strictly_before`.
9. **Infrastructure.** For NFL games involving Washington, the hourly cron
   banked line snapshots under ESPN's `WSH` while the game page's ledger key
   uses `WAS`. Fixed in `line_refresh.py`.

Hypotheses we could **not** verify (need lines): that the large-edge losses
come from overconfident sds on high-variance players, that headline
underperformance comes from ranking by raw probability rather than EV, and
that passing losses are role/injury-driven.

## 7. Requested experiments

All experiments chronological: walk forward week by week, use only
information timestamped before each kickoff, and use recorded pregame
DraftKings lines and odds.

**Comparisons**, on **identical eligible rows**. Report coverage
differences, meaning rows one model refuses, separately:

1. V3, as-is and with your playable layer if you have one.
2. Naive last-5 mean, and weighted-8 (half-life 8).
3. V4 with defaults.
4. V4 with each major change off:
   - `{"use_decomposition": false}`
   - `{"no_decomposition_stats": ["passing_yards"]}`
   - `{"use_efficiency_shrinkage": false}`
   - `{"use_opponent": false}`
   - `{"use_game_script": false}`
   - `{"winsorize": true}`
   - `{"yards_gamma_weight": {"rushing_yards": 1, "receiving_yards": 1}}` (pure gamma)
   - `{"yards_gamma_weight": {"rushing_yards": 0, "receiving_yards": 0}}` (pure normal)
   - `{"history_games": 8}`
   - `{"volume_halflife": 8}`

**Rule experiments:**
- All rules on (default).
- All off: `{"rules": {…all false…}, "min_ev": -1}`.
- Each rule off individually.
- `max_prob_edge` ∈ {0.08, 0.12, 0.15, 0.25, 1.0}.
- `min_ev` ∈ {0, 0.02, 0.03, 0.05, 0.08}.

**Market-informed experiment (independently configurable):**
`market_blend_weight` ∈ {0, 0.25, 0.5, 0.75}. Report whether blending improves
Brier score/log-loss and ROI at recorded odds. If it does, the model's
independent signal is weaker than the market's on those rows; say so.

**Edge and confidence analysis:**
- Results by `edge` bucket (|edge| in stat units, quintiles per stat), by
  `edge_z` bucket and by `ev` bucket.
- Results by confidence bucket, and a reliability diagram of `p_win` vs the
  realized win rate (10 bins).
- Is a large raw edge still unreliable once you condition on `edge_z` / `ev`?

**Headline:** headline vs all-playable, with the count of games where V4
produced zero headline picks.

**Validation design:**
- Expanding-window walk-forward.
- Report weeks 6–13 of the current season **as development**: they shaped
  this work, so they are not an untouched holdout.
- If you hold out anything, hold out later weeks or another season entirely,
  and do not tune on it.

## 8. Metrics to return (per model and config, per stat, and pooled)

**Point accuracy:** MAE, RMSE, bias, Pearson correlation.

**Records and returns:**
- Raw and playable records (W-L-P) and win rates.
- ROI at the **recorded** odds.
- Standardized ROI at −110 (labelled as such).
- Sample sizes and 95 % CIs, clustered by game-week and by player.

**Breakdowns:** by week, by stat, by edge / edge_z / EV bucket, by
confidence bucket; headline-pick performance.

**Calibration:**
- Central-50/80 interval coverage, PIT histogram.
- Brier score and log-loss of `p_win`, plus a reliability diagram.

**Coverage and abstention:** share of eligible rows each model projected,
priced, and marked playable.

## 9. Known limitations

- No historical sportsbook lines in the repo, so the betting performance of
  V3 or V4 is unmeasured here.
- No historical Vegas totals/spreads in the cache, so game script is
  unvalidated.
- No snap counts, routes, air yards per target, pressure or weather are used.
  nflverse weekly does carry `target_share` and air yards; a share-based
  volume model was considered but not implemented (§ research report).
- Anytime-TD (`tds`) projections exist, but the tracker does not settle them:
  DraftKings has no standard O/U market for non-QBs.
- The calibration map is identity: nothing has been fitted on pick outcomes
  yet. The tracker's settled picks are the intended data for that, fitted
  on earlier periods only.
