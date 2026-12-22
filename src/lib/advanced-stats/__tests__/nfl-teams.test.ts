import { describe, expect, it } from 'vitest'
import { playsReducer, rankNflTeams, scoresReducer, teamGamesReducer } from '../nfl-teams'
import { reduceCsv } from './helpers'

const games = reduceCsv('stats-team.csv', [
  'week', 'team', 'season_type', 'game_id', 'opponent_team', 'passing_yards', 'sack_yards_lost', 'rushing_yards',
  'passing_interceptions', 'fumbles_lost_total', 'sacks_suffered',
], teamGamesReducer())
const scores = reduceCsv(
  'games.csv', ['game_id', 'season', 'away_team', 'away_score', 'home_team', 'home_score'], scoresReducer(2026),
)
const plays = reduceCsv('pbp.csv', [
  'game_id', 'posteam', 'season_type', 'pass', 'rush', 'epa', 'success', 'third_down_converted', 'third_down_failed',
  'fixed_drive', 'fixed_drive_result', 'drive_inside20', 'down', 'play_type',
], playsReducer())

const values = (abbr: string, unit: 'offense' | 'defense', rows = rankNflTeams(games, scores, plays)) => {
  const team = rows.find((t) => t.abbreviation === abbr)!
  return Object.fromEntries(Object.entries(team[unit]).map(([k, v]) => [k, v.value]))
}

describe('rankNflTeams', () => {
  // Expected numbers are ESPN's box scores of CHI 28 @ BUF 34 (week 15) and KC 35 @ ATL 13 (week 10).
  it.each([
    ['KC', { points: 35, totalYards: 461, passingYards: 339, rushingYards: 122, turnovers: 0, sacks: 1, thirdDownPct: 400 / 13, redZonePct: 100 }],
    ['ATL', { points: 13, totalYards: 370, passingYards: 270, rushingYards: 100, turnovers: 2, sacks: 3, thirdDownPct: 500 / 16, redZonePct: 20 }],
    ['CHI', { points: 28, totalYards: 465, passingYards: 350, rushingYards: 115, turnovers: 0, sacks: 5, thirdDownPct: 600 / 11, redZonePct: 100 }],
    ['BUF', { points: 34, totalYards: 444, passingYards: 275, rushingYards: 169, turnovers: 1, sacks: 3, thirdDownPct: 50, redZonePct: 200 / 3 }],
  ])('matches the published box score of %s', (abbr, expected) => {
    const own = values(abbr, 'offense')
    for (const [key, value] of Object.entries(expected)) expect(own[key], key).toBeCloseTo(value, 3)
  })

  it("mirrors a team's offence into its opponent's defence", () => {
    expect(values('BUF', 'defense')).toEqual(values('CHI', 'offense'))
    expect(values('CHI', 'defense')).toEqual(values('BUF', 'offense'))
  })

  it('puts the best unit first on both sides of the ball', () => {
    const rank = (abbr: string, unit: 'offense' | 'defense', key: string) =>
      rankNflTeams(games, scores, plays).find((t) => t.abbreviation === abbr)![unit][key]
    expect(rank('KC', 'offense', 'points').rank).toBe(1)
    expect(rank('KC', 'defense', 'points').rank).toBe(1) // allowed 13, the fewest
    expect(rank('ATL', 'defense', 'points').rank).toBe(4) // allowed 35, the most
    expect(rank('ATL', 'offense', 'turnovers').rank).toBe(4) // lost it most
    expect(rank('KC', 'defense', 'turnovers').rank).toBe(1) // took it most
    expect(rank('BUF', 'defense', 'sacks').rank).toBe(1) // 5 sacks, the most
    expect(rank('KC', 'offense', 'turnovers')).toEqual({ value: 0, rank: 1, tied: true })
  })

  it('averages over games played, so a bye does not count against a team', () => {
    const extra = { ...games.find((g) => g.team === 'KC')!, gameId: 'x', rushingYards: 100 }
    const rows = rankNflTeams([...games, extra], scores, plays)
    expect(values('KC', 'offense', rows).rushingYards).toBe(111)
    expect(rows.find((t) => t.abbreviation === 'KC')!.games).toBe(2)
  })

  it('leaves play-by-play metrics null, not 0, until it is loaded', () => {
    const team = rankNflTeams(games, scores, null)[0]
    for (const key of ['thirdDownPct', 'redZonePct', 'epaPerPlay', 'successRate']) {
      expect(team.offense[key]).toEqual({ value: null, rank: null, tied: false })
    }
    expect(team.offense.totalYards.rank).not.toBeNull()
  })
})

it('ignores games without a final score and other seasons', () => {
  expect(Object.keys(scores).sort()).toEqual([
    '2026_10_KC_ATL:ATL', '2026_10_KC_ATL:KC', '2026_15_CHI_BUF:BUF', '2026_15_CHI_BUF:CHI',
  ])
})
