import { describe, it, expect } from 'vitest'
import { rosterAthletes, athleteIdFor } from '@/lib/rosterIds'

describe('rosterAthletes', () => {
  it('reads flat and grouped ESPN rosters, dropping bad ids', () => {
    expect(rosterAthletes({ athletes: [{ id: '1', displayName: 'A B' }, { id: 'x', displayName: 'C D' }] })).toEqual([{ id: '1', displayName: 'A B' }])
    expect(rosterAthletes({ athletes: [{ position: 'offense', items: [{ id: '2', displayName: 'E F' }] }] })).toEqual([{ id: '2', displayName: 'E F' }])
    expect(rosterAthletes(null)).toEqual([])
  })
})

describe('athleteIdFor', () => {
  const roster = [
    { id: '10', displayName: 'Shai Gilgeous-Alexander' },
    { id: '11', displayName: 'Jalen Williams' },
    { id: '12', displayName: 'Jaylin Williams' },
  ]
  it('matches exact names', () => {
    expect(athleteIdFor(roster, 'Shai Gilgeous-Alexander')).toBe('10')
    expect(athleteIdFor(roster, 'Jalen Williams')).toBe('11')
  })
  it('never guesses between two possible players', () => {
    expect(athleteIdFor(roster, 'J. Williams')).toBeNull()
  })
  it('returns null for unknown players', () => {
    expect(athleteIdFor(roster, 'Nobody Here')).toBeNull()
  })
})
