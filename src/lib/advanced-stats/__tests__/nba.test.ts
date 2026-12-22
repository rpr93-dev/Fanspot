import { describe, expect, it } from 'vitest'
import { lastGameDate, matchEspnIds, nbaPlayers, parseNbaTable, rankNbaTeams } from '../nba'
import { fixture } from './helpers'

const teamRows = parseNbaTable(JSON.parse(fixture('nba-teams.json')))
const shooters = parseNbaTable(JSON.parse(fixture('nba-catch-shoot.json')))

describe('NBA team ratings', () => {
  const teams = rankNbaTeams(teamRows)
  const team = (abbr: string) => teams.find((t) => t.abbreviation === abbr)!

  it('knows all 30 teams', () => {
    expect(new Set(teams.map((t) => t.teamId)).size).toBe(30)
  })

  it('ranks scoring high and conceding low first, with ties shared', () => {
    expect(team('HOU').offense.offRating).toEqual({ value: 121.2, rank: 1, tied: false })
    expect(team('SAS').defense.defRating).toEqual({ value: 106.9, rank: 1, tied: false })
    expect(team('MIL').defense.defRating.rank).toBe(30)
    expect(team('UTA').overall.netRating.rank).toBe(26)
    expect(team('WSH').overall.netRating).toEqual({ value: -6.7, rank: 26, tied: true })
  })
})

describe('NBA player tracking', () => {
  const players = nbaPlayers('catchShoot', shooters, { '203999': '3112335' })
  const player = (name: string) => players.find((p) => p.name === name)!

  it('converts fractions to percentages and maps the team', () => {
    expect(player('Stephen Curry')).toMatchObject({ teamId: 'gsw', stats: { fgPct: 55.7, fg3Pct: 56.4, points: 8.3 } })
  })

  it('has no percentage without attempts and does not rank tiny samples', () => {
    expect(player('Amari Williams')).toMatchObject({ qualified: false, stats: { fga: 0, fgPct: null }, ranks: { points: null } })
    expect(player('Stephen Curry').ranks.points).toBe(1)
  })

  it('turns a 0 into null where the NBA means "no attempts"', () => {
    const [p] = nbaPlayers('rimDefense', [{ PLAYER_ID: 1, PLAYER_NAME: 'A', TEAM_ABBREVIATION: 'BOS', GP: 1, MIN: 3, DEF_RIM_FGA: 0, DEF_RIM_FG_PCT: 0, BLK: 0, STL: null }], {})
    expect(p.stats).toMatchObject({ rimFgPctAllowed: null, blocks: 0, steals: null })
  })
})

describe('matchEspnIds', () => {
  const nba = [{ PLAYER_ID: 203999, PLAYER_NAME: 'Nikola Jokić', TEAM_ABBREVIATION: 'DEN' }, { PLAYER_ID: 201939, PLAYER_NAME: 'Stephen Curry', TEAM_ABBREVIATION: 'GSW' }]

  it('needs the same full name and the same team', () => {
    expect(matchEspnIds(nba, [
      { id: '3112335', name: 'Nikola Jokic', team: 'DEN' },
      { id: '3975', name: 'Stephen Curry', team: 'GS' },
    ])).toEqual({ '203999': '3112335', '201939': '3975' })
    expect(matchEspnIds(nba, [{ id: '3112335', name: 'Nikola Jokic', team: 'LAL' }])).toEqual({})
  })

  it('links nobody when the name is ambiguous', () => {
    const twins = [{ id: '1', name: 'Nikola Jokic', team: 'DEN' }, { id: '2', name: 'Nikola Jokic Jr.', team: 'DEN' }]
    expect(matchEspnIds(nba, twins)).toEqual({})
    expect(matchEspnIds([nba[0], { ...nba[0], PLAYER_ID: 5 }], [twins[0]])).toEqual({})
  })
})

it('dates the data by the last finished game', () => {
  expect(lastGameDate([{ GAME_DATE: '2026-12-21', WL: null }, { GAME_DATE: '2026-12-20', WL: 'W' }])).toBe('2026-12-20')
  expect(lastGameDate([])).toBeNull()
})
