import { num } from './csv'
import { NoDataError, NoWeekDataError, readDataset, type Dataset, type DatasetRead } from './dataset'
import { buildMeta, seasonLabel, siteTeam, sourceMissing, sourceOk } from './meta'
import { nflverseDataset, nflverseUrl } from './nflverse'
import { rankPlayers, round4 } from './rank'
import type {
  DataSource, MetricDef, NextGenLeagueResponse, NextGenPlayer, NextGenPlayerResponse, NflNgsCategory, StatValues,
} from './types'

/** `column`: the nflverse column. `scale`: nflverse stores this one as a fraction. */
type NgsMetric = MetricDef & { column: string; scale?: number }

const NGS: Record<NflNgsCategory, { label: string; qualification: string; metrics: NgsMetric[] }> = {
  passing: {
    label: 'Passing',
    qualification: 'Passers with enough attempts to qualify for NFL Next Gen Stats',
    metrics: [
      { key: 'timeToThrow', column: 'avg_time_to_throw', label: 'Time to throw', short: 'TT', unit: 'seconds', decimals: 2, better: null, description: 'Average time from snap to throw, sacks excluded.' },
      { key: 'cpoe', column: 'completion_percentage_above_expectation', label: 'Completion % over expected', short: 'CPOE', unit: 'pct', decimals: 1, better: 'high', description: 'Completion percentage minus what the difficulty of the throws predicts, in percentage points.' },
      { key: 'completionPct', column: 'completion_percentage', label: 'Completion %', short: 'CMP%', unit: 'pct', decimals: 1, better: 'high', description: 'Completions per attempt.' },
      { key: 'expectedCompletionPct', column: 'expected_completion_percentage', label: 'Expected completion %', short: 'xCMP%', unit: 'pct', decimals: 1, better: null, description: 'Completion percentage predicted from the difficulty of the throws.' },
      { key: 'intendedAirYards', column: 'avg_intended_air_yards', label: 'Intended air yards', short: 'IAY', unit: 'yards', decimals: 1, better: null, description: 'Average distance past the line of scrimmage of all attempts.' },
      { key: 'completedAirYards', column: 'avg_completed_air_yards', label: 'Completed air yards', short: 'CAY', unit: 'yards', decimals: 1, better: null, description: 'Average distance past the line of scrimmage of completions.' },
      { key: 'airYardsDifferential', column: 'avg_air_yards_differential', label: 'Air yards differential', short: 'AYD', unit: 'yards', decimals: 1, better: null, description: 'Completed minus intended air yards.' },
      { key: 'airYardsToSticks', column: 'avg_air_yards_to_sticks', label: 'Air yards to the sticks', short: 'AYTS', unit: 'yards', decimals: 1, better: null, description: 'How far past (+) or short of (-) the first-down marker the average attempt goes.' },
      { key: 'aggressiveness', column: 'aggressiveness', label: 'Aggressiveness', short: 'AGG%', unit: 'pct', decimals: 1, better: null, description: 'Share of attempts with a defender within a yard of the receiver when the ball arrives.' },
      { key: 'longestCompletedAirDistance', column: 'max_completed_air_distance', label: 'Longest completed air distance', short: 'LCAD', unit: 'yards', decimals: 1, better: null, description: 'Longest completion by distance the ball travelled in the air.' },
      { key: 'attempts', column: 'attempts', label: 'Attempts', short: 'ATT', unit: 'count', decimals: 0, better: null, description: 'Pass attempts.' },
      { key: 'passYards', column: 'pass_yards', label: 'Passing yards', short: 'YDS', unit: 'count', decimals: 0, better: 'high', description: 'Passing yards.' },
      { key: 'passTouchdowns', column: 'pass_touchdowns', label: 'Passing touchdowns', short: 'TD', unit: 'count', decimals: 0, better: 'high', description: 'Passing touchdowns.' },
      { key: 'interceptions', column: 'interceptions', label: 'Interceptions', short: 'INT', unit: 'count', decimals: 0, better: 'low', description: 'Interceptions thrown.' },
      { key: 'passerRating', column: 'passer_rating', label: 'Passer rating', short: 'RATE', unit: 'rating', decimals: 1, better: 'high', description: 'NFL passer rating.' },
    ],
  },
  rushing: {
    label: 'Rushing',
    qualification: 'Rushers with enough carries to qualify for NFL Next Gen Stats',
    metrics: [
      { key: 'ryoe', column: 'rush_yards_over_expected', label: 'Rush yards over expected', short: 'RYOE', unit: 'yards', decimals: 0, better: 'high', description: 'Rushing yards minus what blocking and defenders at the handoff predict.' },
      { key: 'ryoePerAttempt', column: 'rush_yards_over_expected_per_att', label: 'RYOE per attempt', short: 'RYOE/A', unit: 'yards', decimals: 2, better: 'high', description: 'Rush yards over expected per carry.' },
      { key: 'rushPctOverExpected', column: 'rush_pct_over_expected', scale: 100, label: 'Carries over expected', short: 'ROE%', unit: 'pct', decimals: 1, better: 'high', description: 'Share of carries that gained more than expected.' },
      { key: 'expectedRushYards', column: 'expected_rush_yards', label: 'Expected rush yards', short: 'xYDS', unit: 'yards', decimals: 0, better: null, description: 'Rushing yards predicted from blocking and defenders at the handoff.' },
      { key: 'efficiency', column: 'efficiency', label: 'Efficiency', short: 'EFF', unit: 'number', decimals: 2, better: 'low', description: 'Yards run in any direction per rushing yard gained. Lower means a more direct runner.' },
      { key: 'eightPlusDefendersPct', column: 'percent_attempts_gte_eight_defenders', label: '8+ defenders in the box', short: '8+D%', unit: 'pct', decimals: 1, better: null, description: 'Share of carries against eight or more defenders in the box.' },
      { key: 'timeToLos', column: 'avg_time_to_los', label: 'Time behind the line', short: 'TLOS', unit: 'seconds', decimals: 2, better: null, description: 'Average time from handoff to crossing the line of scrimmage.' },
      { key: 'attempts', column: 'rush_attempts', label: 'Carries', short: 'ATT', unit: 'count', decimals: 0, better: null, description: 'Rushing attempts.' },
      { key: 'rushYards', column: 'rush_yards', label: 'Rushing yards', short: 'YDS', unit: 'count', decimals: 0, better: 'high', description: 'Rushing yards.' },
      { key: 'yardsPerAttempt', column: 'avg_rush_yards', label: 'Yards per carry', short: 'AVG', unit: 'yards', decimals: 1, better: 'high', description: 'Rushing yards per carry.' },
      { key: 'rushTouchdowns', column: 'rush_touchdowns', label: 'Rushing touchdowns', short: 'TD', unit: 'count', decimals: 0, better: 'high', description: 'Rushing touchdowns.' },
    ],
  },
  receiving: {
    label: 'Receiving',
    qualification: 'Receivers with enough targets to qualify for NFL Next Gen Stats',
    metrics: [
      { key: 'separation', column: 'avg_separation', label: 'Separation', short: 'SEP', unit: 'yards', decimals: 1, better: 'high', description: 'Distance to the nearest defender when the pass arrives.' },
      { key: 'cushion', column: 'avg_cushion', label: 'Cushion', short: 'CUSH', unit: 'yards', decimals: 1, better: null, description: 'Distance to the defender lined up across from him at the snap.' },
      { key: 'yacOverExpected', column: 'avg_yac_above_expectation', label: 'YAC over expected', short: 'YAC+', unit: 'yards', decimals: 1, better: 'high', description: 'Yards after the catch minus what the situation at the catch predicts, per reception.' },
      { key: 'yac', column: 'avg_yac', label: 'Yards after catch', short: 'YAC', unit: 'yards', decimals: 1, better: 'high', description: 'Yards after the catch per reception.' },
      { key: 'expectedYac', column: 'avg_expected_yac', label: 'Expected YAC', short: 'xYAC', unit: 'yards', decimals: 1, better: null, description: 'Yards after the catch predicted from the situation at the catch, per reception.' },
      { key: 'intendedAirYardsShare', column: 'percent_share_of_intended_air_yards', label: 'Share of team air yards', short: 'TAY%', unit: 'pct', decimals: 1, better: 'high', description: "Share of his team's intended air yards thrown his way." },
      { key: 'intendedAirYards', column: 'avg_intended_air_yards', label: 'Targeted air yards', short: 'TAY', unit: 'yards', decimals: 1, better: null, description: 'Average distance past the line of scrimmage of his targets.' },
      { key: 'receptions', column: 'receptions', label: 'Receptions', short: 'REC', unit: 'count', decimals: 0, better: 'high', description: 'Receptions.' },
      { key: 'targets', column: 'targets', label: 'Targets', short: 'TGT', unit: 'count', decimals: 0, better: null, description: 'Targets.' },
      { key: 'catchPct', column: 'catch_percentage', label: 'Catch %', short: 'CTCH%', unit: 'pct', decimals: 1, better: 'high', description: 'Receptions per target.' },
      { key: 'receivingYards', column: 'yards', label: 'Receiving yards', short: 'YDS', unit: 'count', decimals: 0, better: 'high', description: 'Receiving yards.' },
      { key: 'receivingTouchdowns', column: 'rec_touchdowns', label: 'Receiving touchdowns', short: 'TD', unit: 'count', decimals: 0, better: 'high', description: 'Receiving touchdowns.' },
    ],
  },
}

export const NFL_NGS_CATEGORIES = Object.keys(NGS) as NflNgsCategory[]

/** Response shape has no `column`/`scale`: those are how we read the file. */
const publicMetrics = (category: NflNgsCategory): MetricDef[] =>
  NGS[category].metrics.map(({ column: _column, scale: _scale, ...def }) => def)

const categoryList = NFL_NGS_CATEGORIES.map((key) => ({ key, label: NGS[key].label }))

export interface NgsRow {
  /** 0 = season to date (regular season only). */
  week: number
  seasonType: 'REG' | 'POST'
  gsisId: string
  name: string
  position: string | null
  team: string | null
  stats: StatValues
}

/** Reducer for one season of one category's file (the files hold every season). */
export function ngsReducer(category: NflNgsCategory, season: number) {
  const rows: NgsRow[] = []
  const wanted = String(season)
  return {
    add(r: Record<string, string>) {
      if (r.season !== wanted || !r.player_gsis_id) return
      const stats: StatValues = {}
      for (const m of NGS[category].metrics) {
        const v = num(r[m.column])
        stats[m.key] = v == null ? null : round4(v * (m.scale ?? 1))
      }
      rows.push({
        week: Number(r.week),
        seasonType: r.season_type === 'POST' ? 'POST' : 'REG',
        gsisId: r.player_gsis_id,
        name: r.player_display_name,
        position: r.player_position || null,
        team: r.team_abbr || null,
        stats,
      })
    },
    done(): NgsRow[] {
      if (rows.length === 0) throw new NoDataError(`No ${category} Next Gen Stats for ${season}`)
      return rows
    },
  }
}

export const ngsColumns = (category: NflNgsCategory) => [
  'season', 'season_type', 'week', 'player_gsis_id', 'player_display_name', 'player_position', 'team_abbr',
  ...NGS[category].metrics.map((m) => m.column),
]

const ngsFile = (category: NflNgsCategory) => `nextgen_stats/ngs_${category}.csv.gz`

const ngsDataset = (category: NflNgsCategory, season: number): Dataset<NgsRow[]> =>
  nflverseDataset({
    key: `nfl-ngs-${category}-${season}-v1`,
    file: ngsFile(category),
    columns: ngsColumns(category),
    reducer: () => ngsReducer(category, season),
  })

const PLAYERS_FILE = 'players/players.csv.gz'
const PLAYERS_COLUMNS = ['gsis_id', 'espn_id', 'last_season'] as const

/** GSIS id → ESPN athlete id. An ESPN id claimed by two players links neither. */
export function crosswalkReducer() {
  const byGsis: Record<string, string> = {}
  const claims = new Map<string, number>()
  return {
    add(r: Record<(typeof PLAYERS_COLUMNS)[number], string>) {
      if (!r.gsis_id || !/^\d+$/.test(r.espn_id) || Number(r.last_season) < 2016) return
      byGsis[r.gsis_id] = r.espn_id
      claims.set(r.espn_id, (claims.get(r.espn_id) ?? 0) + 1)
    },
    done() {
      for (const [gsis, espn] of Object.entries(byGsis)) if (claims.get(espn)! > 1) delete byGsis[gsis]
      if (Object.keys(byGsis).length === 0) throw new Error('nflverse players file has no ESPN ids')
      return byGsis
    },
  }
}

const crosswalkDataset = nflverseDataset({
  key: 'nfl-espn-ids-v1',
  file: PLAYERS_FILE,
  columns: PLAYERS_COLUMNS,
  reducer: crosswalkReducer,
})

const crosswalkSource = (read: DatasetRead<unknown> | null): DataSource => {
  const name = 'nflverse players (ESPN ids)'
  return read ? sourceOk(name, nflverseUrl(PLAYERS_FILE), read) : sourceMissing(name, nflverseUrl(PLAYERS_FILE), 'unavailable')
}
const ngsSource = (category: NflNgsCategory, read: DatasetRead<unknown>) =>
  sourceOk(`NFL Next Gen Stats ${category} via nflverse`, nflverseUrl(ngsFile(category)), read)

function identity(row: NgsRow, espnIds: Record<string, string>) {
  const team = siteTeam('NFL', row.team)
  return {
    espnId: espnIds[row.gsisId] ?? null,
    sourceId: row.gsisId,
    name: row.name,
    position: row.position,
    teamId: team?.id ?? null,
    teamAbbr: team?.abbreviation ?? row.team,
  }
}

/** One table: every qualified player for the season to date, or for one week. */
export function ngsPlayers(
  category: NflNgsCategory, rows: NgsRow[], week: number | null, espnIds: Record<string, string>,
): NextGenPlayer[] {
  const table = rows.filter((r) => r.week === (week ?? 0)).map((r) => ({ ...r, qualified: true }))
  const ranks = rankPlayers(table, NGS[category].metrics)
  return table.map((r, i) => ({ ...identity(r, espnIds), qualified: true, stats: r.stats, ranks: ranks[i] }))
}

export function ngsWeeks(rows: NgsRow[]): NextGenLeagueResponse['weeks'] {
  const weeks = new Map(rows.filter((r) => r.week > 0).map((r) => [r.week, r.seasonType]))
  return [...weeks].map(([week, seasonType]) => ({ week, seasonType })).sort((a, b) => a.week - b.week)
}

/** Season-to-date rows cover the regular season only, so playoffs do not move their end week. */
function throughWeek(rows: NgsRow[], week: number | null): number | null {
  if (week != null) return week
  const regular = ngsWeeks(rows).filter((w) => w.seasonType === 'REG')
  return regular[regular.length - 1]?.week ?? null
}

export async function nflNgsLeague(
  category: NflNgsCategory, season: number, week: number | null,
): Promise<NextGenLeagueResponse> {
  const [ngs, ids] = await Promise.all([
    readDataset(ngsDataset(category, season)),
    readDataset(crosswalkDataset).catch(() => null),
  ])
  const players = ngsPlayers(category, ngs.data, week, ids?.data ?? {})
  if (players.length === 0) {
    const what = `${category} Next Gen Stats for ${week == null ? '' : `week ${week} of `}${seasonLabel('NFL', season)}`
    throw week == null ? new NoDataError(`No ${what}`) : new NoWeekDataError(`No ${what}`)
  }
  return {
    ...buildMeta('NFL', season, { week: throughWeek(ngs.data, week) }, [ngsSource(category, ngs), crosswalkSource(ids)]),
    category,
    categories: categoryList,
    week,
    weeks: ngsWeeks(ngs.data),
    qualification: NGS[category].qualification,
    metrics: publicMetrics(category),
    players,
  }
}

export async function nflNgsPlayer(espnId: string, season: number): Promise<NextGenPlayerResponse> {
  const [ids, ...reads] = await Promise.all([
    readDataset(crosswalkDataset),
    ...NFL_NGS_CATEGORIES.map((c) => readDataset(ngsDataset(c, season))),
  ])
  const gsisId = Object.keys(ids.data).find((g) => ids.data[g] === espnId)

  let latest: NgsRow | null = null
  const categories: NextGenPlayerResponse['categories'] = []
  NFL_NGS_CATEGORIES.forEach((category, i) => {
    const rows = reads[i].data
    const own = rows.filter((r) => r.gsisId === gsisId).sort((a, b) => a.week - b.week)
    if (own.length === 0) return
    const last = own[own.length - 1]
    if (!latest || last.week > latest.week) latest = last
    const table = ngsPlayers(category, rows, null, ids.data)
    const total = table.find((p) => p.sourceId === gsisId)
    categories.push({
      category,
      label: NGS[category].label,
      metrics: publicMetrics(category),
      season: total ? { stats: total.stats, ranks: total.ranks, qualified: true } : null,
      rankedPlayers: table.length,
      weekly: own.filter((r) => r.week > 0).map(({ week, seasonType, stats }) => ({ week, seasonType, stats })),
    })
  })

  return {
    ...buildMeta('NFL', season, { week: Math.max(...reads.map((r) => throughWeek(r.data, null) ?? 0)) || null }, [
      ...NFL_NGS_CATEGORIES.map((c, i) => ngsSource(c, reads[i])), crosswalkSource(ids),
    ]),
    player: latest ? identity(latest, ids.data) : null,
    categories,
  }
}
