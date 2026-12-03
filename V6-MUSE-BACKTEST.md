# FanSpot NFL Prop Model V6 — Backtest Handoff for Muse

This instantiates `prop-model/docs/v6/07-MUSE-BACKTEST-SPEC.md` with V6 as it
was actually implemented. Implementation notes: `prop-model/REPORT_V6.md`.

Nothing here claims V6 beats V3, V4, V5 or the market. The question is:

> **Does V6 contain information the market does not, and is its distribution honest?**

Answer the two parts separately.

---

## 0. What is frozen

`prop-model/docs/v6/FREEZE.json`, written 2026-12-01T20:11:48Z, **before** any
2025 result existed:

| field | value |
|---|---|
| `config_hash` | `b865baa6da33` |
| `feature_hash` | `a5b057ce9895` (builder `v6-features-2`) |
| `code_tree_hash` | `8fd6f6426a098f95` (authoritative; the commit was `6fed940+dirty` at freeze) |
| train / conformal | 2016–2023 / 2024 |
| point model per stat | ElasticNet for passing_yards, receiving_yards, receptions, targets and carries; LightGBM for rushing_yards and passing_attempts |

**Rebuilding the artifacts.** They are deterministic: LightGBM with
`random_state=0, n_jobs=1`, and ElasticNet. Run
`python train_v6.py validate && python train_v6.py freeze` and check that the
hashes match.

**The 2025 confirmation has already been run once by us**
(`docs/v6/results/confirm.json`). Treat 2025 as **used**.

- The only clean forward data left is **2026 weeks 14+**.
- **2026 weeks 6–13 are development data** and cannot validate anything.
- Under spec §2 rule 2, if you find a bug, report it, and move confirmation
  to 2026 weeks 14+.

## 1. Data you need (per player-market-game row, all recorded before kickoff)

**Required columns:**
- `kickoff_utc`
- `capture_utc` (strictly earlier than `kickoff_utc`)
- `season`, `week`
- `player_id` (GSIS)
- `stat` ∈ {passing_yards, rushing_yards, receiving_yards, receptions,
  passing_attempts, targets, carries}
- `team`, `opponent`
- `line`, `over_odds`, `under_odds` (American, DraftKings)
- `actual`

**Optional:** `closing_line`, `closing_over`, `closing_under`,
`player_status_at_capture`.

**Minimum sample:** ≥ 400 decisive rows per stat across ≥ 2 seasons, with
≥ 30 % of rows from a period not used for development.

**State these gaps in the report:**
- The repository had **no pregame sportsbook lines**.
- It had **no settled picks at real lines**.
- 2026 weeks 6–13 are development data.

## 2. How to run every candidate

All commands run from `prop-model/` after `pip install -r requirements.txt`.

```bash
# M4  V6 independent — one row per line capture, each row projected AS OF its capture_utc:
python v6_backtest_rows.py --input muse_rows.csv --output v6_scored.csv
#     -> v6_mean, v6_p50, q05..q95, p_model_over, p_push, p_market_over (power), side, ev, edge_mean, edge_median

# M4 live/single-batch form (as-of timestamp is REQUIRED for v6):
python -m propmodel.cli --input batch.json --model-version v6 --as-of-ts 2026-12-05T16:00:00Z --output v6.json

# M1  V3 on corrected data (leak-free cutoff; use the capture time). V4/V5 were
#     deleted in the 2026-12 consolidation; V3 remains only as the touchdown fallback:
python -m propmodel.cli --input batch.json --as-of 2025-11-08 --model-version v3 --weights-json cache/tuned_weights_avg.json --output v3.json
```

**Baselines B1–B4.** V6 emits `baselines` (last3, last5, weighted8,
season_mean) per row through the CLI. `train_v6.py` uses the same functions,
from `propmodel/v6/models.py::add_baselines`.

**B5, EWMA(4).** Compute it on your side from the same strictly-prior series.

**K1–K4 market benchmarks:**
- **K1:** the DK line as the point projection.
- **K2:** V6 `p50` as the point projection.
- **K3:** no-vig with `power` (primary).
- **K4:** no-vig with `multiplicative`.

Do **not** run additive and Shin as separate methods: they are identical for
two-way markets. We verified a maximum difference of 0.00000.

**M5, market-informed V6** (the line as an input), was **not built**:
training it needs historical lines, which only you have. If you build it,
keep it labelled a benchmark.

## 3. Feature ablations (presets in `prop-model/presets/v6/`, hypotheses in `INDEX.json`)

```bash
python train_v6.py ablate --preset A1_no_participation          # validation seasons only (2023-24)
```

For a line-level ablation, re-freeze with the preset into a separate models
directory, then score with `v6_backtest_rows.py`. Never re-run on 2025.

| ID | preset | our validation finding (uncorrected) |
|---|---|---|
| A1 | `A1_no_participation` | **Helps.** Rushing ΔMAE +0.57 [+0.23, +0.91], passing_attempts +0.25, receptions +0.012; CRPS also improves. |
| A2 | `A2_no_snap_share` | Small help (receiving and receptions). |
| A3 | `A3_no_route_proxy` | Not run. Route participation is the snap proxy here, so this tests redundancy. |
| A4 | `A4_no_vacancy` | No effect. |
| A5 | `A5_no_team_block` | **No help; hurts receiving** (−0.05). |
| A6 | `A6_no_opponent` | No effect. |
| A7 | `A7_no_injury` | No help (passing_attempts better without it). |
| A8 | `A8_elasticnet_only`, `A8_lightgbm_only` | 2023 choice: the two are within 0.8 % on every stat. |
| A9 | — | Quantile + conformal vs V4 parametric: needs V4 distributions on your rows. |
| I1 | `I1_injury_friday_1600` | Injury availability at Friday 16:00 ET instead of kickoff − 2h. Report both policies. |

Report every ablation paired against the full model on identical rows.
Positive Δ means the removed block helped.

## 4. Eligible rows and coverage

**V6 refuses a row** with:
- fewer than 3 prior games (`INSUFFICIENT_HISTORY`);
- an unresolved or ambiguous player;
- an unknown game;
- a failed leakage stamp (`LEAKAGE: …`);
- missing prices (`missing_odds` — no pick is made).

**Report the intersection of rows where every candidate produced a
projection,** and report each candidate's coverage (rows produced ÷ rows
offered) separately (T1).

V6's training eligibility uses pregame usage only: an EWM volume of ≥ 20
attempts, ≥ 8 carries or ≥ 3 targets. It does not score rows outside that
pool differently.

## 5. Metrics (spec §5)

Never pool across stats. For each stat, report the following.

**Point:**
- MAE of the **mean** *and* of **`p50`**;
- RMSE, median absolute error, bias;
- MAE ÷ MAE(B3).

**Distribution:**
- CRPS (pinball over the 7 quantiles);
- mean pinball loss;
- 50 / 80 / 90 % coverage and width, per workload tercile;
- PIT histogram with the KS statistic.

**Probability:**
- Brier score with its decomposition (`propmodel/v6/evaluate.py::brier_decomposition`);
- log loss;
- **ΔLL vs the no-vig market (`power`)** with a paired, game-clustered
  bootstrap CI (`incremental_log_loss`). **This is the primary endpoint.**
- calibration slope and intercept;
- a 10-bin reliability diagram **with bin counts**;
- ECE as a diagnostic only.

**Sportsbook-relative:**
- record and ROI at the recorded odds, plus a standardized −110 ROI
  (state the assumption);
- coverage and abstention rate;
- results per side and per |p − 0.5| bucket;
- CIs clustered by game (primary) and by player.

**Inference:**
- paired comparisons on identical rows;
- Diebold–Mariano with cluster-robust variance (`diebold_mariano`);
- wild cluster bootstrap when there are fewer than about 50 game clusters;
- Holm within each stat family (`holm`);
- White's Reality Check across the whole configuration list.

**Calibration (T7).** Export the settled picks as `kickoff, stat, p, won,
p_market, week`, with pushes omitted and `p` = the model's P(win | no push)
for the picked side. Then run
`python calibrate.py evaluate --csv picks.csv --out report.json`. It
walk-forward-fits every method on strictly earlier weeks and reports
out-of-sample Brier, log loss and slope against both raw and market.

## 6. Leakage checks to run independently (spec §6)

1. Perturb the target game's statistic: the projection must not change.
   Ours: `tests/test_v6_leakage.py`.
2. Perturb any later game: the projection must not change.
3. Perturb an earlier game: the projection must change.
4. Timestamps: `capture_utc < kickoff_utc` (the scorer refuses violations)
   and `as_of_utc == capture_utc`.
5. Same-week games: a Sunday 1 pm target may use Thursday's game but not
   that Sunday's night game. This is tested in `cut_frames`.
6. Zero out `spread_line` and `total_line`: V6 never reads them, so nothing
   may change.
7. V6 never reads `participation`. Route participation is the snap-share
   proxy (`integrity.route_source = "proxy_snap"`).

## 7. Tables to return (spec §7)

- **T1** coverage
- **T2** point accuracy, with `MAE(p50)` next to `MAE(mean)` and the DK line
- **T3** distribution
- **T4** probability vs market (the decisive table)
- **T5** ablations
- **T6** side selection
- **T7** calibration
- **T8** failed experiments (**mandatory**)

Return them as CSV and Markdown, together with the `FREEZE.json` that was in
force and the full configuration list.

## 8. Interpretation rules (spec §8)

1. Only a negative ΔLL vs the no-vig market with a CI excluding 0, **on
   untouched data (2026 weeks 14+)**, counts as a positive result.
2. A better MAE than the line without a better `MAE(p50)` reflects the
   mean/median gap, not skill.
   - V6's **passing-yards mean is biased high** (+5 to +13). Its p50 is not.
3. A better MAE than V5 with a CI spanning 0 is a null result.
   - Our own V6-vs-V5 result on V5's walk-forward rows is null after Holm,
     except receptions in 2025 (adjusted p = 0.04).
4. A blend that improves monotonically toward the market has an optimal
   model weight of zero. Report the shape of the curve.
5. Label 2026 weeks 6–13 **development**.
6. Do not report a pooled MAE.

## 9. What to send back

- The eight tables.
- The FREEZE.json in force.
- Every configuration evaluated.
- The settled-pick CSV (calibration format).
- One paragraph each on **information**, **distribution honesty**,
  **calibration** and **profitability**, kept separate.
