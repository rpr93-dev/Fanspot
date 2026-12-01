# FanSpot V6 — Recommended Model Architecture

---

## 1. Design principles

1. **One target, one model.** The production point forecast is *direct*
   (target = the stat). Components are features, not a product. This follows
   from the identity in `01-RESEARCH-REPORT.md` §3.1: with matched windows the
   product *is* the direct mean, so a decomposed architecture buys no
   representational power and only adds places to put asymmetric shrinkage.
2. **Estimate the distribution, not just its centre.** All probabilities come
   from a forecast distribution; there is no separate "confidence" score.
3. **Everything is chronological.** No random folds, no calibration fitted on
   the future, no scaler fitted on the full frame.
4. **Two models, reported separately.** `independent` never sees a line.
   `market_informed` may. Only the first is evidence about football.
5. **Small capacity.** ~2–15k rows per stat does not support deep models or
   large feature counts.

---

## 2. Pipeline

```
                    ┌──────────────────────────────────────────┐
  nflverse (cut at   │ 1. POINT-IN-TIME FEATURE BUILDER         │
  kickoff_utc)  ───► │    team block │ player block │ opponent  │
                    └───────────────────┬──────────────────────┘
                                        │  X (39 cols/row)
                    ┌───────────────────▼──────────────────────┐
                    │ 2. POINT MODEL (per stat)                │
                    │    ElasticNet  +  LightGBM point          │
                    └───────────────────┬──────────────────────┘
                                        │  μ̂
                    ┌───────────────────▼──────────────────────┐
                    │ 3. DISTRIBUTION (per stat)               │
                    │    LightGBM quantile α-grid → sort →      │
                    │    split-conformal per interval           │
                    └───────────────────┬──────────────────────┘
                                        │  F̂
                    ┌───────────────────▼──────────────────────┐
                    │ 4. PROBABILITY AT THE LINE               │
                    │    push-aware: P(over|no push)            │
                    └───────────────────┬──────────────────────┘
                                        │  p_raw
                    ┌───────────────────▼──────────────────────┐
                    │ 5. CALIBRATION (per stat, chronological) │
                    └───────────────────┬──────────────────────┘
                                        │  p_cal
                    ┌───────────────────▼──────────────────────┐
                    │ 6. SELECTION: max EV at the recorded price│
                    │    (never max p, never raw edge)          │
                    └──────────────────────────────────────────┘
```

---

## 3. Stage 1 — point-in-time feature builder

**Contract**

```python
@dataclass(frozen=True)
class Target:
    player_id: str          # GSIS
    stat: str               # "passing_yards" | ...
    team: str               # 3-letter, current
    opponent: str
    kickoff_utc: datetime   # REQUIRED; nothing works without it
    line: float | None
    over_odds: int | None
    under_odds: int | None
    as_of_utc: datetime     # when the prediction is made

def build_features(target: Target, frames: Frames) -> FeatureRow: ...
```

**Guarantees the builder must provide**

1. It never reads a row whose `available_at >= target.as_of_utc`.
2. It returns, alongside the values, `available_at` for every column.
3. It is a pure function of `(target, frames)` — same inputs, same row,
   bit-for-bit.
4. It refuses (raises) rather than guessing when a required timestamp is
   missing.

**Handling games inside the same NFL week.** Thursday, Sunday 1pm/4pm, Sunday
night, Monday and international games are all in one `week`. Two consequences:

- A player's own history is unambiguous: filter by **his** kickoffs.
- *Team-level* aggregates must be filtered by **that team's** kickoffs, not by
  week number. A Monday-night team has zero completed games for a Sunday-1pm
  target in the same week; a Thursday team has one.
- `as_of_utc` is the single cut. Do **not** add a separate week-based cut on
  top: V5's fix deliberately reduced this to one choke point
  (`schedule.available_before`), and that property must be preserved
  (`tests/test_leakage.py` asserts it for V3/V4/V5).

**Preserve V5's cutoff semantics exactly:** a completed game becomes available
at `kickoff + 4h`. Do not "improve" this to `kickoff + 3h` without a test;
the box score may not exist yet.

---

## 4. Stage 2 — point model

Two models per stat, both on the same feature matrix:

### 4.1 ElasticNet (primary, interpretable)

```python
from sklearn.linear_model import ElasticNet
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.impute import SimpleImputer

def point_enet():
    return make_pipeline(
        SimpleImputer(strategy="median"),      # fitted inside the fold
        StandardScaler(),
        ElasticNet(alpha=0.01, l1_ratio=0.3, max_iter=5000, random_state=0),
    )
```

Why: with 39 features and 2–15k rows, a linear model with L1+L2 is the honest
test of "is there a linear signal at all". If it cannot beat the incumbent,
a GBDT will only overfit.

### 4.2 LightGBM point (non-linearity check)

```python
from lightgbm import LGBMRegressor

def point_gbm():
    return LGBMRegressor(
        objective="regression", n_estimators=600, learning_rate=0.03,
        num_leaves=15, max_depth=4, min_child_samples=40,
        subsample=0.8, subsample_freq=1, colsample_bytree=0.7,
        reg_lambda=1.0, random_state=0, verbose=-1,
    )
```

Categorical columns: `position` (already split by stat), `roof`
(`outdoors/dome/closed/open`), `surface`, `team` (target-encoded with EB
shrinkage, **not** one-hot: 32 teams × ~2k rows is too many dummies).
LightGBM's native categorical support is acceptable; declare them with
`categorical_feature=[...]`.

**These are starting configurations, not tuned optima.** The hyperparameter
search in E4 is deliberately tiny (3 values of `num_leaves`, 2 of
`min_child_samples`), chosen because a wider search cannot be justified at
this sample size.

---

## 5. Stage 3 — distribution

### 5.1 Quantile regression

Fit one model per α ∈ {0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95}:

```python
LGBMRegressor(objective="quantile", alpha=a, **capacity_params)
```

Pinball loss:

```
ρ_α(y, q) = (y − q)·α          if y ≥ q
          = (q − y)·(1 − α)    if y < q
```

**Monotonicity repair.** Independently fitted quantiles can cross. Sort them
per row:

```python
Q = np.sort(np.column_stack([q05, q10, q25, q50, q75, q90, q95]), axis=1)
```

Sorting is the standard, cheap, and (for these α) adequate fix; it makes the
implied CDF monotone by construction.

### 5.2 Split conformal (coverage guarantee)

For each interval `[q_lo, q_hi]` at level `1−α`:

```
E_i = max(q_lo(x_i) − y_i, y_i − q_hi(x_i))     on a chronological calibration block
d   = the ⌈(n+1)(1−α)⌉-th smallest E_i
C(x) = [q_lo(x) − d, q_hi(x) + d]
```

This yields marginal coverage ≥ `1−α` in finite samples under exchangeability
(Romano, Patterson & Candès 2019). Exchangeability is violated by time series,
so **the calibration block must be recent and the reported coverage must be
measured on a later block** — treat the guarantee as approximately valid and
verify empirically.

### 5.3 Discrete stats

- **Yards** (passing/rushing/receiving): continuous quantiles, as above.
- **Receptions / TDs**: keep a **negative-binomial** family (V4 already has
  `negbin_pmf`) and calibrate its dispersion, because interpolation between
  quantiles is worst exactly where these markets live (0 and 1). Use the
  quantile model as a check, not the production path.

### 5.4 CRPS (evaluation)

For an empirical/quantile forecast with sorted quantiles `q_1..q_K` at levels
`τ_k`, use the pinball approximation:

```
CRPS ≈ (2/K) Σ_k ρ_{τ_k}(y, q_k)
```

which is exact in the limit of dense quantiles and adequate for K = 7–19. The
exact definition for a CDF `F`:

```
CRPS(F, y) = ∫ (F(z) − 1{z ≥ y})² dz
```

---

## 6. Stage 4 — probability at the line

Push-aware, derived only from the forecast CDF:

```
F      = empirical CDF from the (sorted, conformal-adjusted) quantiles
L      = line
F_lo   = F(L − ε),  F_hi = F(L + ε)        # ε = 0.5 for integer lines, else 0
p_push = F_hi − F_lo
p_over = (1 − F_hi) / (1 − p_push)
p_under= F_lo / (1 − p_push)
```

For continuous yards markets with a half-point line, `p_push = 0` and
`p_over = 1 − F(L)`. For integer lines, the push mass is real and must not be
folded into the win probability.

**No separate confidence label.** V4's confidence buckets were shown to be
non-discriminative (`REPORT_honest` §6.4); V6 must not reintroduce one.

---

## 7. Stage 5 — calibration

Per stat, chronological, expanding:

| method | form | when |
|---|---|---|
| `platt` | `logit p' = a + b·logit p` | default; robust at n ≥ 200 |
| `beta` | `logit p' = a + b·ln p + c·(−ln(1−p))` | preferred when n ≥ 500 (Kull et al. 2017) |
| `isotonic` | monotone step (PAV) | only n > 1,000 |
| `shrink` | `p' = 0.5 + λ(p − 0.5)` | diagnostic only |
| `market` | `logit p' = a + b·logit p + c·logit p_mkt` | **diagnostic only** — never the reported model |

Reuse `propmodel/v5/calibration.py` as-is: `fit`, `apply`, `walk_forward`,
`metrics`, `save`/`load`, and the `trained_through` refusal are all correct and
tested. Do not rewrite it.

**What must change:** the *primary metric*. Report
`Δ log loss = LL(model) − LL(no_vig_market)` with a game-clustered paired
bootstrap CI. A negative value with a CI excluding zero is the only evidence
that the model adds information. ECE may be reported as a diagnostic.

---

## 8. Stage 6 — selection

```python
p_over, p_under, p_push = probabilities_at_line(dist, line)
ev_o = p_over  * (1 - p_push) * payout(over_odds)  - (1 - p_over  * (1 - p_push) - p_push)
ev_u = p_under * (1 - p_push) * payout(under_odds) - (1 - p_under * (1 - p_push) - p_push)
side = "over" if ev_o >= ev_u else "under"
```

Rules:

1. Never select on raw `μ − line` (`edge`). For skewed stats it is inflated by
   the mean/median gap (`01-RESEARCH-REPORT.md` §4.4). Report it, do not rank
   on it.
2. Never select on `p` alone. A 0.55 probability at −200 is a losing bet.
3. Ties: **documented** tie-break, not floating-point order. Break ties toward
   the side with the larger `|p − 0.5|`; if that also ties, return `no_pick`
   rather than defaulting to over.
4. Absent both prices → integrity failure, no pick (V5 already does this and
   it is correct).

---

## 9. Team-level modelling: what to build and what not to

**Build:** team opportunity as *features* (T1.5), opponent efficiency allowed
(T1.9), and a **reconciliation constraint** at the player level: for
receivers on the same team, the sum of projected target shares should not
materially exceed 1. Implement as a post-hoc normalisation of shares *before*
converting to volume, not as a joint model:

```
s_i_raw = model_target_share_i
s_i     = s_i_raw / max(1, Σ_j s_j_raw)      # only shrink when the sum exceeds 1
targets_i = team_pass_attempts_proj × s_i
```

**Do not build** a Dirichlet/multinomial generative team simulator in V6.
The compositional-data theory is sound (Aitchison 1982), but:

- the per-player share models would each be estimated on 1–4 seasons;
- the correlations that matter (QB volume with receiver volume) are already
  captured by shared team features;
- the implementation and validation cost is large and the expected gain is
  unquantified.

Revisit only if E9 shows the constraint itself adds value.

---

## 10. Output schema

```jsonc
{
  "player_id": "00-0034857", "stat": "receiving_yards", "team": "MIN",
  "opponent": "CHI", "kickoff_utc": "2026-12-06T18:00:00Z",
  "model_version": "v6", "config_hash": "…", "feature_hash": "…",
  "as_of_utc": "2026-12-05T16:00:00Z",

  "point": { "mean": 61.4, "median": 58.0, "p50_from_quantiles": 58.0,
             "pred_sd": 31.2 },

  "quantiles": { "0.05": 18, "0.10": 25, "0.25": 38, "0.50": 58,
                 "0.75": 80, "0.90": 99, "0.95": 112 },
  "conformal": { "coverage_target": 0.80, "d": 1.8,
                 "calibration_block": "2024-W1..2024-W18" },

  "market": { "line": 55.5, "over_odds": -115, "under_odds": -105,
              "devig_method": "power",
              "p_market_over": 0.4821, "p_model_over": 0.5103,
              "p_push": 0.0, "p_over_final": 0.5103,
              "p_cal": 0.5044, "calibration_version": "…" },

  "selection": { "side": "over", "odds": -115, "ev": 0.0071,
                 "ev_cal": 0.0012, "break_even": 0.5349,
                 "edge_mean": 5.9, "edge_median": 2.5,
                 "playable": true, "reasons": [] },

  "integrity": { "leakage_checked": true, "max_feature_available_at": "…",
                 "route_source": "participation", "missing": [] },

  "baselines": { "last3": 57.3, "last5": 60.1, "weighted8": 59.4,
                 "season_mean": 58.8, "line": 55.5 }
}
```

Notes:

- `edge_mean` and `edge_median` are both reported so nobody can quote the
  inflated one by accident.
- `baselines` makes the "did we add anything" question answerable per row.
- `integrity.max_feature_available_at` is the auditable leakage stamp.

---

## 11. Module layout (suggested, additive)

```
propmodel/v6/
  __init__.py
  api.py             # project_v6(target, config, frames) -> dict  (public entry)
  config.py          # V6Config, frozen dataclass, config_hash()
  features.py        # point-in-time builder (Stage 1) + availability stamps
  sources.py         # nflreadpy adapters -> cached frames (no model logic)
  point.py           # ElasticNet + LightGBM point (Stage 2)
  quantiles.py       # quantile models, monotone repair, conformal (Stage 3)
  probabilities.py   # CDF interpolation, push handling (Stage 4)
  calibration.py     # thin wrapper re-exporting v5.calibration
  selection.py       # EV selection, documented tie-break (Stage 6)
  baselines.py       # last3/last5/weighted8/season-mean/line
  evaluate.py        # metrics, clustered bootstrap, DM test, Brier decomposition
  cli.py             # --model-version v6, --as-of-ts required
```

**Constraints**

- `v6` must not import from `cli.py` or mutate `v4`/`v5` modules.
- `v4`/`v5` remain callable and byte-identical in behaviour. Add
  `--model-version v6` alongside the existing values; never replace them.
- `prop-model-tracker.py`, `tracker.py`, and the `integrity` annotation
  (`meta.cutoffPolicy = "schedule-v2"`) must keep working unchanged for v3/v4/v5
  rows. V6 rows carry their own `cutoffPolicy = "v6-pit"` and must not be
  retro-annotated as unverified.
- The simulated performance tracker's existing pick schema
  (`LOCKED_FIELDS`, `corrections[]`, `annotations[]`) is extended, not replaced:
  add `v6` optional fields (`p50`, `crps_components`) and leave settlement
  logic untouched.

---

## 12. What is *not* in the architecture, and why

| Excluded | Reason |
|---|---|
| Neural network | No evidence at n ≈ 2–15k; high variance |
| Full hierarchical Bayesian sampler | Correct but expensive; EB shrinkage captures most of the benefit at 1 % of the cost |
| Dirichlet team allocation | See §9 |
| Feature store / real-time inference service | Not needed for a nightly batch |
| Automated hyperparameter search (Optuna et al.) | Would spend the sample on tuning; 6 configurations per stat is enough |
| Market blending as a production model | It is a benchmark; see `01-RESEARCH-REPORT.md` §1.2 |
