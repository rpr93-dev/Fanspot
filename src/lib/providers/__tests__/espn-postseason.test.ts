import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchTeamSchedule } from '../espn'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

/** ESPN answers 400 to a month-to-month `dates` range, so playoff games never arrived. */
describe('team schedule playoffs', () => {
  it('asks for playoff games by season type and never sends a date range', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-10T16:00Z'), toFake: ['Date'] })
    const game = { id: '9', date: '2026-05-02T23:30Z', season: { year: 2026 }, seasonType: { type: 3 }, competitions: [{ competitors: [{ team: { abbreviation: 'BOS' } }] }] }
    const urls: URL[] = []
    vi.stubGlobal('fetch', vi.fn(async (u: unknown) => {
      const url = new URL(String(u))
      urls.push(url)
      const playoffs = url.searchParams.get('season') === '2026' && url.searchParams.get('seasontype') === '3'
      return new Response(JSON.stringify({ events: playoffs ? [game] : [] }))
    }))
    const { events } = await fetchTeamSchedule('NBA', 'bos', 'BOS', 'http://x')
    expect(events.map((e) => e.id)).toEqual(['9'])
    expect(urls.map((u) => u.searchParams.get('dates')).filter((d) => d?.includes('-'))).toEqual([])
  })
})
