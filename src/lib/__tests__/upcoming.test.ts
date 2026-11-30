import { describe, it, expect } from 'vitest'
import { groupUpcomingByDay } from '../upcoming'
import { dayLabel, toDateKey, type NormalizedGame } from '../models'

/** Local-time helper: 2026-11-DD at HH:00 in the runner's timezone. */
const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 0).toISOString()

const game = (id: string, iso: string) =>
  ({ id, sport: 'NBA', date: iso, status: { phase: 'pre' } }) as unknown as NormalizedGame

const session = (id: string, iso: string) => ({
  id,
  dateStart: iso,
  state: 'upcoming' as const,
})

describe('groupUpcomingByDay', () => {
  it('interleaves F1 sessions and games by local start time', () => {
    const days = groupUpcomingByDay(
      [game('nba10pm', at(20, 22)), game('nba7pm', at(21, 19))],
      [session('quali11pm', at(20, 23)), session('race8pm', at(21, 20))],
    )

    expect(days.map((d) => d.items.map((i) => (i.kind === 'game' ? i.game.id : i.session.id)))).toEqual([
      ['nba10pm', 'quali11pm'],
      ['nba7pm', 'race8pm'],
    ])
  })

  it('labels each group with the local date it starts on', () => {
    const friday = toDateKey(new Date(at(20, 22)))
    const saturday = toDateKey(new Date(at(21, 20)))
    const days = groupUpcomingByDay(
      [game('nba10pm', at(20, 22))],
      [session('race8pm', at(21, 20))],
    )

    expect(days.map((d) => d.key)).toEqual([friday, saturday])
    expect(days[0].label).toBe(dayLabel(friday))
    expect(days[1].label).toBe(dayLabel(saturday))
    // Saturday's race is never grouped under Friday's label.
    expect(days[1].label).not.toBe(days[0].label)
  })

  it('caps the merged list and drops sessions that already went live', () => {
    const days = groupUpcomingByDay(
      [game('a', at(20, 18)), game('b', at(20, 19)), game('c', at(20, 20))],
      [{ id: 'live', dateStart: at(20, 17), state: 'live' as const }],
      2,
    )

    expect(days.flatMap((d) => d.items).length).toBe(2)
    expect(days[0].items.map((i) => (i.kind === 'game' ? i.game.id : i.session.id))).toEqual(['a', 'b'])
  })
})
