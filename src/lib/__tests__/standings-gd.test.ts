import { describe, it, expect } from 'vitest'
import { normalizeStandingsChildren, STANDINGS_COLUMNS } from '../standings'

const nhlChildren = [
  {
    standings: {
      entries: [
        {
          team: { abbreviation: 'VGK', displayName: 'Vegas Golden Knights' },
          stats: [
            { name: 'wins', displayValue: '12' },
            { name: 'losses', displayValue: '5' },
            { name: 'overtimeLosses', displayValue: '2' },
            { name: 'points', displayValue: '26' },
            { name: 'pointsFor', displayValue: '70' },
            { name: 'pointsAgainst', displayValue: '55' },
          ],
        },
        {
          team: { abbreviation: 'SEA', displayName: 'Seattle Kraken' },
          stats: [
            { name: 'wins', displayValue: '6' },
            { name: 'losses', displayValue: '11' },
            { name: 'overtimeLosses', displayValue: '1' },
            { name: 'points', displayValue: '13' },
            { name: 'pointsFor', displayValue: '48' },
            { name: 'pointsAgainst', displayValue: '63' },
          ],
        },
      ],
    },
  },
]

describe('NHL goal differential', () => {
  it('derives GD from goals for and against', () => {
    const rows = normalizeStandingsChildren(nhlChildren, 'NHL')
    expect(rows[0].extra.goalDifferential).toBe('+15')
    expect(rows[1].extra.goalDifferential).toBe('-15')
  })

  it('exposes a labeled GD column in the NHL table', () => {
    const column = STANDINGS_COLUMNS.NHL.find((c) => c.label === 'GD')
    expect(column?.key).toBe('goalDifferential')
  })
})
