import { num } from './csv'
import { NoDataError, readDataset, serialQueue, type Dataset } from './dataset'
import { buildMeta, siteTeam, sourceMissing, sourceOk } from './meta'
import { nflverseDataset, nflverseUrl } from './nflverse'
import { rankValues } from './rank'
import type { MetricDef, TeamRankingRow, TeamRankingsResponse } from './types'

const perGame = { unit: 'number', decimals: 1 } as const
const rate = { unit: 'pct', decimals: 1 } as const
const epa = { unit: 'epa', decimals: 3 } as const

/** Same keys on both sides. Defence values describe what opponents did. */
export const NFL_TEAM_METRICS: { offense: MetricDef[]; defense: MetricDef[] } = {
  offense: [
    { key: 'points', label: 'Points per game', short: 'PTS/G', ...perGame, better: 'high', description: 'Points scored per game, all scores included.' },
    { key: 'totalYards', label: 'Total yards per game', short: 'YDS/G', ...perGame, better: 'high', description: 'Rushing plus net passing yards per game.' },
    { key: 'passingYards', label: 'Passing yards per game', short: 'PASS/G', ...perGame, better: 'high', description: 'Net passing yards per game (sack yards subtracted).' },
    { key: 'rushingYards', label: 'Rushing yards per game', short: 'RUSH/G', ...perGame, better: 'high', description: 'Rushing yards per game.' },
    { key: 'turnovers', label: 'Turnovers per game', short: 'TO/G', unit: 'number', decimals: 2, better: 'low', description: 'Interceptions plus lost fumbles per game. Fewer is better.' },
    { key: 'sacks', label: 'Sacks allowed per game', short: 'SCK/G', unit: 'number', decimals: 2, better: 'low', description: 'Times sacked per game. Fewer is better.' },
    { key: 'thirdDownPct', label: 'Third-down %', short: '3RD%', ...rate, better: 'high', description: 'Third downs converted.' },
    { key: 'redZonePct', label: 'Red-zone touchdown %', short: 'RZ%', ...rate, better: 'high', description: 'Drives inside the 20 that ended in a touchdown.' },
    { key: 'epaPerPlay', label: 'EPA per play', short: 'EPA', ...epa, better: 'high', description: 'Expected points added per pass or run.' },
    { key: 'successRate', label: 'Success rate', short: 'SR%', ...rate, better: 'high', description: 'Share of passes and runs with positive expected points added.' },
  ],
  defense: [
    { key: 'points', label: 'Points allowed per game', short: 'PTS/G', ...perGame, better: 'low', description: 'Points allowed per game, all scores included. Fewer is better.' },
    { key: 'totalYards', label: 'Total yards allowed per game', short: 'YDS/G', ...perGame, better: 'low', description: 'Rushing plus net passing yards allowed per game. Fewer is better.' },
    { key: 'passingYards', label: 'Passing yards allowed per game', short: 'PASS/G', ...perGame, better: 'low', description: 'Net passing yards allowed per game. Fewer is better.' },
    { key: 'rushingYards', label: 'Rushing yards allowed per game', short: 'RUSH/G', ...perGame, better: 'low', description: 'Rushing yards allowed per game. Fewer is better.' },
    { key: 'turnovers', label: 'Takeaways per game', short: 'TO/G', unit: 'number', decimals: 2, better: 'high', description: 'Interceptions plus fumbles recovered from opponents per game. More is better.' },
    { key: 'sacks', label: 'Sacks per game', short: 'SCK/G', unit: 'number', decimals: 2, better: 'high', description: 'Sacks made per game. More is better.' },
    { key: 'thirdDownPct', label: 'Third-down % allowed', short: '3RD%', ...rate, better: 'low', description: 'Third downs opponents converted. Lower is better.' },
    { key: 'redZonePct', label: 'Red-zone touchdown % allowed', short: 'RZ%', ...rate, better: 'low', description: 'Opponent drives inside the 20 that ended in a touchdown. Lower is better.' },
    { key: 'epaPerPlay', label: 'EPA per play allowed', short: 'EPA', ...epa, better: 'low', description: 'Expected points opponents added per pass or run. Lower is better.' },
    { key: 'successRate', label: 'Success rate allowed', short: 'SR%', ...rate, better: 'low', description: "Share of opponents' passes and runs with positive expected points added. Lower is better." },
  ],
}

export interface TeamGame {
  gameId: string
  week: number
  team: string
  opponent: string
  passingYards: number | null
  rushingYards: number | null
  turnovers: number | null
  sacks: number | null
}

const TEAM_COLUMNS = [
  'week', 'team', 'season_type', 'game_id', 'opponent_team', 'passing_yards', 'sack_yards_lost', 'rushing_yards',
  'passing_interceptions', 'fumbles_lost_total', 'sacks_suffered',
] as const

const plus = (a: number | null, b: number | null) => (a == null || b == null ? null : a + b)

export function teamGamesReducer() {
  const games: TeamGame[] = []
  return {
    add(r: Record<(typeof TEAM_COLUMNS)[number], string>) {
      if (r.season_type !== 'REG') return
      const lost = num(r.sack_yards_lost)
      games.push({
        gameId: r.game_id,
        week: Number(r.week),
        team: r.team,
        opponent: r.opponent_team,
        // Lost sack yards are stored as a negative number.
        passingYards: plus(num(r.passing_yards), lost == null ? null : -Math.abs(lost)),
        rushingYards: num(r.rushing_yards),
        turnovers: plus(num(r.passing_interceptions), num(r.fumbles_lost_total)),
        sacks: num(r.sacks_suffered),
      })
    },
    done() {
      if (games.length === 0) throw new NoDataError('No regular-season team stats yet')
      return games
    },
  }
}

const SCORE_COLUMNS = ['game_id', 'season', 'away_team', 'away_score', 'home_team', 'home_score'] as const

/** `gameId:team` → points, finished games only. */
export function scoresReducer(season: number) {
  const points: Record<string, number> = {}
  return {
    add(r: Record<(typeof SCORE_COLUMNS)[number], string>) {
      const away = num(r.away_score)
      const home = num(r.home_score)
      if (r.season !== String(season) || away == null || home == null) return
      points[`${r.game_id}:${r.away_team}`] = away
      points[`${r.game_id}:${r.home_team}`] = home
    },
    done() {
      if (Object.keys(points).length === 0) throw new NoDataError(`No final scores for ${season}`)
      return points
    },
  }
}

export interface PlayTotals {
  plays: number
  epa: number
  successes: number
  thirdDowns: number
  thirdDownsConverted: number
  redZoneTrips: number
  redZoneTouchdowns: number
}

const PBP_COLUMNS = [
  'game_id', 'posteam', 'season_type', 'pass', 'rush', 'epa', 'success', 'third_down_converted', 'third_down_failed',
  'fixed_drive', 'fixed_drive_result', 'drive_inside20', 'down', 'play_type',
] as const

/** `gameId:team on offence` → play totals. */
export function playsReducer() {
  const totals: Record<string, PlayTotals> = {}
  const trips = new Set<string>()
  return {
    add(r: Record<(typeof PBP_COLUMNS)[number], string>) {
      if (r.season_type !== 'REG' || !r.posteam) return
      const key = `${r.game_id}:${r.posteam}`
      const t = (totals[key] ??= {
        plays: 0, epa: 0, successes: 0, thirdDowns: 0, thirdDownsConverted: 0, redZoneTrips: 0, redZoneTouchdowns: 0,
      })
      const epaValue = num(r.epa)
      // nflverse convention: called passes and runs, incl. those ended by a penalty; no kneels, spikes or kicks.
      if ((r.pass === '1' || r.rush === '1') && epaValue != null) {
        t.plays++
        t.epa += epaValue
        if (r.success === '1') t.successes++
      }
      if (r.third_down_converted === '1') { t.thirdDowns++; t.thirdDownsConverted++ }
      if (r.third_down_failed === '1') t.thirdDowns++
      // Only downs count: after a muffed kick the drive also carries the other team's kick row.
      if (r.drive_inside20 === '1' && num(r.down) != null) {
        const trip = `${key}:${r.fixed_drive}`
        if (!trips.has(trip)) {
          trips.add(trip)
          t.redZoneTrips++
          if (r.fixed_drive_result === 'Touchdown') t.redZoneTouchdowns++
        }
      }
    },
    done() {
      if (Object.keys(totals).length === 0) throw new NoDataError('No regular-season plays yet')
      return totals
    },
  }
}

const mean = (values: (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v != null)
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null
}
const ratio = (top: number, bottom: number, scale = 1) => (bottom > 0 ? (top / bottom) * scale : null)

/** Season values of one side: `rows` are the offence rows of the games involved. */
function unitValues(rows: TeamGame[], scores: Record<string, number> | null, plays: Record<string, PlayTotals> | null) {
  const sum = (field: keyof PlayTotals) => rows.reduce((n, g) => n + (plays?.[`${g.gameId}:${g.team}`]?.[field] ?? 0), 0)
  return {
    points: mean(rows.map((g) => scores?.[`${g.gameId}:${g.team}`] ?? null)),
    totalYards: mean(rows.map((g) => plus(g.passingYards, g.rushingYards))),
    passingYards: mean(rows.map((g) => g.passingYards)),
    rushingYards: mean(rows.map((g) => g.rushingYards)),
    turnovers: mean(rows.map((g) => g.turnovers)),
    sacks: mean(rows.map((g) => g.sacks)),
    thirdDownPct: ratio(sum('thirdDownsConverted'), sum('thirdDowns'), 100),
    redZonePct: ratio(sum('redZoneTouchdowns'), sum('redZoneTrips'), 100),
    epaPerPlay: ratio(sum('epa'), sum('plays')),
    successRate: ratio(sum('successes'), sum('plays'), 100),
  } as Record<string, number | null>
}

/**
 * Ranks every team. Everything is per game or a rate, so a team that has had
 * its bye compares fairly with one that has not.
 */
export function rankNflTeams(
  games: TeamGame[], scores: Record<string, number> | null, plays: Record<string, PlayTotals> | null,
): TeamRankingRow[] {
  const abbrs = [...new Set(games.map((g) => g.team))]
  const offense = abbrs.map((a) => unitValues(games.filter((g) => g.team === a), scores, plays))
  const defense = abbrs.map((a) => unitValues(games.filter((g) => g.opponent === a), scores, plays))
  const rows = abbrs.flatMap((abbr): TeamRankingRow[] => {
    const team = siteTeam('NFL', abbr)
    if (!team) return []
    return [{
      teamId: team.id, abbreviation: team.abbreviation, name: team.name,
      games: games.filter((g) => g.team === abbr).length, offense: {}, defense: {}, overall: {},
    }]
  })
  if (rows.length !== abbrs.length) throw new Error(`Unknown NFL team in ${abbrs.join(', ')}`)
  for (const [unit, values] of [['offense', offense], ['defense', defense]] as const) {
    for (const m of NFL_TEAM_METRICS[unit]) {
      rankValues(values.map((v) => v[m.key]), m.better).forEach((r, i) => { rows[i][unit][m.key] = r })
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name))
}

const teamFile = (season: number) => `stats_team/stats_team_week_${season}.csv`
const SCORES_FILE = 'schedules/games.csv'
const pbpFile = (season: number) => `pbp/play_by_play_${season}.csv.gz`

const oneAtATime = serialQueue()

/** ~78 MB of CSV, reduced to seven numbers per team and game while it streams. */
function playsDataset(season: number): Dataset<Record<string, PlayTotals>> {
  const ds = nflverseDataset({
    key: `nfl-plays-${season}-v1`,
    file: pbpFile(season),
    columns: PBP_COLUMNS,
    timeoutMs: 120_000,
    reducer: playsReducer,
  })
  return { ...ds, load: (etag) => oneAtATime(() => ds.load(etag)) }
}

export async function nflTeamRankings(season: number): Promise<TeamRankingsResponse> {
  const [team, scores, plays] = await Promise.all([
    readDataset(nflverseDataset({
      key: `nfl-team-games-${season}-v1`, file: teamFile(season), columns: TEAM_COLUMNS, reducer: teamGamesReducer,
    })),
    readDataset(nflverseDataset({
      key: `nfl-scores-${season}-v1`, file: SCORES_FILE, columns: SCORE_COLUMNS, reducer: () => scoresReducer(season),
    })).catch(() => null),
    // Play-by-play never holds up a request: until it is parsed, its four metrics are null.
    readDataset(playsDataset(season), { wait: false }).catch(() => 'unavailable' as const),
  ])
  const playsRead = plays === 'unavailable' ? null : plays

  return {
    ...buildMeta('NFL', season, { week: Math.max(...team.data.map((g) => g.week)) }, [
      sourceOk('nflverse team stats', nflverseUrl(teamFile(season)), team),
      scores
        ? sourceOk('nflverse schedules (scores)', nflverseUrl(SCORES_FILE), scores)
        : sourceMissing('nflverse schedules (scores)', nflverseUrl(SCORES_FILE), 'unavailable'),
      playsRead
        ? sourceOk('nflverse play-by-play', nflverseUrl(pbpFile(season)), playsRead)
        : sourceMissing('nflverse play-by-play', nflverseUrl(pbpFile(season)), plays === null ? 'loading' : 'unavailable'),
    ]),
    seasonType: 'REG',
    metrics: { ...NFL_TEAM_METRICS, overall: [] },
    complete: scores != null && playsRead != null,
    teams: rankNflTeams(team.data, scores?.data ?? null, playsRead?.data ?? null),
  }
}
