import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let status = 200
let home = 100
let final = false
const summary = () => ({
  header: { competitions: [{
    status: { displayClock: '3:03', period: 2, type: { state: final ? 'post' : 'in', completed: final, shortDetail: final ? 'Final' : '3:03 - 2nd' } },
    competitors: [{ homeAway: 'home', score: String(home), team: { abbreviation: 'LAL' } }, { homeAway: 'away', score: '90', team: { abbreviation: 'IND' } }],
  }] },
  boxscore: {
    teams: [{ team: { abbreviation: 'LAL' }, statistics: [] }, { team: { abbreviation: 'IND' }, statistics: [] }],
    players: [{ team: { abbreviation: 'LAL' }, statistics: [{ name: 'forwards', labels: ['PTS'], athletes: [{ athlete: { id: '1', displayName: 'A' }, stats: ['20'] }] }] }],
  },
  plays: [{ id: 'p1', text: 'Tip', period: { number: 1 } }],
})
const upstream = vi.fn(async () => new Response(JSON.stringify(summary()), { status }))

const routes = {
  'box-score': () => import('../route'),
  plays: () => import('../../plays/route'),
  'live-stats': () => import('../../live-stats/route'),
}
async function get(route: keyof typeof routes) {
  const { GET } = await routes[route]()
  const res: Response = await GET(new Request(`http://x/api/${route}?sport=NHL&eventId=42`))
  return { status: res.status, body: await res.json() }
}
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms)

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers({ toFake: ['Date'] })
  status = 200; home = 100; final = false
  upstream.mockClear()
  vi.stubGlobal('fetch', upstream)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('one ESPN call per live game per poll', () => {
  it('two tabs asking for box score and plays share a call, and the next poll is fresh', async () => {
    await Promise.all([get('box-score'), get('plays'), get('box-score'), get('plays')])
    expect(upstream).toHaveBeenCalledTimes(1)
    home = 102
    wait(15_000)
    const { body } = await get('box-score')
    expect(body.boxScore.teams[0].score.displayValue).toBe('102')
    expect(body.boxScore.status).toMatchObject({ displayClock: '3:03', period: 2 })
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it('a final is kept; the poll that sees it is never answered with the live copy', async () => {
    await get('plays')
    final = true
    wait(15_000)
    expect((await get('plays')).body.status.completed).toBe(true)
    await get('box-score')
    wait(60_000)
    await get('box-score'); await get('plays')
    expect(upstream).toHaveBeenCalledTimes(2)
  })

  it('an unknown game is 404 and an outage is 502; neither is remembered', async () => {
    status = 404
    expect((await get('box-score')).status).toBe(404)
    expect((await get('live-stats')).status).toBe(404)
    status = 500
    wait(10_000)
    expect((await get('box-score')).status).toBe(502)
    status = 200
    expect((await get('box-score')).status).toBe(200)
  })
})
