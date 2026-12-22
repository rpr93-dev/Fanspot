import { espnFetch } from '@/lib/espn-fetch'
import { normalizeName } from '@/lib/fantasy/player-matching-engine'
import { getEspnAbbr } from '@/lib/providers/espn'
import { teams } from '@/data/teams'
import { NoDataError, readDataset, serialQueue, type Dataset } from './dataset'
import { buildMeta, seasonLabel, siteTeam, sourceMissing, sourceOk } from './meta'
import { rankPlayers, rankValues, round4 } from './rank'
import type {
  DataSource, MetricDef, NbaTrackingCategory, NextGenLeagueResponse, NextGenPlayer, NextGenPlayerResponse,
  StatValues, TeamRankingRow, TeamRankingsResponse,
} from './types'

const TTL_MS = 6 * 60 * 60_000
const STATS_PAGE = 'https://www.nba.com/stats'

/** stats.nba.com hangs, rather than refusing, on requests without these browser headers. */
const NBA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://www.nba.com/',
  Origin: 'https://www.nba.com',
  Accept: '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
}

/** The endpoints reject a request that leaves out any filter, even an empty one. */
const FILTERS = {
  College: '', Conference: '', Country: '', DateFrom: '', DateTo: '', Division: '', DraftPick: '', DraftYear: '',
  GameScope: '', GameSegment: '', Height: '', LastNGames: '0', LeagueID: '00', Location: '', Month: '0',
  OpponentTeamID: '0', Outcome: '', PORound: '0', PaceAdjust: 'N', PerMode: 'PerGame', Period: '0',
  PlayerExperience: '', PlayerPosition: '', PlusMinus: 'N', Rank: 'N', SeasonSegment: '',
  SeasonType: 'Regular Season', ShotClockRange: '', StarterBench: '', TeamID: '0', TwoWay: '0',
  VsConference: '', VsDivision: '', Weight: '',
}

export type NbaRow = Record<string, unknown>

/** stats.nba.com sends column names once and rows as arrays. */
export function parseNbaTable(body: unknown): NbaRow[] {
  const table = (body as { resultSets?: { headers?: unknown; rowSet?: unknown }[] })?.resultSets?.[0]
  if (!Array.isArray(table?.headers) || !Array.isArray(table?.rowSet)) throw new Error('unexpected stats.nba.com response')
  const headers = table.headers as string[]
  return table.rowSet.map((row: unknown[]) => Object.fromEntries(headers.map((h, i) => [h, row[i]])))
}

const oneAtATime = serialQueue()

async function nbaTable(endpoint: string, params: Record<string, string>): Promise<NbaRow[]> {
  const res = await fetch(`https://stats.nba.com/stats/${endpoint}?${new URLSearchParams(params)}`, {
    headers: NBA_HEADERS, signal: AbortSignal.timeout(12_000), cache: 'no-store',
  })
  if (!res.ok) throw new Error(`stats.nba.com ${endpoint}: HTTP ${res.status}`)
  return parseNbaTable(await res.json())
}

/** Date of the latest finished game in a team game log. */
export function lastGameDate(log: NbaRow[]): string | null {
  const dates = log.filter((g) => g.WL === 'W' || g.WL === 'L').map((g) => String(g.GAME_DATE).slice(0, 10)).sort()
  return dates[dates.length - 1] ?? null
}

const LOG_REUSE_MS = 5 * 60_000
let recentLog: { season: string; at: number; throughDate: string | null } | null = null

/** Categories loaded in one go share one game log. */
async function throughDateOf(Season: string): Promise<string | null> {
  if (recentLog?.season === Season && Date.now() - recentLog.at < LOG_REUSE_MS) return recentLog.throughDate
  const log = await nbaTable('leaguegamelog', {
    Counter: '1', DateFrom: '', DateTo: '', Direction: 'DESC', LeagueID: '00', PlayerOrTeam: 'T', Season,
    SeasonType: 'Regular Season', Sorter: 'DATE',
  })
  recentLog = { season: Season, at: Date.now(), throughDate: lastGameDate(log) }
  return recentLog.throughDate
}

interface NbaData { rows: NbaRow[]; throughDate: string | null }

function nbaDataset(name: string, endpoint: string, season: number, params: Record<string, string>): Dataset<NbaData> {
  const Season = seasonLabel('NBA', season)
  return {
    key: `nba-${name}-${season}-v1`,
    ttlMs: TTL_MS,
    load: () => oneAtATime(async () => {
      // Log first: the stats fetched after it include at least every game it lists.
      const throughDate = await throughDateOf(Season)
      const rows = throughDate ? await nbaTable(endpoint, { ...FILTERS, ...params, Season }) : []
      if (rows.length === 0) throw new NoDataError(`No NBA ${name} stats for ${Season}`)
      return { data: { rows, throughDate }, etag: null, updatedAt: new Date().toISOString() }
    }),
  }
}

/** `attempts`: set where the NBA reports 0, not null, for a rate with no attempts behind it. */
type NbaMetric = MetricDef & { column: string; attempts?: string }

const pct = { unit: 'pct', decimals: 1 } as const
const each = { unit: 'number', decimals: 1 } as const
const playingTime: NbaMetric[] = [
  { key: 'games', column: 'GP', label: 'Games', short: 'GP', unit: 'count', decimals: 0, better: null, description: 'Games played.' },
  { key: 'minutes', column: 'MIN', label: 'Minutes per game', short: 'MIN', unit: 'minutes', decimals: 1, better: null, description: 'Minutes per game.' },
]

const shotMetrics = (prefix: string, what: string): NbaMetric[] => [
  { key: 'points', column: `${prefix}_PTS`, label: 'Points per game', short: 'PTS', ...each, better: 'high', description: `Points per game on ${what}.` },
  { key: 'fga', column: `${prefix}_FGA`, label: 'Attempts per game', short: 'FGA', ...each, better: null, description: `Shots per game that are ${what}.` },
  { key: 'fgPct', column: `${prefix}_FG_PCT`, label: 'Field goal %', short: 'FG%', ...pct, better: 'high', description: `Field goal percentage on ${what}.` },
  { key: 'fg3a', column: `${prefix}_FG3A`, label: 'Threes attempted per game', short: '3PA', ...each, better: null, description: `Three-point attempts per game that are ${what}.` },
  { key: 'fg3Pct', column: `${prefix}_FG3_PCT`, label: 'Three-point %', short: '3P%', ...pct, better: 'high', description: `Three-point percentage on ${what}.` },
  { key: 'efgPct', column: `${prefix}_EFG_PCT`, label: 'Effective FG %', short: 'eFG%', ...pct, better: 'high', description: `Field goal percentage on ${what}, counting a three as 1.5 makes.` },
]

const NBA: Record<NbaTrackingCategory, { label: string; measure: string; metrics: NbaMetric[] }> = {
  advanced: {
    label: 'Advanced', measure: 'Advanced',
    metrics: [
      { key: 'offRating', column: 'OFF_RATING', label: 'Offensive rating', short: 'ORTG', unit: 'rating', decimals: 1, better: 'high', description: 'Team points per 100 possessions with him on the floor.' },
      { key: 'defRating', column: 'DEF_RATING', label: 'Defensive rating', short: 'DRTG', unit: 'rating', decimals: 1, better: 'low', description: 'Points allowed per 100 possessions with him on the floor. Lower is better.' },
      { key: 'netRating', column: 'NET_RATING', label: 'Net rating', short: 'NET', unit: 'rating', decimals: 1, better: 'high', description: 'Offensive minus defensive rating.' },
      { key: 'usagePct', column: 'USG_PCT', label: 'Usage %', short: 'USG%', ...pct, better: null, description: 'Share of team possessions he finishes while on the floor.' },
      { key: 'tsPct', column: 'TS_PCT', attempts: 'FGA', label: 'True shooting %', short: 'TS%', ...pct, better: 'high', description: 'Scoring efficiency counting threes and free throws.' },
      { key: 'efgPct', column: 'EFG_PCT', attempts: 'FGA', label: 'Effective FG %', short: 'eFG%', ...pct, better: 'high', description: 'Field goal percentage counting a three as 1.5 makes.' },
      { key: 'assistPct', column: 'AST_PCT', label: 'Assist %', short: 'AST%', ...pct, better: 'high', description: "Share of teammates' baskets he assisted while on the floor." },
      { key: 'reboundPct', column: 'REB_PCT', label: 'Rebound %', short: 'REB%', ...pct, better: 'high', description: 'Share of available rebounds he grabbed while on the floor.' },
      { key: 'pie', column: 'PIE', label: 'Player impact estimate', short: 'PIE', ...pct, better: 'high', description: 'Share of all game events he produced.' },
      { key: 'pace', column: 'PACE', label: 'Pace', short: 'PACE', ...each, better: null, description: 'Possessions per 48 minutes with him on the floor.' },
    ],
  },
  speed: {
    label: 'Speed and distance', measure: 'SpeedDistance',
    metrics: [
      { key: 'avgSpeed', column: 'AVG_SPEED', label: 'Average speed', short: 'MPH', unit: 'mph', decimals: 2, better: 'high', description: 'Average speed while on the floor.' },
      { key: 'avgSpeedOffense', column: 'AVG_SPEED_OFF', label: 'Average speed on offense', short: 'OFF MPH', unit: 'mph', decimals: 2, better: 'high', description: 'Average speed on offense.' },
      { key: 'avgSpeedDefense', column: 'AVG_SPEED_DEF', label: 'Average speed on defense', short: 'DEF MPH', unit: 'mph', decimals: 2, better: 'high', description: 'Average speed on defense.' },
      { key: 'distance', column: 'DIST_MILES', label: 'Distance per game', short: 'MI', unit: 'miles', decimals: 1, better: 'high', description: 'Miles run per game.' },
    ],
  },
  drives: {
    label: 'Drives', measure: 'Drives',
    metrics: [
      { key: 'drives', column: 'DRIVES', label: 'Drives per game', short: 'DRV', ...each, better: 'high', description: 'Drives to the basket per game.' },
      { key: 'points', column: 'DRIVE_PTS', label: 'Points on drives', short: 'PTS', ...each, better: 'high', description: 'Points per game on drives.' },
      { key: 'fgPct', column: 'DRIVE_FG_PCT', attempts: 'DRIVE_FGA', label: 'Field goal % on drives', short: 'FG%', ...pct, better: 'high', description: 'Field goal percentage on drives.' },
      { key: 'assists', column: 'DRIVE_AST', label: 'Assists on drives', short: 'AST', ...each, better: 'high', description: 'Assists per game on drives.' },
      { key: 'passPct', column: 'DRIVE_PASSES_PCT', attempts: 'DRIVES', label: 'Pass % on drives', short: 'PASS%', ...pct, better: null, description: 'Share of drives that end in a pass.' },
      { key: 'turnoverPct', column: 'DRIVE_TOV_PCT', attempts: 'DRIVES', label: 'Turnover % on drives', short: 'TO%', ...pct, better: 'low', description: 'Share of drives that end in a turnover.' },
    ],
  },
  catchShoot: { label: 'Catch and shoot', measure: 'CatchShoot', metrics: shotMetrics('CATCH_SHOOT', 'catch-and-shoot jumpers') },
  pullUp: { label: 'Pull-up shooting', measure: 'PullUpShot', metrics: shotMetrics('PULL_UP', 'pull-up jumpers') },
  passing: {
    label: 'Passing', measure: 'Passing',
    metrics: [
      { key: 'passesMade', column: 'PASSES_MADE', label: 'Passes per game', short: 'PASS', ...each, better: null, description: 'Passes made per game.' },
      { key: 'assists', column: 'AST', label: 'Assists per game', short: 'AST', ...each, better: 'high', description: 'Assists per game.' },
      { key: 'potentialAssists', column: 'POTENTIAL_AST', label: 'Potential assists', short: 'POT AST', ...each, better: 'high', description: 'Passes per game that led directly to a shot, made or missed.' },
      { key: 'secondaryAssists', column: 'SECONDARY_AST', label: 'Secondary assists', short: '2ND AST', ...each, better: 'high', description: 'Passes per game to a teammate who then got the assist.' },
      { key: 'assistPoints', column: 'AST_POINTS_CREATED', label: 'Points from assists', short: 'AST PTS', ...each, better: 'high', description: 'Points per game created by his assists.' },
    ],
  },
  touches: {
    label: 'Touches', measure: 'Possessions',
    metrics: [
      { key: 'touches', column: 'TOUCHES', label: 'Touches per game', short: 'TCH', ...each, better: 'high', description: 'Times he has the ball per game.' },
      { key: 'timeOfPossession', column: 'TIME_OF_POSS', label: 'Time of possession', short: 'POSS', unit: 'minutes', decimals: 1, better: null, description: 'Minutes with the ball per game.' },
      { key: 'secondsPerTouch', column: 'AVG_SEC_PER_TOUCH', attempts: 'TOUCHES', label: 'Seconds per touch', short: 'SEC/T', unit: 'seconds', decimals: 2, better: null, description: 'Average time per touch.' },
      { key: 'dribblesPerTouch', column: 'AVG_DRIB_PER_TOUCH', attempts: 'TOUCHES', label: 'Dribbles per touch', short: 'DRIB/T', unit: 'number', decimals: 2, better: null, description: 'Average dribbles per touch.' },
      { key: 'pointsPerTouch', column: 'PTS_PER_TOUCH', attempts: 'TOUCHES', label: 'Points per touch', short: 'PTS/T', unit: 'number', decimals: 2, better: 'high', description: 'Points per touch.' },
      { key: 'paintTouches', column: 'PAINT_TOUCHES', label: 'Paint touches', short: 'PAINT', ...each, better: null, description: 'Touches in the paint per game.' },
      { key: 'postTouches', column: 'POST_TOUCHES', label: 'Post touches', short: 'POST', ...each, better: null, description: 'Post-up touches per game.' },
      { key: 'elbowTouches', column: 'ELBOW_TOUCHES', label: 'Elbow touches', short: 'ELBOW', ...each, better: null, description: 'Touches at the elbows per game.' },
    ],
  },
  rimDefense: {
    label: 'Rim defense', measure: 'Defense',
    metrics: [
      { key: 'rimFgaDefended', column: 'DEF_RIM_FGA', label: 'Rim shots defended', short: 'DFGA', ...each, better: 'high', description: 'Shots at the rim he defended per game.' },
      { key: 'rimFgPctAllowed', column: 'DEF_RIM_FG_PCT', attempts: 'DEF_RIM_FGA', label: 'Rim FG % allowed', short: 'DFG%', ...pct, better: 'low', description: 'Field goal percentage at the rim when he defends. Lower is better.' },
      { key: 'blocks', column: 'BLK', label: 'Blocks per game', short: 'BLK', ...each, better: 'high', description: 'Blocks per game.' },
      { key: 'steals', column: 'STL', label: 'Steals per game', short: 'STL', ...each, better: 'high', description: 'Steals per game.' },
    ],
  },
}

export const NBA_CATEGORIES = Object.keys(NBA) as NbaTrackingCategory[]

const metricsOf = (category: NbaTrackingCategory): NbaMetric[] => [...NBA[category].metrics, ...playingTime]
const publicMetrics = (category: NbaTrackingCategory): MetricDef[] =>
  metricsOf(category).map(({ column: _column, attempts: _attempts, ...def }) => def)
const categoryList = NBA_CATEGORIES.map((key) => ({ key, label: NBA[key].label }))

const trackingDataset = (category: NbaTrackingCategory, season: number) =>
  category === 'advanced'
    ? nbaDataset('advanced', 'leaguedashplayerstats', season, { MeasureType: 'Advanced' })
    : nbaDataset(category, 'leaguedashptstats', season, { PlayerOrTeam: 'Player', PtMeasureType: NBA[category].measure })

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export interface EspnAthlete { id: string; name: string; team: string }

/**
 * NBA person id → ESPN id. No public crosswalk exists, so both the full name
 * and the team must agree, and be unique on both sides; anything else stays
 * unlinked.
 */
export function matchEspnIds(rows: NbaRow[], athletes: EspnAthlete[]): Record<string, string> {
  const index = <T,>(items: T[], keyOf: (item: T) => string | null, idOf: (item: T) => string) => {
    const map = new Map<string, string | null>()
    for (const item of items) {
      const key = keyOf(item)
      if (key) map.set(key, map.has(key) ? null : idOf(item))
    }
    return map
  }
  const espn = index(athletes, (a) => `${normalizeName(a.name)}|${a.team}`, (a) => a.id)
  const nba = index(rows, (r) => {
    const team = siteTeam('NBA', String(r.TEAM_ABBREVIATION))
    return team && `${normalizeName(String(r.PLAYER_NAME))}|${getEspnAbbr(team.id, team.abbreviation)}`
  }, (r) => String(r.PLAYER_ID))

  const out: Record<string, string> = {}
  for (const [key, personId] of nba) {
    const espnId = espn.get(key)
    if (personId && espnId) out[personId] = espnId
  }
  return out
}

const ESPN_ATHLETES = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/statistics/byathlete'

const espnAthletes = (season: number): Dataset<EspnAthlete[]> => ({
  key: `nba-espn-athletes-${season}-v1`,
  ttlMs: 24 * 60 * 60_000,
  async load() {
    const res = await espnFetch(`${ESPN_ATHLETES}?isqualified=false&limit=1000&season=${season}&seasontype=2`, {
      signal: AbortSignal.timeout(15_000), cache: 'no-store',
    })
    if (!res.ok) throw new Error(`ESPN athletes: HTTP ${res.status}`)
    const body = (await res.json()) as { athletes?: { athlete?: Record<string, unknown> }[] }
    const data = (body.athletes ?? []).flatMap(({ athlete: a }) =>
      a?.id && a.displayName && a.teamShortName
        ? [{ id: String(a.id), name: String(a.displayName), team: String(a.teamShortName) }]
        : [])
    if (data.length === 0) throw new NoDataError('ESPN lists no NBA athletes')
    return { data, etag: null, updatedAt: new Date().toISOString() }
  },
})

const QUALIFICATION = 'Ranks: at least half as many games as the league leader, and 15 minutes per game'

export function nbaPlayers(
  category: NbaTrackingCategory, rows: NbaRow[], espnIds: Record<string, string>,
): NextGenPlayer[] {
  const metrics = metricsOf(category)
  const mostGames = Math.max(0, ...rows.map((r) => finite(r.GP) ?? 0))
  const table = rows.map((r) => {
    const stats: StatValues = {}
    for (const m of metrics) {
      const v = finite(r[m.column])
      const empty = v === 0 && m.attempts != null && !finite(r[m.attempts])
      stats[m.key] = v == null || empty ? null : round4(m.unit === 'pct' ? v * 100 : v)
    }
    return { row: r, stats, qualified: (finite(r.GP) ?? 0) * 2 >= mostGames && (finite(r.MIN) ?? 0) >= 15 }
  })
  const ranks = rankPlayers(table, metrics)
  return table.map(({ row, stats, qualified }, i) => {
    const team = siteTeam('NBA', row.TEAM_ABBREVIATION as string | null)
    const sourceId = String(row.PLAYER_ID)
    return {
      espnId: espnIds[sourceId] ?? null,
      sourceId,
      name: String(row.PLAYER_NAME),
      position: null,
      teamId: team?.id ?? null,
      teamAbbr: team?.abbreviation ?? null,
      qualified,
      stats,
      ranks: ranks[i],
    }
  })
}

const espnSource = (read: Parameters<typeof sourceOk>[2] | null): DataSource =>
  read ? sourceOk('ESPN (player links)', ESPN_ATHLETES, read) : sourceMissing('ESPN (player links)', ESPN_ATHLETES, 'unavailable')

export async function nbaTrackingLeague(category: NbaTrackingCategory, season: number): Promise<NextGenLeagueResponse> {
  const [tracking, athletes] = await Promise.all([
    readDataset(trackingDataset(category, season)),
    readDataset(espnAthletes(season)).catch(() => null),
  ])
  return {
    ...buildMeta('NBA', season, { date: tracking.data.throughDate }, [
      sourceOk(`NBA.com/stats ${NBA[category].label}`, STATS_PAGE, tracking), espnSource(athletes),
    ]),
    category,
    categories: categoryList,
    week: null,
    weeks: [],
    qualification: QUALIFICATION,
    metrics: publicMetrics(category),
    players: nbaPlayers(category, tracking.data.rows, matchEspnIds(tracking.data.rows, athletes?.data ?? [])),
  }
}

export async function nbaTrackingPlayer(espnId: string, season: number): Promise<NextGenPlayerResponse> {
  const [athletes, ...reads] = await Promise.all([
    readDataset(espnAthletes(season)),
    // One failed category must not hide the other seven.
    ...NBA_CATEGORIES.map((c) => readDataset(trackingDataset(c, season)).catch((err: Error) => err)),
  ])
  const failed = reads.filter((r): r is Error => r instanceof Error)
  if (failed.length === reads.length) throw failed[0]

  let player: NextGenPlayerResponse['player'] = null
  const categories: NextGenPlayerResponse['categories'] = []
  const sources: DataSource[] = []
  const dates: string[] = []
  NBA_CATEGORIES.forEach((category, i) => {
    const read = reads[i]
    const name = `NBA.com/stats ${NBA[category].label}`
    if (read instanceof Error) {
      sources.push(sourceMissing(name, STATS_PAGE, 'unavailable'))
      return
    }
    sources.push(sourceOk(name, STATS_PAGE, read))
    if (read.data.throughDate) dates.push(read.data.throughDate)
    const table = nbaPlayers(category, read.data.rows, matchEspnIds(read.data.rows, athletes.data))
    const own = table.find((p) => p.espnId === espnId)
    if (!own) return
    const { stats, ranks, qualified, ...who } = own
    player ??= who
    categories.push({
      category, label: NBA[category].label, metrics: publicMetrics(category),
      season: { stats, ranks, qualified }, rankedPlayers: table.filter((p) => p.qualified).length, weekly: [],
    })
  })
  // The oldest date is the only one true for every category.
  return { ...buildMeta('NBA', season, { date: dates.sort()[0] }, [...sources, espnSource(athletes)]), player, categories }
}

type NbaTeamMetric = MetricDef & { column: string }
const NBA_TEAM_METRICS: Record<'offense' | 'defense' | 'overall', NbaTeamMetric[]> = {
  offense: [{ key: 'offRating', column: 'OFF_RATING', label: 'Offensive rating', short: 'ORTG', unit: 'rating', decimals: 1, better: 'high', description: 'Points scored per 100 possessions.' }],
  defense: [{ key: 'defRating', column: 'DEF_RATING', label: 'Defensive rating', short: 'DRTG', unit: 'rating', decimals: 1, better: 'low', description: 'Points allowed per 100 possessions. Lower is better.' }],
  overall: [
    { key: 'netRating', column: 'NET_RATING', label: 'Net rating', short: 'NET', unit: 'rating', decimals: 1, better: 'high', description: 'Offensive minus defensive rating.' },
    { key: 'pace', column: 'PACE', label: 'Pace', short: 'PACE', unit: 'number', decimals: 1, better: 'high', description: 'Possessions per 48 minutes. 1st is the fastest, which is not the same as best.' },
  ],
}
const UNITS = ['offense', 'defense', 'overall'] as const

export function rankNbaTeams(rows: NbaRow[]): TeamRankingRow[] {
  const out = rows.map((r): TeamRankingRow => {
    const team = teams.find((t) => t.sport === 'NBA' && t.name === r.TEAM_NAME)
    if (!team) throw new Error(`Unknown NBA team ${String(r.TEAM_NAME)}`)
    return {
      teamId: team.id, abbreviation: team.abbreviation, name: team.name, games: finite(r.GP) ?? 0,
      offense: {}, defense: {}, overall: {},
    }
  })
  for (const unit of UNITS) {
    for (const m of NBA_TEAM_METRICS[unit]) {
      rankValues(rows.map((r) => finite(r[m.column])), m.better).forEach((v, i) => { out[i][unit][m.key] = v })
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function nbaTeamRankings(season: number): Promise<TeamRankingsResponse> {
  const read = await readDataset(nbaDataset('teams', 'leaguedashteamstats', season, { MeasureType: 'Advanced' }))
  const strip = (metrics: NbaTeamMetric[]): MetricDef[] => metrics.map(({ column: _column, ...def }) => def)
  return {
    ...buildMeta('NBA', season, { date: read.data.throughDate }, [sourceOk('NBA.com/stats Advanced', STATS_PAGE, read)]),
    seasonType: 'REG',
    metrics: {
      offense: strip(NBA_TEAM_METRICS.offense), defense: strip(NBA_TEAM_METRICS.defense), overall: strip(NBA_TEAM_METRICS.overall),
    },
    complete: true,
    teams: rankNbaTeams(read.data.rows),
  }
}
