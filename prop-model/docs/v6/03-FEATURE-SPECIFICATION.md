# FanSpot V6 — Feature Specification

Conventions used throughout:

- `g` indexes a player's completed games, most recent first (`g=1` is the last
  played game). A feature for target game `t` may use `g ≥ 1` only.
- `EWM_k(x)` = exponentially weighted mean with half-life `k` games,
  `w_g = 0.5^((g-1)/k)`, normalised to sum to 1. `ESS = (Σw)²/Σw²`.
- `EB(x; n, k)` = empirical-Bayes shrinkage `(Σx + k·μ_prior)/(n + k)`.
- All features are computed **per player, per target game**, from a frame that
  has already been cut at `available_at < kickoff_utc(t)`.
- Complexity: **S** ≤ 1 day, **M** 1–3 days, **L** > 3 days.

---

## 0. What already exists (do not re-implement)

| Existing | Where | Note |
|---|---|---|
| Recency-weighted volume (attempts/targets/carries) | `propmodel/v4/model.py` (`_decay`, `_wmean_var`) | `volume_games=8`, `volume_halflife=4.0` |
| Ratio-of-sums efficiency over 16 games | `v4/model.py` | `history_games=16`, `efficiency_halflife=10.0` |
| EB shrinkage toward league rate | `v4/config.py::DEFAULT_EFF_PRIOR_OPPS` | fitted on dev 2023–24 |
| Opponent factor (per-opportunity, EB-shrunk) | `propmodel/opponent.py`, `v4/league.py` | `opp_prior_opps=250`, clamped [0.85, 1.15] |
| Game script / implied total | `propmodel/game_script.py` | weight 0.25 pass / 0.5 rush |
| Role / promoted-backup volume | `propmodel/role.py` | needs a timestamped depth-chart feed |
| Team context probe (`team_context_for`) | `v5/independent.py` | pass attempts + carries proxy, `was_team_last_starter`, QB changes |
| QB role mixture | `v5/independent.py::_apply_qb_role_mixture` | `p=0.40`, ratio `0.15`; small-sample |
| Change-point efficiency | `v5/independent.py::changepoint_z` | off by default; no measured gain |
| Snap counts | **used only for settlement** in `tracker` | **not a model feature** |
| Distribution families | `v4/distributions.py` | gamma/normal blend, NB, NB-thinned |

**The single largest gap: snap counts and participation are in the repo data
path but are not features.** That is the first thing V6 changes.

---

# Tier 1 — implement immediately

Criteria: free, reconstructable back to ≥ 2016 (ideally 2013), low leakage
risk, high expected information.

## T1.1 Snap share

| | |
|---|---|
| Name | `snap_share_ewm4`, `snap_share_sd4`, `snap_share_delta4` |
| Definition | `snap_share_j = offense_snaps_j / team_offense_snaps_j`; `snap_share_ewm4 = EWM_4(snap_share)`; `delta4 = EWM_2(share) − EWM_8(share)` |
| Source | `snap_counts.offense_snaps`, `snap_counts.offense_pct`, `team`, `game_id` |
| Aggregation | per player-game, then EWM over the last 6 played games |
| Lookback | 6 games (enough for EWM_4 + a delta) |
| Missing | If no snap row for a played game → treat as **missing, not zero**; carry forward the last observed share and set `snap_missing = 1` |
| Pregame availability | Post-game; prior games only |
| Leakage prevention | `game_id` must map to a `gameday` strictly before `kickoff(t)`; never use the target game's snap row |
| Mechanism | Snap share is the upstream cause of targets/carries; it is more stable than the outcome and responds to depth-chart changes one week before volume does |
| Research | 4for4 / Sharp Football / SumerSports all report usage metrics as the stickiest year-over-year quantities [D]; PFF reports target share R² ≈ 0.41 week-to-week [D] |
| Complexity | **M** (requires the PFR→GSIS id join) |
| New dependency | `snap_counts` + `ff_playerids` |

## T1.2 Route participation

| | |
|---|---|
| Name | `route_participation_ewm4`, `routes_per_dropback_ewm4` |
| Definition | `routes_j = #plays where the player ran a route`; `route_participation_j = routes_j / team_dropbacks_j`; `routes_per_dropback` is the same quantity per dropback |
| Source | `participation.route`, `offense_players`/`offense_names`, `nflverse_game_id`, `play_id` joined to `pbp` (`play_type`, `pass_attempt`, `qb_dropback`) |
| Aggregation | sum over the player's games, then EWM_4 |
| Lookback | 6 games |
| Missing | **2023+ has `route` populated only on some plays.** Safer operational definition: `offense_players` contains the player's GSIS id on a pass play ⇒ he was on the field; use `route` when present, else the on-field indicator. Before 2023, `route` comes from NGS and is sparser |
| Pregame availability | Retrospective: yes. **Live: no** (2023+ participation is released post-season) |
| Leakage prevention | Same as T1.1; additionally, a production pipeline must fall back to `snap_share` when participation is unavailable — and must record which was used (`route_source ∈ {participation, proxy_snap}`) |
| Mechanism | Routes run is the denominator of every receiving rate; it separates "not targeted" from "not on the field" |
| Research | PFF's target-share model (2024) reports that predicted-target-share beats actual target share at forecasting next-week share by +0.07 R², and that route thresholds matter [D] |
| Complexity | **L** (play-level join + availability gating) |
| New dependency | `participation` (2023+ post-season; 2016–2022 NGS) |

## T1.3 Target share and air-yards share (with vacated adjustment)

| | |
|---|---|
| Name | `target_share_ewm8`, `air_yards_share_ewm8`, `target_share_vacated_adj` |
| Definition | `target_share_j = targets_j / team_targets_j`; `air_yards_share_j = receiving_air_yards_j / team_air_yards_j`; `target_share_vacated_adj = targets_j / (team_targets_j − Σ_{absent teammates} targets_teammate,j)` where "absent" is determined **pregame** (injury designation `Out`, or not on the active roster) |
| Source | `stats_player.targets`, `receiving_air_yards`, `team`; teammate availability from `injuries.report_status` + `rosters_weekly` |
| Aggregation | EWM_8 over the last 10 games |
| Lookback | 10 games |
| Missing | Denominator 0 (team had no targets — impossible) → skip game; missing teammate availability → use unadjusted share and set `vacated_unknown = 1` |
| Pregame availability | Shares: prior games only. Vacated adjustment: **pregame-knowable** only if the absence is known before kickoff — use the final injury report, not the post-game inactive list |
| Leakage prevention | The absent-teammate set must be built from a timestamped availability snapshot; using "who actually played" is leakage |
| Mechanism | A receiver's share of a *smaller* pie when a teammate is out is the mechanism behind most injury-driven spikes |
| Research | Target share is the stickiest WR metric across every practitioner source surveyed (0.55–0.70 year-over-year) [D] |
| Complexity | **M** |
| New dependency | `injuries` (with policy) |

## T1.4 Carry share, red-zone and goal-line share

| | |
|---|---|
| Name | `carry_share_ewm8`, `rz_carry_share_ewm8`, `gl_carry_share_ewm8` |
| Definition | `carry_share_j = carries_j / team_carries_j`; red zone = `yardline_100 ≤ 20`; goal line = `yardline_100 ≤ 5`; shares computed on `pbp` runs by the player's team |
| Source | `pbp` (`rusher_player_id`, `yardline_100`, `play_type`, `posteam`) or `ff_opportunity.rush_attempt` |
| Aggregation | EWM_8 for overall, EWM_12 for red-zone/goal-line (rarer events) |
| Lookback | 12 games |
| Missing | A player with < 3 red-zone carries → shrink to the position's team-level rate with `EB(n=carries, k=5)` |
| Pregame availability | Prior games only |
| Leakage prevention | Standard cutoff |
| Mechanism | Touchdown and short-yardage equity is a coaching decision that persists; it is the main driver of TD props |
| Research | 4for4: RB rushing attempts CV 43 % vs rushing yards 65 % vs rushing TD 163 % — volume is the predictable part [D] |
| Complexity | **M** |
| New dependency | `pbp` (already pulled for other reasons) |

## T1.5 Team opportunity block

| | |
|---|---|
| Name | `team_plays_ewm8`, `team_pass_rate_neutral_ewm8`, `team_pass_oe_ewm8`, `team_seconds_per_play_ewm8` |
| Definition | `plays_j` = count of `play_type ∈ {pass, run}`; `pass_rate_neutral_j` = pass plays / (pass+run) where `wp` ∈ [0.2, 0.8] and `half_seconds_remaining ≥ 900`; `pass_oe` = mean of nflfastR's `pass_oe` over the same filter; `seconds_per_play` from `pbp` clock deltas (`game_seconds_remaining` between consecutive snaps of the same drive, excluding the first play) |
| Source | `pbp` |
| Aggregation | EWM_8 over team games |
| Lookback | 8 team games |
| Missing | A team with < 3 games in the current season → blend with the previous season's rate, weight `n/(n+3)` |
| Pregame availability | Prior games only |
| Leakage prevention | Standard cutoff; exclude the target game |
| Mechanism | Individual volume = team volume × share. Team volume is the constraint that makes a 45-attempt projection impossible for a 55-play, run-heavy offence |
| Research | nflWAR's architecture (team → play → player) is the published precedent for anchoring player value on team opportunity [P]; `pass_oe` exists natively in `pbp` [D] |
| Complexity | **M** (the repo currently uses `attempts + carries` as a proxy in `team_context_for`) |
| New dependency | `pbp` |

## T1.6 Depth-chart rank / listed starter

| | |
|---|---|
| Name | `depth_rank`, `is_listed_starter`, `depth_rank_missing` |
| Definition | 2025+ form: `pos_rank` for the player's `pos_abb` on the team, from the latest `dt < kickoff`. Pre-2025: `depth_team == 1` on the row for `(season, week)` |
| Source | `depth_charts` (schema forks at 2025) |
| Aggregation | latest snapshot only (no averaging) |
| Lookback | n/a |
| Missing | Player absent from the chart → `depth_rank = NaN`, `depth_rank_missing = 1`, fall back to the prior-game volume leader |
| Pregame availability | 2025+: yes. Pre-2025: week-level, with residual risk |
| Leakage prevention | 2025+: `dt < kickoff`. Pre-2025: week cutoff, documented as an approximation; **do not** claim point-in-time accuracy |
| Mechanism | Replaces V5's "was the team's attempts leader last game" heuristic, which produced the 40 % relief-mixture hack. A listed starter is a much better signal than last week's box score |
| Research | `PROP_ENGINE_BRIEF` §5.5 and `REPORT_V5` §4.2 both identify this as the dominant passing error source |
| Complexity | **S** (2025+) / **M** (dual schema) |
| New dependency | `depth_charts` |

## T1.7 Availability status

| | |
|---|---|
| Name | `injury_status` (ordinal), `practice_participation` (ordinal), `injury_missing` |
| Definition | Map `report_status`: `Out=3, Doubtful=2, Questionable=1, None=0`; map `practice_status`: `Did Not Participate=2, Limited=1, Full=0` |
| Source | `injuries` |
| Aggregation | latest row for `(season, week, gsis_id)` |
| Lookback | n/a |
| Missing | No row → `injury_missing = 1` and status 0 (assume available); flag it |
| Pregame availability | **Policy required.** `report_status` is the final designation (~90 min pre-kickoff). For a prediction made earlier, use the earliest available snapshot; the historical table does not preserve it |
| Leakage prevention | Model two cutoffs: `as_of = Friday 16:00 ET` (uses the Friday report) and `as_of = kickoff−2h`. Report both. Never mix |
| Mechanism | Directly removes the `Out` cases that dominate tail error (V5: 40 % of the "not last starter" QB group threw < 15 passes) |
| Research | `REPORT_V5` §4.2 [E]; `REPORT_honest` §5 documents the Bagent/Huntley/Dart cases |
| Complexity | **M** (policy + bake-off) |
| New dependency | `injuries` |

## T1.8 Rest and travel

| | |
|---|---|
| Name | `rest_days`, `rest_diff`, `tz_diff` |
| Definition | `rest_days = gameday(t) − gameday(previous game)`; `rest_diff = rest_days(player) − rest_days(opponent)`; `tz_diff` = |ET offset of venue − home stadium offset| for road teams |
| Source | `schedules.home_rest`, `away_rest`, `gameday`, `stadium_id` (timezone must be mapped once, statically) |
| Aggregation | single value |
| Lookback | 1 |
| Missing | Week 1 / bye artefacts → `rest_missing = 1`, value 7 |
| Pregame availability | Yes |
| Leakage prevention | None needed |
| Mechanism | Short-week and west-coast-travel effects on pace and efficiency; small but free |
| Research | Weakly supported in public work; treat as a low-prior feature and let the model decide [H] |
| Complexity | **S** |
| New dependency | none (schedules already loaded) |

## T1.9 Opponent per-opportunity rate (existing — fix, do not rebuild)

| | |
|---|---|
| Name | `opp_rate_allowed_eb` |
| Definition | `(Σ y_allowed + k·μ_league) / (Σ n_allowed + k)` over the defence's last 8 team games, per stat and position group |
| Source | `stats_player` (opponent's allowed stats) |
| Status | **Already implemented** (`v4/league.py`, `opponent.py`) |
| Change needed | Currently built from `stats_player`; results are noisy because volume allowed is confounded with game script (V4's docstring acknowledges this). Rebuild from `pbp` EPA/play allowed, which is opponent-adjusted by construction |
| Complexity | **M** |

---

# Tier 2 — after Tier 1 is validated

| ID | Feature | Definition / source | Why deferred |
|---|---|---|---|
| T2.1 | `yoe_per_opp_ewm16` | `ff_opportunity.{pass,rec,rush}_yards_gained_exp` vs `*_gained`: `(actual − expected)/opportunities`, EWM_16, EB-shrunk | Better efficiency prior, but only 2009+ and schema is wide/awkward. High value, needs validation |
| T2.2 | `cpoe_ewm8`, `adot_ewm8` | `nextgen_stats` passing/receiving | NGS coverage and week-level join; 2016+ |
| T2.3 | `pressure_rate_faced_ewm8` | `pfr_advstats` def: `def_pressures / (def_pass_rushers)` | 2018+; only pass-rush matchups |
| T2.4 | `play_action_rate_ewm8`, `motion_rate_ewm8` | `ftn_charting.is_play_action`, `is_motion` per team play | 2022+ only; 4 seasons |
| T2.5 | `blitz_rate_faced_ewm8` | `ftn_charting.n_blitzers > 4` share of opponent dropbacks | 2022+; collinear with pressure |
| T2.6 | `man_coverage_rate_ewm8` | `participation.defense_coverage_type` | Availability (post-season) |
| T2.7 | `qb_target_share_ewm8` | share of a receiver's targets thrown by the *projected* starting QB (`pbp.passer_player_id`) | Requires a projected starter — circular with T1.6 |
| T2.8 | `vacated_targets_share`, `vacated_carries_share` | share of team opportunities held by teammates who are `Out`/off-roster for the target game | Higher leakage risk than T1.3; needs the availability policy first |
| T2.9 | `oline_continuity` | share of the previous game's offensive snaps played by the same 5 OL starters | `snap_counts`; position mapping; plausible but unproven |
| T2.10 | `implied_team_total` | `(total_line ± spread_line)/2` from `schedules` | **Closing** line → market-informed only, never in the independent model |
| T2.11 | `team_drive_count_ewm8`, `plays_per_drive_ewm8` | `pbp.drive_play_count`, `drive` grouping | Moderate value over raw plays/game |
| T2.12 | `qb_epa_per_play_ewm8` | `pbp` passing EPA | Already partly in `stats_player.passing_epa` |

---

# Tier 3 — defer

| ID | Feature | Why deferred |
|---|---|---|
| T3.1 | Weather forecast (wind/temp/precip at kickoff) | `schedules.temp/wind` are **post-game observations**. A real forecast archive needs a source not verified here. Low expected gain relative to the market's own total |
| T3.2 | Receiver–cornerback matchup grades | Paid data (PFF/SIS); no free historical source |
| T3.3 | Coaching/OC change indicators | `schedules.home_coach` is available, but OC/play-caller changes are not in nflverse; `REPORT_V5` §8 notes this gap. Manual curation, high maintenance |
| T3.4 | Midseason trade / team-change flags | Partly derivable from `stats_player.team` changes; effect is already absorbed by the change-point and window logic. Test as an interaction, not a feature |
| T3.5 | Betting-market movement (open→close) | Requires historical prop/team line snapshots; not available free. Muse-side only |
| T3.6 | Tracking-data derivatives (separation, route depth) | Not publicly distributed in bulk |
| T3.7 | Player age / career stage | `ff_playerids.birthdate` exists; effect is small and nonlinear at weekly resolution. Cheap to add if a GAM/GBDT is used, but not a priority |

---

# Recommended initial V6 feature set (39 columns)

Engineered per player-game, per stat where relevant:

```
# volume / role (existing, keep)
vol_attempts_ewm8, vol_targets_ewm8, vol_carries_ewm8,
vol_attempts_sd8, ess_volume, games_in_window,
role_starter_prior, role_returning_from_absence, role_uncertain

# role / participation (new, Tier 1)
snap_share_ewm4, snap_share_sd4, snap_share_delta4, snap_missing,
route_participation_ewm4, route_source_is_proxy,
depth_rank, depth_rank_missing, is_listed_starter,
injury_status, practice_participation, injury_missing

# opportunity shares (new, Tier 1)
target_share_ewm8, air_yards_share_ewm8, target_share_vacated_adj,
carry_share_ewm8, rz_carry_share_ewm8, gl_carry_share_ewm8

# team context (new, Tier 1)
team_plays_ewm8, team_pass_rate_neutral_ewm8, team_pass_oe_ewm8,
team_seconds_per_play_ewm8

# efficiency (existing, keep)
eff_rate_ewm16, eff_shrink_weight, opp_rate_allowed_eb, opp_games

# schedule (new, Tier 1)
rest_days, rest_diff, is_home, tz_diff
```

Deliberately **excluded** from the initial set: any closing-line feature, any
same-game statistic, `wopr` (a linear combination of two features already
present), and every Tier 2/3 block.

Rationale for the size: with ~2,000 QB rows and ~7,400 WR/TE rows, 39 features
gives roughly 50–190 rows per feature. That is near the upper end of what an
ElasticNet tolerates and a comfortable range for a depth-4 GBDT. Going to ~60
features is a *second* experiment (E7), not the starting point. Several columns
are structurally missing for most positions (`route_participation` for QBs,
`target_share` for RBs in run-heavy games), so the effective count per fitted
row is lower than 39.

---

# Feature-availability rules (enforce in code)

```python
def assert_pregame(feature_row: dict, kickoff_utc: datetime) -> None:
    """Every feature must declare when it became knowable."""
    for name, (value, available_at) in feature_row["_meta"].items():
        if available_at >= kickoff_utc:
            raise LeakageError(f"{name} available_at={available_at} >= kickoff={kickoff_utc}")
```

Rules:

1. Any feature derived from a completed game `G` has
   `available_at = G.kickoff + 4h` (matching V5's `--as-of-ts` rule).
2. Depth-chart features: `available_at = snapshot_dt`.
3. Injury features: `available_at = the report timestamp` (policy constant,
   e.g. Friday 16:00 ET, or kickoff−2h).
4. Season-level priors: `available_at = the end of the previous season`.
5. If `available_at` is unknown for a feature, the feature is **not admitted**.

---

# Missing-data policy

| Situation | Policy |
|---|---|
| Player has no snap rows | `snap_missing=1`, carry last observed share; **never zero** |
| Player absent from depth chart | `depth_rank_missing=1`, NaN, fall back to prior-game usage |
| No injury row | `injury_missing=1`, status 0 |
| < 3 games of history | Existing behaviour: `INSUFFICIENT_HISTORY` refusal. Keep it; V6 must **not** invent a projection |
| Participation unavailable | Use `snap_share` proxy, set `route_source_is_proxy=1` |
| Team has no current-season games | Blend previous season, weight `n/(n+3)` |
| Model sees NaN | LightGBM handles natively; ElasticNet requires median imputation **inside the training fold only** |

Median imputation must be computed on the training fold and applied to the
validation fold. Computing it on the full frame is a (small) leak and, more
importantly, makes the pipeline non-reproducible.
