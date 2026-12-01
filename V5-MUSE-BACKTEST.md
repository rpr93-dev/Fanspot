# NFL Prop Model V5 — Backtest Handoff for Muse

Self-contained instructions for evaluating V5 against V3/V4 at recorded
DraftKings lines. Nothing here claims V5 is profitable or better; local
evidence is point-accuracy only (no lines in the repo). Full research
detail: `prop-model/REPORT_V5.md`.

## 0. First: re-run V3 and V4 with corrected data handling

The CLI as-of cutoff leaked the target game's stats (synthetic Tuesday
dates; root cause and fix in REPORT_V5 §1–2). **All prior CLI-based V3/V4
results are contaminated; regenerate them before comparing.**

- Pull the current tree; the CLI now dates rows from the real nflverse
  schedule (`cache/meta/schedule_games.pkl`, auto-downloaded; or
  conservative week-end dates offline).
- Prefer `--as-of-ts <prediction timestamp>` (UTC ISO) over `--as-of`: stats
  become usable only at kickoff + 4 h, so same-day earlier games and the
  target game can never enter. Use the timestamp at which a real pregame
  prediction would have been made (e.g. the DK line capture time).
- Sanity check you can run: change the target game's stat in your input
  frame → the projection must not change (`tests/test_leakage.py` does this
  for V3/V4/V5).

## 1. How to run

```bash
cd prop-model
# All three versions in one run (each target emitted once per version):
.venv/bin/python -m propmodel.cli --input batch.json --as-of-ts 2026-11-29T15:00:00Z \
   --model-version all --weights-json cache/tuned_weights_avg.json --output out.json
# V5 only, with a variant preset and (optionally) a calibration map:
.venv/bin/python -m propmodel.cli --input batch.json --as-of-ts ... --model-version v5 \
   --v5-config presets/v5/market_logit_pool_050.json --calibration cal.json --output v5.json
```
Batch row: `{player, stat, team, opponent, line, over_odds, under_odds, market_stat?, status?, role?}`
— line and BOTH American prices as recorded before the prediction time.

V5 rows: `model_version: "v5"`, projection fields as V3/V4, and the `v4`
block (dist, flags, config_hash, `adaptive`, `qb_role_mixture`,
`passing_diagnostics`) plus `market` when priced:

| market field | meaning |
|---|---|
| `p_model_over` | independent model P(over \| no push) |
| `p_market_over` | no-vig market P(over) (`devig_method`) |
| `p_used_over` | probability used for the side (blend if configured) |
| `p_win_raw` / `p_win_cal` | picked side, uncalibrated / calibrated (null if no map) |
| `ev_raw` / `ev_cal` | EV per unit at the recorded price |
| `break_even`, `edge`, `edge_z`, `prob_edge` | as named |
| `integrity_reasons` / `stat_reasons` | data-integrity failures (always enforced) / statistical gates hit |
| `playable`, `confidence` (`uncalibrated` until calibrated), `headline`, `headline_status` | |

## 2. What changed V4 → V5

| Change | Default | Evidence |
|---|---|---|
| Leakage-safe dates + single cutoff choke point (affects V3/V4/V5) | on | tests (REPORT_V5 §2) |
| Integrity vs statistical gates split; statistical gates OFF; uncertainty widens distribution | on | Muse wks 6–13 (development-informed) |
| QB role mixture (not team's last-game attempts leader → 40 % relief-volume component) | on | dev-fitted; consistent bias removal in 3 splits; MAE CIs vs V4 span 0 |
| Passing diagnostics on every QB row | on | — |
| Adaptive efficiency (change-point) | **off** | no local benefit |
| Market blends (point / prob_linear / logit_pool) | off (weight 0) | needs your lines |
| De-vig methods (multiplicative / additive / power / Shin) | multiplicative | needs your lines |
| Calibration (platt / beta / isotonic / shrink / hierarchical / market) | none shipped | needs settled picks |
| Residual market-relative models | not shipped | needs your lines |
| Headlines only with a fitted calibration map | on | V4 headlines 18–22 |

Rushing and all non-QB stats are **identical to V4** by default.

## 3. Requested evaluations

Identical eligible rows for every model; report coverage differences
separately. Chronological walk-forward. Treat **weeks 6–13 as
development-informed**; reserve weeks you have not yet looked at (and/or a
prior season) as the final holdout and evaluate it **once**.

1. **V3, V4 (corrected data)**, V5 default, last-5, weighted-8 (half-life 8).
2. **Market-only benchmarks:** DK line as point projection; implied and
   no-vig probabilities with each de-vig method (`presets/v5/devig_*.json`).
3. **V5 market-blended variants:** `presets/v5/market_{point,prob_linear,logit_pool}_{025,050,075,100}.json`
   (for prob_linear / logit_pool, 100 = market only and must reproduce the no-vig benchmark; point_100 centres the model distribution on the line).
4. **Calibration:** export your settled V4/V5 picks as CSV
   (`kickoff, stat, p, won, p_market, week`; pushes omitted; `p` = `p_win_raw`)
   and run `python calibrate.py evaluate --csv picks.csv --out report.json`.
   It walk-forward-fits every method on strictly earlier weeks and reports
   out-of-sample Brier / log loss / ECE / reliability / slope & intercept vs
   raw and vs the no-vig market. Then, if one helps out-of-sample:
   `calibrate.py fit --method <m> --train-through <date before the period> --out cal.json`
   and re-run the CLI with `--calibration cal.json` for that period only
   (the CLI refuses a map trained past the cutoff).
5. **Residual models** (`propmodel/v5/residual.py`): build rows with
   `p_market_over`, `over_won`, `actual`, `line` and the features listed in
   `DEFAULT_FEATURES` from each V5 row, run `residual.walk_forward(rows,
   "logistic")` and `"linear"`. Report whether out-of-sample log loss beats
   the no-vig market; if coefficients shrink to (market slope 1, features 0),
   report that the independent features add nothing.
6. **Playable-gate ablations:** `gates_all_off` (default), `gates_v4_default`,
   `gates_v4_minus_extreme`, `gates_v4_minus_role`, `gates_v4_minus_thin`,
   `gates_ev_only_003`, `gates_calibrated_edge_002` (needs `--calibration`),
   `gates_role_block`, `sens_min_ev_{00,02,05,08}`, `sens_max_prob_edge_{08,12,25}`.
   Your historical playable rules: please send their definitions; if their
   inputs exist pregame we will encode them as presets.
7. **Passing:** V5 vs `passing_no_qb_mixture` (= V4 passing) vs
   `passing_adaptive_efficiency`. Using `passing_diagnostics`, score
   `projected_attempts` vs actual attempts and `projected_efficiency` vs
   actual YPA separately, split by `was_team_last_starter`, `starts_last8`,
   `team_qb_changes_last8`.
8. **Rushing:** V3 vs V4/V5 rushing (identical by default) with a per-rule
   breakdown of which V4 gates removed rushing picks, results by side
   (over/under), and by edge_z bucket — to test whether V4 rushing's raw
   result comes from side selection on a skewed distribution rather than
   better projections (local point accuracy is NOT better than V3's).
9. Remaining experiments (`presets/v5/INDEX.json` gives each hypothesis):
   `exp_winsorize`, `exp_pure_gamma`, `exp_pure_normal`, `exp_volume_hl8`,
   `exp_adaptive_all`.

## 4. Metrics to return

**Projections:** MAE, RMSE, bias, per-stat; improvement over last-5,
weighted-8, and the DK line as point benchmark.

**Probabilities:** Brier, log loss, ECE, reliability diagrams (10 bins),
calibration slope & intercept, predicted-vs-realized buckets, and
**incremental log-loss vs no-vig market probabilities** — raw and calibrated.

**Sportsbook-relative:** raw & playable records, recorded-odds ROI,
standardized −110 ROI, coverage, abstention rate, per stat, per week,
headline results (and how often V5 reports none), 95 % CIs clustered by game
and by player, all on identical eligible rows.

**Report failed experiments**, sample sizes, and keep retrospective
backtests distinct from the prospective tracker (`/api/prop-tracker`,
verified-only by default).

## 5. Known limitations

No lines or settled picks in the repo (no fitted calibration or residual
coefficients); QB-mixture and shrinkage constants rest on small dev
samples; adaptive efficiency and closing-line game script showed no local
gain; the Muse V4 report was not available to us — only the brief's summary.
