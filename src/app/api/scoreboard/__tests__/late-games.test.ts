import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const event = (state: string) => ({
  id: '1', date: '2026-12-22T03:30:00Z', name: 'DEN at LAC',
  competitions: [{ status: { type: { state, completed: state === 'post' } }, competitors: [
    { homeAway: 'home', score: '50', team: { abbreviation: 'LAC' } },
    { homeAway: 'away', score: '48', team: { abbreviation: 'DEN' } },
  ] }],
})
let state = 'in'
const upstream = vi.fn(async () => new Response(JSON.stringify({ events: [event(state)] })))

async function board() {
  const { GET } = await import('../multi/route')
  return (await GET(new Request('http://x/api/scoreboard/multi?date=20261221&sports=NBA'))).json()
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers({ toFake: ['Date'] })
  upstream.mockClear()
  vi.stubGlobal('fetch', upstream)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('a game still on after midnight Eastern', () => {
  it('keeps refreshing on the previous day’s board, then settles once final', async () => {
    state = 'in'
    vi.setSystemTime(new Date('2026-12-22T05:05:00Z')) // 00:05 ET on the 22nd
    await board()
    vi.setSystemTime(new Date('2026-12-22T05:06:00Z'))
    state = 'post'
    expect((await board()).leagues.NBA[0].status.phase).toBe('final')
    expect(upstream).toHaveBeenCalledTimes(2)
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'))
    await board()
    expect(upstream).toHaveBeenCalledTimes(2)
  })
})
