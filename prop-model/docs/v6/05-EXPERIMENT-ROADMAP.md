# FanSpot V6 — Experiment Roadmap

Ordered by **expected information gain per unit of work**, not by ambition.
E0–E2 are cheap and can invalidate everything downstream; run them first.

Global rules for every experiment:

- **Identical rows** across all candidates. Coverage reported separately.
- **Chronological only.** Train on prior seasons/weeks; no random folds.
- **Per-stat reporting.** No pooled MAE.
- **Paired, game-clustered** bootstrap (2,000 reps) for every Δ; report the CI.
- **Log every configuration ID evaluated**, including abandoned ones, in
  `docs/v6/experiment_log.jsonl`.
- **Confirmation set = 2025.** Evaluated **once**, after the configuration is
  frozen. 2026 weeks 6–13 are never used for validation.
- Significance: Holm-adjusted within each stat's family; White's Reality Check
  across the full configuration set for the headline claim.

---

## E0 — Harness validation (blocking)

| | |
|---|---|
| **Hypothesis** | The existing evaluation harness reproduces the reported numbers, and the new one agrees with it on the incumbent. |
| **Datasets** | The V5 evaluation row set (`eval_out/`), cached weekly frame, `schedules`. |
| **Features** | None (no modelling). |
| **Architecture** | None. |
| **Baseline** | V5 report's numbers. |
| **Configuration** | Re-run `eval_v5.py` on the frozen tree; then run the new `v6/evaluate.py` on the same rows. |
| **Evaluation** | Compare per-stat MAE, n, bias, and the DK-line-as-point MAE. Assert the EV-equality identity on 200 price pairs. Assert `point_blend` monotonicity. |
| **Success** | DK-line MAE = 14.40 ± 0.05 on the V5 row set; per-stat MAEs within 0.1 of `REPORT_V5`; EV identity holds to 1e-12; the additive decomposition `err = d_att + d_eff + inter` holds to 1e-9. |
| **Failure** | Any of the above. **Stop and fix the harness before any modelling.** Do not proceed with a harness that cannot reproduce a known number. |
| **Cost** | **S** — 1 day. |
| **Depends on** | Nothing. |
| **If it fails** | The evaluation is wrong, not the model. Re-derive the row set, check the `(season, week)` cutoff, and re-check the line join. |

## E1 — What is the actual null? Baseline bake-off

| | |
|---|---|
| **Hypothesis** | V3/V4/V5 do not beat simple baselines on identical rows (extends `REPORT_honest`, which showed this on 2023–25 dev). |
| **Datasets** | 2019–2024 weekly stats, `schedules`. |
| **Features** | Only lagged history. |
| **Architecture** | Baselines only: last-3, last-5, weighted-8, season-to-date, EWMA(4), EWMA(8), V3, V4, V5, DK line as point, and the **model's own p50**. |
| **Baseline** | Season-to-date mean (the strongest simple baseline in the replication study). |
| **Configuration** | One fixed window per baseline; no tuning. |
| **Evaluation** | Per-stat MAE / RMSE / bias, paired cluster bootstrap vs the season mean. |
| **Success** | Establishes the true reference. **No model passes or fails here** — the experiment's success is producing a stable baseline table that later experiments are measured against. |
| **Failure** | Baselines are unstable across years → the sample is too small for the per-stat comparisons planned later; consolidate stats or extend history before continuing. |
| **Cost** | **S** — 1 day. |
| **Depends on** | E0. |
| **If it fails** | Re-read §4.1 of the research report: the replication already suggests recent-form forecasts lose to a season mean. If that holds, V6's first job is to beat the season mean, not V5. |

## E2 — Recency half-life

| | |
|---|---|
| **Hypothesis** | `volume_halflife=4.0` and `efficiency_halflife=10.0` are too aggressive; a longer half-life improves point accuracy (research report §4.1). |
| **Datasets** | 2019–2024. |
| **Features** | Volume and efficiency only (no new features) — this isolates the window question. |
| **Architecture** | V4 point engine, half-lives as parameters. |
| **Baseline** | V4 default (4.0 / 10.0) and season-to-date mean. |
| **Configuration** | Grid: volume ∈ {4, 8, 12, 16} × efficiency ∈ {6, 10, 16, 24} = 16 configs, **one stat at a time**, selected on 2022–2023, reported on 2024. |
| **Evaluation** | Per-stat MAE, paired bootstrap; report the whole surface, not just the winner. |
| **Success** | A half-life ≥ 8 improves MAE by ≥ 1 % on ≥ 3 of 5 stats with CIs excluding 0, and the improvement replicates on 2024. |
| **Failure** | No configuration beats the default outside noise → keep the defaults and record that recency tuning is exhausted. |
| **Cost** | **S** — 1–2 days (16 configs × 5 stats is cheap). |
| **Depends on** | E1. |
| **If it fails** | Move to E3. Do not expand the grid — 16 configs is already at the edge of what the sample supports. |

## E3 — The role/participation block (highest expected value)

| | |
|---|---|
| **Hypothesis** | Snap share, route participation, depth-chart rank, and availability add point accuracy, concentrated in receiving and rushing (research report §2.2, R1). |
| **Datasets** | 2019–2024 stats + `snap_counts` (2013+) + `depth_charts` + `injuries` + `participation` where available. |
| **Features** | Tier 1 block only: `snap_share_*`, `route_participation_*`, `depth_rank*`, `injury_*`, shares (`target/carry/rz/gl`), team block, rest/travel. 39 columns total. |
| **Architecture** | ElasticNet on the full matrix vs ElasticNet on the V5-equivalent subset. |
| **Baseline** | V5 point projections and E1's best baseline, same rows. |
| **Configuration** | Ablation ladder: (a) V5 features only, (b) + snap block, (c) + route block, (d) + depth/injury, (e) + team block, (f) all. Six fits per stat. |
| **Evaluation** | Per-stat ΔMAE vs (a), game-clustered CI, and coverage of the 80 % interval. |
| **Success** | ≥ 1 % MAE improvement on receiving **and** rushing, CIs excluding 0, replicated on 2024. Secondary: improved tail calibration (coverage closer to 0.80 in the high-workload bucket). |
| **Failure** | No stat improves → the "missing information" hypothesis is wrong for this data; move to E6 (probability) and accept that the point forecast is at its ceiling. |
| **Cost** | **M** — 4–6 days (id joins, two depth-chart schemas, availability policy). |
| **Depends on** | E0, E1. |
| **If it fails** | Check the join quality first (PFR→GSIS null rate, route-participation coverage). A failed join looks exactly like a useless feature. |

## E4 — Point-model geometry

| | |
|---|---|
| **Hypothesis** | A small-capacity GBDT adds non-linear signal over ElasticNet, or it does not — either answer is useful and both are cheap. |
| **Datasets** | 2019–2024, E3's best feature set. |
| **Architecture** | ElasticNet vs LightGBM point vs a 50/50 average. |
| **Baseline** | E3's ElasticNet. |
| **Configuration** | 6 configs per stat: ElasticNet(α ∈ {0.003, 0.01, 0.03}) and LightGBM(`num_leaves` ∈ {7, 15}) at fixed `min_child_samples=40`. |
| **Evaluation** | Per-stat MAE and RMSE, paired bootstrap; permutation importance for the top 10 features. |
| **Success** | LightGBM beats ElasticNet by ≥ 1 % on ≥ 2 stats with CIs excluding 0 **and** the gain survives on 2024. |
| **Failure** | No gain → ship ElasticNet. It is cheaper, interpretable, and its coefficients are the model documentation. |
| **Cost** | **S** — 2 days. |
| **Depends on** | E3. |
| **If it fails** | Do not escalate to XGBoost/CatBoost. The likely explanation is that the signal is linear and the sample is small; a third library will not change either. |

## E5 — Distribution

| | |
|---|---|
| **Hypothesis** | Quantile + conformal gives better CRPS and coverage than V4's parametric families. |
| **Datasets** | 2019–2024. |
| **Architecture** | (a) V4 gamma/NB blend with fitted `sd_scale`; (b) LightGBM quantile α-grid; (c) (b) + split conformal. |
| **Baseline** | (a) — the incumbent. |
| **Configuration** | 7 quantiles; conformal block = the most recent 40 % of the training window. |
| **Evaluation** | CRPS, pinball loss, 50/80/90 coverage and width, PIT histogram (KS), coverage by workload tercile. |
| **Success** | CRPS improves ≥ 2 % on ≥ 3 stats, **and** 80 % coverage lands in [0.76, 0.84] for every stat, **and** coverage spread across workload terciles narrows vs (a). |
| **Failure** | Coverage outside band or CRPS worse → keep V4's families and fix the `sd_scale` per workload bucket instead. |
| **Cost** | **M** — 3 days. |
| **Depends on** | E4 (feature set), E1. |
| **If it fails** | The likely cause is the discrete stats; split the verdict by family rather than abandoning quantiles for yards. |

## E6 — Does the model know anything the market does not? (decisive)

| | |
|---|---|
| **Hypothesis** | V6's independent probabilities beat no-vig market probabilities on log loss. **This is the experiment that decides whether the product is an edge finder.** |
| **Datasets** | Muse's line-level rows (model rows + recorded DK line and both prices). Required columns: `kickoff, stat, actual, line, over_odds, under_odds, week`. |
| **Features** | E4's production set. |
| **Architecture** | V6 probabilities (raw and per-stat calibrated) vs no-vig market, using `power` and `multiplicative` de-vig. |
| **Baseline** | No-vig market probability. |
| **Configuration** | Calibration: platt, beta. De-vig: power, multiplicative. Four combos per stat. |
| **Evaluation** | Δ log loss (model − market), paired game-clustered bootstrap; Brier decomposition; calibration slope. |
| **Success** | Δ log loss < 0 with a CI excluding 0 on ≥ 4 of 5 stats, **and** on the 2025 confirmation set specifically. |
| **Failure** | Δ ≥ 0 or CI spans 0 → the model has no information the market lacks. Report it. The product becomes "distribution + disagreement detector", not "edge finder". |
| **Cost** | **S** — 1 day of compute, gated on Muse delivering lines. |
| **Depends on** | E5, Muse data. |
| **If it fails** | Do **not** search for a subset where it works. That is the data-snooping trap V5 nearly fell into. The correct next step is to test whether the *disagreement* (model vs market) is informative even when the level is not — a different, one-shot hypothesis. |

## E7 — Tier 2 feature expansion

| | |
|---|---|
| **Hypothesis** | Expected-yards (YOE), pressure, CPOE/aDOT, and scheme features add incremental accuracy beyond Tier 1. |
| **Datasets** | 2022–2024 for FTN; 2018–2024 for PFR advanced; 2016–2024 for NGS; 2009+ for `ff_opportunity`. |
| **Architecture** | ElasticNet + the E4 winner, with block-wise forward addition. |
| **Baseline** | E4's model. |
| **Configuration** | One block at a time: YOE → pressure → NGS → FTN → participation-coverage. Five additions per stat. |
| **Evaluation** | Per-stat ΔMAE, Holm-adjusted within the block family (5 tests per stat). |
| **Success** | At least one block gives a Holm-adjusted p < 0.05 improvement on ≥ 2 stats. |
| **Failure** | No block survives correction → document and stop; the Tier 1 set is the model. |
| **Cost** | **M** — 4 days. |
| **Depends on** | E4. |
| **If it fails** | Check that the short history (2022+) is not the cause: re-run the FTN block on 2022–2024 only and compare within that window. |

## E8 — Availability and vacated opportunity

| | |
|---|---|
| **Hypothesis** | Pregame availability and vacated-opportunity features reduce the tail error that dominates the V5 passing failures (REPORT_V5 §4.2). |
| **Datasets** | 2019–2024 + `injuries` + `rosters_weekly`. |
| **Features** | `injury_status`, `vacated_targets_share`, `vacated_carries_share`, `target_share_vacated_adj`. |
| **Baseline** | E4's model without them. |
| **Configuration** | Two availability policies: Friday-report and kickoff−2h. Both reported. |
| **Evaluation** | ΔMAE overall **and** on the subset where a teammate is `Out`; coverage in that subset; bias on the "not last starter" QB group. |
| **Success** | ≥ 10 % MAE reduction on the teammate-out subset, and the QB-not-last-starter bias shrinks toward 0 without the ad-hoc `qb_relief_prob=0.40` mixture. |
| **Failure** | No improvement → the injury data does not carry usable pregame signal at the available timestamp resolution; revert to the V5 mixture but document it as a heuristic. |
| **Cost** | **M** — 3 days. |
| **Depends on** | E3. |
| **If it fails** | The most likely cause is the missing timestamps (§02 #4). Test the kickoff−2h policy separately before concluding. |

## E9 — Team-share reconciliation

| | |
|---|---|
| **Hypothesis** | Constraining projected target/carry shares to sum to ≤ 1 improves accuracy, especially for low-usage players. |
| **Datasets** | 2019–2024. |
| **Baseline** | Same model without the constraint. |
| **Configuration** | Post-hoc renormalisation of shares before volume conversion (architecture §9). |
| **Evaluation** | ΔMAE overall and for players projected under 3 targets; bias by usage tercile. |
| **Success** | Improves the low-usage tercile without degrading the high-usage tercile beyond noise. |
| **Failure** | No effect → drop it; the individual share models already respect the constraint implicitly. |
| **Cost** | **S** — 1 day. |
| **Depends on** | E3. |
| **If it fails** | Do not escalate to a Dirichlet model. The evidence for the joint architecture was never there. |

## E10 — Where should the shrinkage go? (the honest direct-vs-decomposed test)

| | |
|---|---|
| **Hypothesis** | Component-specific shrinkage (EB on efficiency only) is responsible for the differences attributed to "decomposition" in V3–V5; a shrunk direct model is at least as good. |
| **Datasets** | 2019–2024. |
| **Architecture** | (a) direct k-game mean (no shrinkage); (b) direct + EB toward a position prior; (c) volume × shrunk efficiency (V4); (d) V4 with matched windows; (e) direct + component features. |
| **Baseline** | (a). |
| **Configuration** | One fixed window set per variant; the point is the *structure*, not tuning. |
| **Evaluation** | Per-stat MAE, paired bootstrap; bias by usage tercile. |
| **Success** | Confirms the identity (c) vs (d) differ only by window effects, and identifies which variant wins — **any** of these outcomes is informative and this experiment cannot really "fail". |
| **Failure** | Variants that should be mathematically identical differ → a bug in the harness (go back to E0). |
| **Cost** | **S** — 1 day. |
| **Depends on** | E0. |
| **If it fails** | E0 was not actually passed. Re-check. |

## E11 — Replace the QB role mixture

| | |
|---|---|
| **Hypothesis** | Depth-chart rank + availability dominate V5's "was the team's attempts leader last game" heuristic, and the 0.40 / 0.15 mixture constants can be retired. |
| **Datasets** | 2019–2024 (+ 2025 for depth charts). |
| **Baseline** | V5 default (`qb_role_mixture=True`). |
| **Configuration** | (a) V5 mixture, (b) no mixture, (c) mixture replaced by an explicit `expected_starter` feature, (d) (c) with the mixture retained only for genuinely uncertain starters. |
| **Evaluation** | Passing MAE, bias on the `was_team_last_starter=False` subset, and coverage of the 80 % interval for QBs. |
| **Success** | (c) or (d) matches or beats (a) with a CI excluding 0 on bias, and removes a hand-fitted constant. |
| **Failure** | (a) wins → keep the mixture, but publish its CI so its uncertainty is on the record. |
| **Cost** | **S** — 1 day. |
| **Depends on** | E8. |
| **If it fails** | Keep V5's behaviour and add a regression test pinning it. |

## E12 — Market-informed benchmarks (not a model improvement)

| | |
|---|---|
| **Hypothesis** | Market blending improves accuracy **only** by moving toward the benchmark; the optimal independent-model weight is 0 (research report §1.2). |
| **Datasets** | Muse lines. |
| **Baseline** | No-vig market, V6 independent, and the pure line. |
| **Configuration** | w ∈ {0, 0.25, 0.5, 0.75, 1.0} for `point`, `prob_linear`, `logit_pool`; de-vig ∈ {power, multiplicative}. **Do not** run additive/shin — they coincide with these on two-way markets. |
| **Evaluation** | Per-stat MAE and CRPS as a function of w; check for an **interior** minimum. |
| **Success** | An interior minimum with a CI excluding both endpoints **would** be evidence of complementary information. That is the only positive result this experiment can produce. |
| **Failure** | Monotone toward w=1, as in V5 → publish that the blend is an interpolation artefact and stop producing blend variants. |
| **Cost** | **S** — 1 day. |
| **Depends on** | E6. |
| **If it fails** | Nothing to fix. The result is the result. |

---

## Holdout protocol (applies to all)

1. Before E6, write `docs/v6/FREEZE.json`:
   `{config_hash, feature_list_hash, code_commit, training_end, calibration_end}`.
2. Run the confirmation set **once**. Any change after that invalidates it and
   requires a new confirmation set (2026 weeks 14+).
3. Keep `experiment_log.jsonl` with one record per configuration evaluated:
   `{id, stat, hypothesis, config_hash, n_train, n_eval, metric, delta, ci}`.
4. Report the number of configurations in every headline table. If it is not
   reported, the p-value is not interpretable.

## Expected total cost

| Phase | Experiments | Days |
|---|---|---:|
| Harness + baselines | E0, E1, E2 | 3–4 |
| Information | E3, E8, E9, E11 | 8–11 |
| Models | E4, E5, E10 | 6 |
| Expansion | E7 | 4 |
| Decision | E6, E12 | 2 |
| **Total** | | **~25 engineer-days** |

Anything beyond this is a different project and needs a different
justification.
