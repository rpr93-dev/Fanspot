import { describe, it, expect } from 'vitest'
import {
  normalizeStandingsChildren,
  groupStandingsRows,
  playoffSpots,
  statMapOf,
  STANDINGS_COLUMNS,
} from '../standings'

const nflChildren = [
  {
    name: 'American Football Conference',
    abbreviation: 'AFC',
    standings: {
      entries: [
        {
          team: { abbreviation: 'BAL', displayName: 'Baltimore Ravens', logos: [{ href: 'bal.png' }] },
          stats: [
            { name: 'wins', displayValue: '1' },
            { name: 'losses', displayValue: '0' },
            { name: 'ties', displayValue: '0' },
            { name: 'winPercent', displayValue: '1.000' },
            { name: 'pointsFor', displayValue: '41' },
            { name: 'pointsAgainst', displayValue: '23' },
            { name: 'streak', displayValue: 'W1' },
          ],
        },
        {
          team: { abbreviation: 'KC', displayName: 'Kansas City Chiefs', logos: [{ href: 'kc.png' }] },
          stats: [
            { name: 'wins', displayValue: '0' },
            { name: 'losses', displayValue: '1' },
            { name: 'ties', displayValue: '0' },
            { name: 'winPercent', displayValue: '.000' },
            { name: 'pointsFor', displayValue: '20' },
            { name: 'pointsAgainst', displayValue: '27' },
            { name: 'streak', displayValue: 'L1' },
          ],
        },
      ],
    },
  },
]

describe('statMapOf', () => {
  it('maps name -> displayValue', () => {
    expect(statMapOf([{ name: 'wins', displayValue: '90' }])).toEqual({ wins: '90' })
    expect(statMapOf(null as any)).toEqual({})
  })
})

describe('normalizeStandingsChildren', () => {
  it('normalizes rows with grouping keys and computed records', () => {
    const rows = normalizeStandingsChildren(nflChildren, 'NFL')
    expect(rows).toHaveLength(2)
    const bal = rows.find((r) => r.abbr === 'BAL')!
    expect(bal.name).toBe('Baltimore Ravens')
    expect(bal.teamId).toBe('bal')
    expect(bal.conference).toBe('AFC')
    expect(bal.division).toBe('North')
    expect(bal.wins).toBe(1)
    expect(bal.pct).toBe(1)
    expect(bal.extra.record).toBe('1-0')
    expect(bal.extra.streak).toBe('W1')
  })

  it('handles missing stats gracefully', () => {
    const rows = normalizeStandingsChildren(
      [{ standings: { entries: [{ team: { abbreviation: 'XX' }, stats: [] }] } }],
      'NBA',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].wins).toBeNull()
    expect(rows[0].conference).toBe('')
  })

  it('skips entries without abbreviations', () => {
    const rows = normalizeStandingsChildren(
      [{ standings: { entries: [{ team: {}, stats: [] }] } }],
      'MLB',
    )
    expect(rows).toHaveLength(0)
  })
})

describe('groupStandingsRows', () => {
  it('groups by conference/division sorted by pct', () => {
    const rows = normalizeStandingsChildren(nflChildren, 'NFL')
    const groups = groupStandingsRows(rows)
    expect(groups).toHaveLength(1)
    expect(groups[0].name).toBe('AFC')
    const north = groups[0].divisions.find((d) => d.name === 'North')!
    expect(north.teams[0].abbr).toBe('BAL')
    const west = groups[0].divisions.find((d) => d.name === 'West')!
    expect(west.teams[0].abbr).toBe('KC')
  })
})

describe('STANDINGS_COLUMNS', () => {
  it('covers all sports with record first', () => {
    for (const sport of ['NFL', 'NBA', 'NHL', 'MLB'] as const) {
      expect(STANDINGS_COLUMNS[sport].length).toBeGreaterThan(0)
      expect(STANDINGS_COLUMNS[sport][0].key).toBe('record')
    }
  })
})

/** Records, points and seeds as ESPN sent them on 2026-12-21. */
const entry = (abbreviation: string, playoffSeed: number, stats: Record<string, string>) => ({
  team: { abbreviation, displayName: abbreviation },
  stats: Object.entries({ playoffSeed: String(playoffSeed), ...stats }).map(([name, displayValue]) => ({ name, displayValue })),
})
const nhl = (abbr: string, seed: number, points: number, wins: number, losses: number, otl: number) =>
  entry(abbr, seed, { points: String(points), wins: String(wins), losses: String(losses), overtimeLosses: String(otl) })
const rowsOf = (sport: 'NFL' | 'NBA' | 'NHL' | 'MLB', entries: unknown[]) =>
  normalizeStandingsChildren([{ standings: { entries } }], sport)

describe('standings order', () => {
  it('ranks the NHL on points, not wins per decision', () => {
    // WSH is 19-15-0 (.559) and NYR 18-16-3 (.529), but NYR has the extra point.
    const rows = rowsOf('NHL', [nhl('WSH', 11, 38, 19, 15, 0), nhl('NYR', 10, 39, 18, 16, 3)])
    expect(groupStandingsRows(rows)[0].divisions[0].teams.map((t) => t.abbr)).toEqual(['NYR', 'WSH'])
    const seedless = rows.map((r) => ({ ...r, extra: { ...r.extra, playoffSeed: '' } }))
    expect(groupStandingsRows(seedless)[0].divisions[0].teams.map((t) => t.abbr)).toEqual(['NYR', 'WSH'])
  })

  it('counts an NFL tie as half a win when only a record is known', () => {
    const rows = rowsOf('NFL', [
      entry('CLE', NaN, { wins: '8', losses: '6', ties: '0' }),
      entry('PIT', NaN, { wins: '8', losses: '5', ties: '1' }),
      entry('CIN', NaN, { wins: '9', losses: '5', ties: '0' }),
    ])
    expect(groupStandingsRows(rows)[0].divisions[0].teams.map((t) => t.abbr)).toEqual(['CIN', 'PIT', 'CLE'])
  })
})

describe('playoffSpots', () => {
  it('NHL: three per division, then two wild cards', () => {
    const spots = playoffSpots('NHL', rowsOf('NHL', [
      nhl('EDM', 1, 58, 27, 8, 4), nhl('MIN', 2, 55, 24, 7, 7), nhl('COL', 3, 49, 22, 9, 5), nhl('VGK', 4, 47, 19, 8, 9),
      nhl('NSH', 5, 45, 19, 10, 7), nhl('UTA', 6, 45, 20, 13, 5), nhl('DAL', 7, 44, 21, 12, 2), nhl('STL', 8, 44, 20, 14, 4),
      nhl('WPG', 9, 41, 18, 15, 5), nhl('SJ', 10, 39, 18, 18, 3), nhl('SEA', 11, 37, 15, 13, 7),
    ]))
    // San Jose is third in the Pacific, so it is in ahead of St. Louis and Winnipeg, who have more points.
    expect([...spots.keys()].sort()).toEqual(['COL', 'DAL', 'EDM', 'MIN', 'NSH', 'SJ', 'UTA', 'VGK'])
  })

  it('NFL: seven per conference, not everyone in a division of four', () => {
    const won = (w: number) => ({ wins: String(w), losses: String(14 - w) })
    const spots = playoffSpots('NFL', rowsOf('NFL', [
      entry('DEN', 2, won(11)), entry('KC', 5, won(9)), entry('LV', 10, won(5)), entry('LAC', 15, won(2)), entry('CLE', 7, won(8)),
    ]))
    expect([...spots.keys()].sort()).toEqual(['CLE', 'DEN', 'KC'])
  })

  it('NBA: six in, seven to ten in the play-in', () => {
    const w = { wins: '15', losses: '13' }
    const spots = playoffSpots('NBA', rowsOf('NBA', [entry('ORL', 6, w), entry('NY', 7, w), entry('IND', 10, w), entry('CHI', 11, w)]))
    expect(Object.fromEntries(spots)).toEqual({ ORL: 'in', NY: 'play-in', IND: 'play-in' })
  })

  it('MLB: six per league, so a team outside the top six is out whatever its division rank', () => {
    const w = { wins: '86', losses: '76' }
    const spots = playoffSpots('MLB', rowsOf('MLB', [entry('SD', 4, w), entry('PHI', 6, w), entry('ARI', 7, w)]))
    expect([...spots.keys()]).toEqual(['SD', 'PHI'])
  })

  it('says nothing before the first game', () => {
    expect(playoffSpots('NFL', rowsOf('NFL', [entry('BUF', 1, { wins: '0', losses: '0' })])).size).toBe(0)
  })
})
