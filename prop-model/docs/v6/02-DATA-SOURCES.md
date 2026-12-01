# FanSpot V6 — Verified Data Source Inventory

Every field name below was printed from a **live load on 2026-12-01** unless
marked *documentation only*. Verification environment: Python 3.13.4,
`nflreadpy` (pip), Polars 2.2.0, pyarrow 26.0.1. Loading code in §11 was
executed successfully.

Terminology: **GSIS** = `00-00xxxxx` NFL id; **PFR** = `MendFe00`-style
pro-football-reference id.

---

## 0. Access layer: `nflreadpy`, not `nfl_data_py`

| | |
|---|---|
| Package | **`nflreadpy`** — Python port of `nflreadr` |
| URL | https://github.com/nflverse/nflreadpy · https://nflreadpy.nflverse.com |
| Install | `pip install nflreadpy` (recommended `uv add nflreadpy`) |
| Returns | **Polars** `DataFrame` (call `.to_pandas()` if needed) |
| Status | nflverse labels it **"Lifecycle: experimental"** on the docs home page |
| Replaces | **`nfl_data_py` is deprecated and its repository was archived 2025-09-25** ("No further nfl_data_py maintenance or updates are planned") |

**Implication for V6:** do not add new `nfl_data_py` calls. The repo's
`data_pipeline.py` currently has a direct-parquet fallback for Python ≥ 3.13
because `nfl_data_py` cannot install there; that fallback is the right place to
introduce an `nflreadpy` adapter behind the existing fetcher interface.

Data licensing: nflverse data releases are published under **CC-BY-4.0** and
the code under MIT (per the repositories' LICENSE files). Attribution is
required. *CC-BY-4.0 was taken from the repository LICENSE conventions and not
re-verified line-by-line this session; confirm before redistributing.*

---

## 1. `stats_player` — weekly player statistics (the incumbent source)

| Field | Value |
|---|---|
| Dataset name | `stats_player_week_{season}.parquet` (also `_reg`, `_post`, `_regpost`) |
| Source | nflverse |
| URL | `https://github.com/nflverse/nflverse-data/releases/download/stats_player/stats_player_week_2025.parquet` (200 OK, 5.4 MB verified); combined `player_stats/player_stats.parquet` also 200 OK |
| Access | `nfl.load_player_stats(seasons, summary_level="week")`, or direct parquet |
| Relevant columns (verified) | `player_id`, `player_name`, `player_display_name`, `position`, `position_group`, `season`, `week`, `season_type`, `game_id`, `team`, `opponent_team`, `completions`, `attempts`, `passing_yards`, `passing_tds`, `passing_interceptions`, `sacks_suffered`, `sack_yards_lost`, `passing_air_yards`, `passing_yards_after_catch`, `passing_first_downs`, `passing_epa`, `passing_cpoe`, `pacr`, `carries`, `rushing_yards`, `rushing_tds`, `rushing_epa`, `receptions`, `targets`, `receiving_yards`, `receiving_tds`, `receiving_air_yards`, `receiving_yards_after_catch`, `receiving_epa`, `racr`, `target_share`, `air_yards_share`, `wopr`, `fantasy_points`, `fantasy_points_ppr` — 150 columns total |
| Coverage | **1999–2026** (28 season files present) |
| Update | Within hours of game end; in-season weekly |
| Cost | Free |
| Join keys | `player_id` = GSIS; `game_id` = `2025_01_PIT_NYJ` |
| Pregame availability | **No gameday field.** Rows are post-game box scores. Usable only via a `(season, week)` or `game_id → schedules.gameday` cutoff |
| Leakage risk | **This is the V5 root cause.** No date column at all: any date-based cutoff must come from `schedules`. `target_share`, `air_yards_share`, `wopr` are **same-game** ratios — never use the target game's row |
| Reliability | Stable schema; `passing_interceptions` (not `interceptions`); `team` is `recent_team` in the repo's normalised frame |
| Priority | **Critical** (already in use) |

---

## 2. `pbp` — play-by-play

| Field | Value |
|---|---|
| Dataset | `play_by_play_{season}.parquet` |
| URL | `.../releases/download/pbp/play_by_play_2024.parquet` (200 OK, 22 MB) |
| Access | `nfl.load_pbp(seasons)` |
| Verified columns (subset) | `game_id`, `play_id`, `posteam`, `defteam`, `play_type`, `pass_attempt`, `rush_attempt`, `pass`, `epa`, `wp`, `half_seconds_remaining`, `ydstogo`, `drive_play_count`, `series_success`, **`pass_oe`**, `cpoe` |
| Coverage | 1999–2026 |
| Cost | Free |
| Join keys | `game_id` + `play_id`; `posteam` = team abbreviation |
| Pregame availability | Post-game only, but every aggregate over *prior* games is legitimately pregame |
| Leakage risk | Low if aggregated with a strict `(season, week)` / kickoff filter. `pass_oe` is defined per play and is safe once aggregated over completed games |
| Reliability | Very stable; the `nflfastR` schema is the de-facto standard. Needs a `play_type` filter (`pass`/`run`) and exclusion of `qb_kneel`/`qb_spike` for pace metrics |
| Priority | **Critical** — the source for team pace, pass rate, `pass_oe`, defensive EPA, and the opponent adjustment done properly |

**Note:** `pass_oe` **exists** in the pbp schema (verified), so
pass-rate-over-expected does not have to be re-derived. Definition is
nflfastR's; treat its model as an input, not something to reimplement.

---

## 3. `snap_counts` — snap counts (PFR)

| Field | Value |
|---|---|
| Dataset | `snap_counts_{season}.parquet` |
| URL | `.../releases/download/snap_counts/snap_counts_2024.parquet` (200 OK, 236 KB) |
| Access | `nfl.load_snap_counts(seasons)` |
| Verified columns | `game_id`, `pfr_game_id`, `season`, `game_type`, `week`, `player`, `pfr_player_id`, `position`, `team`, `opponent`, `offense_snaps`, `offense_pct`, `defense_snaps`, `defense_pct`, `st_snaps`, `st_pct` |
| Coverage | **2013–2026** (the 2012 file loads with 0 rows) |
| Update | Post-game, within ~1 day |
| Cost | Free |
| Join keys | **`pfr_player_id` only — no GSIS id.** Map via `ff_playerids.pfr_id → gsis_id` |
| Pregame availability | Post-game; prior games are pregame-usable |
| Leakage risk | Low; but `offense_pct` is a *share of team snaps in that game*, so it must be shifted by at least one game |
| Reliability | Name/ID joins are the weak point; PFR ids are stable once mapped. Some rows have `offense_pct` null |
| Priority | **Critical** (highest-value new source: role/participation) |

---

## 4. `injuries` — official injury reports

| Field | Value |
|---|---|
| Dataset | `injuries_{season}.parquet` |
| URL | `.../releases/download/injuries/injuries_2024.parquet` (200 OK, 136 KB) |
| Access | `nfl.load_injuries(seasons)` |
| Verified columns | `season`, `season_type`, `game_type`, `team`, `week`, `gsis_id`, `position`, `full_name`, `first_name`, `last_name`, `report_primary_injury`, `report_secondary_injury`, `report_status`, `practice_primary_injury`, `practice_secondary_injury`, `practice_status` |
| Coverage | **2009–2026** |
| Update | During the week as reports are filed; final status ~90 min before kickoff |
| Cost | Free |
| Join keys | `gsis_id`, `(season, week, team)` |
| Pregame availability | **Partially.** The dataset is the final weekly report; it has **no timestamp per row**. `report_status` is effectively the game-day designation (post-inactives-adjacent), which is *after* most model prediction times |
| Leakage risk | **High.** Using `report_status` for a projection made on Wednesday leaks Thursday–Sunday news. Safe uses: (a) `practice_status` early in the week only if the snapshot date is known, (b) an explicit `as_of` policy of "Friday report", replicated by re-fetching during the week in production rather than from this historical table |
| Reliability | Missing for players not on the report; `report_status` null for many rows (verified: first row had `None`) |
| Priority | **High**, with a hard availability policy |

---

## 5. `depth_charts` — **schema changed in 2025**

| Field | Value |
|---|---|
| Dataset | `depth_charts_{season}.parquet` |
| URL | `.../releases/download/depth_charts/depth_charts_2024.parquet` (200 OK, 472 KB) |
| Access | `nfl.load_depth_charts(seasons)` |
| Verified columns, **2001–2024** | `season`, `club_code`, `week`, `game_type`, `depth_team`, `last_name`, `first_name`, `football_name`, `formation`, `gsis_id`, `jersey_number`, `position`, `elias_id`, `depth_position`, `full_name` |
| Verified columns, **2025** | `dt`, `team`, `player_name`, `espn_id`, `gsis_id`, `pos_grp_id`, `pos_grp`, `pos_id`, `pos_name`, `pos_abb`, `pos_slot`, `pos_rank` — **554,215 rows for 2025** |
| Coverage | 2001–2026 |
| Update | 2025+ form: multiple snapshots per day |
| Cost | Free |
| Join keys | `gsis_id` in both forms; `elias_id` pre-2025; `espn_id` 2025+ |
| Pregame availability | **Only 2025+ supports true point-in-time.** Pre-2025 rows are weekly with no timestamp — you know the week, not the moment |
| Leakage risk | Pre-2025: a week-level cutoff can still include a chart published after a Saturday news dump. 2025+: cut on `dt < kickoff` — genuinely safe |
| Reliability | The 2025 schema change is a **breaking change for any loader**; the repo must branch on columns |
| Priority | **High** (starter/backup identification); know that only 1 season is timestamped |

---

## 6. `ff_opportunity` — expected yards / fantasy points

| Field | Value |
|---|---|
| Dataset | `ff_opportunity` (ffverse) |
| Access | `nfl.load_ff_opportunity(seasons)` — verified loads for 2009 (5,405 rows), 2012, 2016, 2025 (6,054 rows) |
| Direct URL | **Not verified** — no `ff_opportunity` asset appears in the `nflverse-data` releases list; use the package, not a hand-built URL |
| Verified columns (subset of 159) | `season`, `posteam`, `week`, `game_id`, `player_id`, `full_name`, `position`, `pass_attempt`, `rec_attempt`, `rush_attempt`, `pass_air_yards`, `rec_air_yards`, `pass_completions`, `receptions`, `pass_yards_gained`, `rec_yards_gained`, `rush_yards_gained`, `pass_yards_gained_exp`, `rec_yards_gained_exp`, `rush_yards_gained_exp`, `*_touchdown_exp`, `*_first_down_exp`, `*_fantasy_points_exp`, `total_fantasy_points_exp`, plus `*_team` and `*_diff` variants |
| Coverage | 2009+ (verified 2009, 2012, 2016, 2025) |
| Cost | Free |
| Join keys | `player_id` = GSIS, `game_id`, `(season, week)` |
| Pregame availability | Post-game; prior games are pregame-usable. `*_exp` is computed from play context (down, distance, field position), not from the outcome, so **historical aggregates of `*_exp` are not leaking** |
| Leakage risk | Low for aggregates. `*_diff` (actual − expected) is an outcome; do not use the target game's |
| Reliability | Wide table (159 columns); `week` loaded as **float** in the 2025 file — cast it. Position labels differ slightly from `stats_player` |
| Priority | **High** — the best available efficiency prior: "yards over expected" is a lower-variance estimate of skill than raw YPA/YPT |

---

## 7. `ftn_charting` — FTN charted play data

| Field | Value |
|---|---|
| Dataset | `ftn_charting_{season}.parquet` |
| URL | `.../releases/download/ftn_charting/ftn_charting_2024.parquet` (200 OK, 552 KB) |
| Access | `nfl.load_ftn_charting(seasons)` |
| Verified columns | `ftn_game_id`, `nflverse_game_id`, `season`, `week`, `ftn_play_id`, `nflverse_play_id`, `starting_hash`, `qb_location`, `n_offense_backfield`, `n_defense_box`, `is_no_huddle`, `is_motion`, `is_play_action`, `is_screen_pass`, `is_rpo`, `is_trick_play`, `is_qb_out_of_pocket`, `is_interception_worthy`, `is_throw_away`, `read_thrown`, `is_catchable_ball`, `is_contested_ball`, `is_created_reception`, `is_drop`, `is_qb_sneak`, `n_blitzers`, `n_pass_rushers`, `is_qb_fault_sack`, **`date_pulled`** |
| Coverage | **2022–2026** (2022: 41,643 rows; 2023: 48,225; 2025: 47,316) |
| Update | Every 6 hours during the season (nflverse docs) |
| Cost | Free |
| Join keys | `nflverse_game_id` + `nflverse_play_id` → `pbp` |
| Pregame availability | Post-game. **`date_pulled` allows auditing when a chart was first available** |
| Leakage risk | Low; only 4 seasons of history, so features from it have short training windows |
| Reliability | Charting is judgement-based; treat as noisy. `date_pulled` is a string/date |
| Priority | **Medium** (Tier 2): scheme and pressure context |

---

## 8. `pfr_advstats` — PFR advanced stats

| Field | Value |
|---|---|
| Dataset | `advstats_week_{pass,rush,rec,def}_{season}.parquet` |
| URL | `.../releases/download/pfr_advstats/advstats_week_def_2021.parquet` (200 OK) |
| Access | `nfl.load_pfr_advstats(seasons, stat_type="pass"\|"rush"\|"rec"\|"def")` |
| Verified columns | **pass**: `passing_drops`, `passing_drop_pct`, `passing_bad_throws`, `passing_bad_throw_pct`, `times_sacked`, `times_blitzed`, `times_hurried`, `times_hit`, `times_pressured`, `times_pressured_pct`, `def_times_blitzed`, `def_times_hurried`, `def_times_hitqb`. **rush**: `carries`, `rushing_yards_before_contact(_avg)`, `rushing_yards_after_contact(_avg)`, `rushing_broken_tackles`. **rec**: `receiving_drop(_pct)`, `receiving_int`, `receiving_rat`, `receiving_broken_tackles`. **def**: `def_targets`, `def_completions_allowed`, `def_yards_allowed_per_tgt`, `def_adot`, `def_passer_rating_allowed`, `def_pressures`, `def_sacks` |
| Coverage | **2018–2026** |
| Cost | Free |
| Join keys | `pfr_player_id`, `game_id`, `(season, week)` |
| Pregame availability | Post-game |
| Leakage risk | Low |
| Reliability | Unbalanced across types (pass 684 rows / def 7,926 for 2025) — small samples per player |
| Priority | **Medium** — pressure rate and YAC/yards-before-contact are genuinely new signal |

---

## 9. `nextgen_stats` — NFL Next Gen Stats

| Field | Value |
|---|---|
| Dataset | `ngs_{season}_{passing,rushing,receiving,defense}.csv.gz` |
| URL | `.../releases/download/nextgen_stats/ngs_2021_passing.csv.gz` (200 OK) |
| Access | `nfl.load_nextgen_stats(seasons, stat_type="passing"\|"rushing"\|"receiving"\|"defense")` |
| Verified columns (passing) | `season`, `season_type`, `week`, `player_display_name`, `player_position`, `team_abbr`, `avg_time_to_throw`, `avg_completed_air_yards`, `avg_intended_air_yards`, `avg_air_yards_differential`, `aggressiveness`, `max_completed_air_distance`, `avg_air_yards_to_sticks`, `attempts`, `pass_yards`, `pass_touchdowns`, `interceptions`, `passer_rating`, `completions`, `completion_percentage`, `expected_completion_percentage`, `completion_percentage_above_expectation`, `avg_air_distance`, `max_air_distance`, **`player_gsis_id`** |
| Coverage | **2016–2024** for the release files (verified asset years); the 2025 load returned 605 rows, so current-season data exists under a different tag/route — **verify before depending on 2025+** |
| Cost | Free |
| Join keys | `player_gsis_id` (a real join key — better than name matching) |
| Pregame availability | Post-game |
| Leakage risk | Low |
| Reliability | Week-level only (no game_id) → join on `(season, week, gsis_id)`; bye/duplicate weeks possible |
| Priority | **Medium** — CPOE and aDOT are better efficiency priors than raw YPA |

---

## 10. `pbp_participation` / `participation` — personnel, routes, coverage

| Field | Value |
|---|---|
| Dataset | `pbp_participation_{season}.parquet` |
| URL | `.../releases/download/pbp_participation/pbp_participation_2016.parquet` (3.1 MB in the asset list) |
| Access | `nfl.load_participation(seasons)` |
| Verified columns, 2016 | `nflverse_game_id`, `old_game_id`, `play_id`, `possession_team`, `offense_formation`, `offense_personnel`, `defenders_in_box`, `defense_personnel`, `number_of_pass_rushers`, `players_on_play`, `offense_players`, `defense_players`, `n_offense`, `n_defense`, `ngs_air_yards`, `time_to_throw`, `was_pressure`, `route`, `defense_man_zone_type`, `defense_coverage_type` |
| Verified columns, 2023+ (adds) | `offense_names`, `defense_names`, `offense_positions`, `defense_positions`, `offense_numbers`, `defense_numbers` |
| Coverage | **2016–2025** (2016: 48,434 plays; 2023: 46,168; 2025: 45,184) |
| **Availability** | 2016–2022 from NFL NGS; **2023+ from FTN and released only after all post-season games** (nflverse update-schedule docs). The 2023 data source "died during the 2023 season" |
| Cost | Free |
| Join keys | `nflverse_game_id` + `play_id` |
| Pregame availability | Retrospective training: yes. **Live: no** for 2023+ until the off-season |
| Leakage risk | Low (post-game data, used for prior games). The *availability* risk is operational: a live pipeline must not depend on it |
| Reliability | `route` is empty for many plays (verified: `''` in first rows); `defense_coverage_type` null for many. Compute **route participation** as `routes run / team dropbacks`, not from `route` alone |
| Priority | **High for training, blocked for live** — this is the source of true route participation, the single best receiver usage feature |

---

## 11. `schedules` — games, lines, weather

| Field | Value |
|---|---|
| Dataset | `games.parquet` |
| URL | `.../releases/download/schedules/games.parquet` (200 OK, 516 KB) |
| Access | `nfl.load_schedules(seasons)` |
| Verified columns | `game_id`, `season`, `game_type`, `week`, `gameday`, `weekday`, `gametime`, `away_team`, `away_score`, `home_team`, `home_score`, `location`, `result`, `total`, `overtime`, `old_game_id`, `gsis`, `pfr`, `pff`, `espn`, `ftn`, **`away_rest`**, **`home_rest`**, `away_moneyline`, `home_moneyline`, **`spread_line`**, `away_spread_odds`, `home_spread_odds`, **`total_line`**, **`over_odds`**, **`under_odds`**, `div_game`, **`roof`**, **`surface`**, **`temp`**, **`wind`**, `away_qb_id`, `home_qb_id`, `away_qb_name`, `home_qb_name`, `away_coach`, `home_coach`, `referee`, `stadium_id`, `stadium` |
| Coverage | 1999–2026 (7,548 rows in the repo's cached copy) |
| Cost | Free |
| Join keys | `game_id`; also id crosswalk columns (`gsis`, `pfr`, `pff`, `espn`, `ftn`) |
| Pregame availability | `gameday`/`gametime`/`home_rest`/`away_rest`/`roof`/`surface`/`stadium`: yes. **`spread_line`, `total_line`, `over_odds`, `under_odds`: closing values — not available before the close.** `temp`/`wind`: recorded at the game, not a forecast |
| Leakage risk | **High for the line columns and moderate for temp/wind.** Any model using `spread_line` for a prediction made before kickoff is using future information; label it market-informed and evaluate separately |
| Reliability | Excellent, with some null `temp`/`wind` for domes (verified: `temp: None, wind: None` for a dome game) |
| Priority | **Critical** (dates, kickoff, rest, stadium) / **High with caveats** (weather, lines) |

---

## 12. `ff_playerids` — the id crosswalk

| Field | Value |
|---|---|
| Access | `nfl.load_ff_playerids()` — 12,545 rows |
| Verified columns | `mfl_id`, `sportradar_id`, `fantasypros_id`, **`gsis_id`**, `pff_id`, `sleeper_id`, `nfl_id`, **`espn_id`**, `yahoo_id`, `fleaflicker_id`, `cbs_id`, **`pfr_id`**, `cfbref_id`, `rotowire_id`, `rotoworld_id`, `ktc_id`, `stats_id`, `stats_global_id`, `fantasy_data_id`, `swish_id`, `name`, `merge_name`, `position`, `team`, `birthdate`, `age`, `draft_year`, `draft_round`, `draft_pick`, `draft_ovr`, `twitter_username`, `height`, `weight`, `college`, `db_season` |
| Cost | Free |
| Priority | **Critical** — required to join `snap_counts` and `pfr_advstats` to the GSIS-keyed player table |

---

## 13. Sources considered and **not** recommended as dependencies

| Source | Why not |
|---|---|
| Pro Football Reference scraping | `pfr_advstats` + `snap_counts` already provide the useful fields through nflverse; direct scraping violates PFR's terms and is fragile |
| ESPN projections | Already wired as a thin-history prior; the `PROP_ENGINE_BRIEF` documents that it occasionally returns nonsense (113.4 pass yds for a starter). Keep as a flagged fallback only, never as a feature |
| PFF grades / SIS | Paid, redistribution-restricted, no historical bulk licence |
| NFL NGS tracking (raw) | Not publicly distributed in bulk |
| Sportsbook prop line history | **The single largest gap.** No free, licensed, machine-readable archive of historical DK prop lines with odds was verified. Muse holds this data. Do not design features that require it |
| Weather archives (NOAA/ASOS) | Plausible and free, but requires stadium→station mapping and forecast-vs-observed decisions; **not verified this session**. Tier 3 |
| `nfl_data_py` | Archived 2025-09-25 |

---

## 14. Loading examples (executed 2026-12-01)

```python
import nflreadpy as nfl
import polars as pl

# 1. Weekly player stats (Polars). Cast and normalise before joining.
stats = nfl.load_player_stats([2023, 2024, 2025])      # 150 cols, 1999+
stats = stats.with_columns(pl.col("week").cast(pl.Int16))

# 2. Schedules — the ONLY source of gameday/kickoff for stats rows.
sch = nfl.load_schedules([2023, 2024, 2025]).select(
    "game_id", "season", "week", "gameday", "gametime",
    "home_team", "away_team", "home_rest", "away_rest",
    "roof", "surface", "temp", "wind",
)
# stats.join(sch, on="game_id") -> gives the real gameday (fixes the V5 leak)

# 3. Snap counts — PFR ids only; map to GSIS.
snaps = nfl.load_snap_counts([2024, 2025])
ids = nfl.load_ff_playerids().select("gsis_id", "pfr_id")
snaps = snaps.join(ids, left_on="pfr_player_id", right_on="pfr_id", how="left")
# check: snaps["gsis_id"].null_count()  -> unmapped rows must be dropped or flagged

# 4. Injuries — no timestamp; apply a week-level policy.
inj = nfl.load_injuries([2025])

# 5. Depth charts — schema forks at 2025.
dc_old = nfl.load_depth_charts([2024])   # season/week/depth_team
dc_new = nfl.load_depth_charts([2025])   # dt/pos_rank/pos_slot  (point-in-time)

# 6. Play-by-play aggregates (team pace, pass rate, pass_oe).
pbp = nfl.load_pbp([2024])
team_week = (
    pbp.filter(pl.col("play_type").is_in(["pass", "run"]))
       .group_by(["posteam", "season", "week"])
       .agg(
           pl.len().alias("plays"),
           (pl.col("pass_attempt").sum() / pl.len()).alias("pass_rate"),
           pl.col("pass_oe").mean().alias("pass_oe"),
           pl.col("epa").mean().alias("epa_per_play"),
       )
)

# 7. Expected yards (better efficiency prior).
ff = nfl.load_ff_opportunity([2025])      # 159 cols, 2009+
ff = ff.with_columns(pl.col("week").cast(pl.Int16))

# 8. Route participation inputs (2023+ released POST-season).
part = nfl.load_participation([2025])     # 2016-2025

# 9. FTN charting / PFR advanced / NGS.
ftn = nfl.load_ftn_charting([2025])
adv = nfl.load_pfr_advstats([2025], stat_type="pass")
ngs = nfl.load_nextgen_stats([2025], stat_type="passing")
```

If a pandas boundary is required:

```python
df = nfl.load_player_stats([2025]).to_pandas()
```

**Verified gotchas**

1. A local module named `inspect.py` in the working directory breaks
   `import nflreadpy` (its `importlib.metadata` import resolves to the local
   file). Name scratch scripts something else — this cost a debugging cycle.
2. `ff_opportunity.week` is a **float** in the 2025 file.
3. `snap_counts` 2012 exists but is empty.
4. `depth_charts` column names change completely at 2025.
5. `nextgen_stats` week-level rows have **no `game_id`**.

---

## 15. Leakage checklist for any new loader

1. **Every feature row must carry an `available_at` UTC timestamp**, and the
   builder must assert `available_at < kickoff_utc` for the target game.
2. `stats_player` has no date → join `schedules`; never synthesise a date from
   the week number (the exact V5 bug).
3. `injuries` has no timestamp → the policy must be explicit
   (`report_status` only for predictions made after the final report; otherwise
   use `practice_status` from a dated snapshot).
4. `depth_charts` pre-2025 → week-level cutoff only; document the residual risk.
5. `schedules.spread_line`/`total_line`/`over_odds`/`under_odds` → **closing**;
   any use must be labelled market-informed.
6. `schedules.temp`/`wind` → recorded at the game; use an actual forecast if
   the feature is to be honest, or label as an upper bound.
7. Same-game `target_share`, `air_yards_share`, `wopr`, `*_diff` → never for
   the target game.
8. Season-end aggregates (`stats_player_reg`) → never in a weekly model.
9. `participation` 2023+ → not available live; a feature built from it is a
   retrospective experiment until the off-season.
