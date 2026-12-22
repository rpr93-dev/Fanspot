import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Upstream stand-in: which seasons Jolpica has a calendar / standings for. */
let calendars: string[] = []
let championships: string[] = []
const jolpica: string[] = []

const race = (season: string, round: number, date: string) => ({
  season, round: String(round), raceName: `GP ${round}`, date, time: '14:00:00Z',
  Circuit: { circuitName: 'C', Location: { locality: 'Melbourne', country: 'Australia' } },
  Results: [{ position: '1', positionText: '1', points: '25', status: 'Finished', Driver: { code: 'VER' }, Constructor: { name: 'McLaren' } }],
})

function answer(url: string): unknown {
  if (url.includes('openf1')) return []
  const path = url.split('/ergast/f1/')[1]
  jolpica.push(path)
  const season = path.slice(0, 4)
  if (path.includes('Standings')) {
    const row = { position: '1', points: '400', wins: '9' }
    return { MRData: { StandingsTable: { StandingsLists: championships.includes(season) ? [{
      round: '23',
      DriverStandings: [{ ...row, Driver: { code: 'VER', driverId: 'max_verstappen', givenName: 'Max', familyName: 'V' }, Constructors: [{ name: 'McLaren' }] }],
      ConstructorStandings: [{ ...row, Constructor: { name: 'McLaren', constructorId: 'mclaren' } }],
    }] : [] } } }
  }
  return { MRData: { RaceTable: { Races: calendars.includes(season) ? [race(season, 1, `${season}-03-08`), race(season, 2, `${season}-12-06`)] : [] } } }
}

async function get(route: string, query = '') {
  const { GET } = await import(`../${route}/route.ts`)
  const res: Response = await GET(new Request(`http://x/api/f1/${route}?${query}`))
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers({ toFake: ['Date'] })
  jolpica.length = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    vi.setSystemTime(Date.now() + 1000) // each call takes a second, so the upstream token bucket refills
    return new Response(JSON.stringify(answer(String(url))))
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('F1 across the New Year', () => {
  it('January, next season not published: every page shows the finished season', async () => {
    vi.setSystemTime(new Date('2027-01-02T12:00:00Z'))
    calendars = ['2026']; championships = ['2026']
    const schedule = await get('schedule')
    expect(schedule.body).toMatchObject({ season: '2026', count: 2, next: null })
    const standings = await get('standings')
    expect(standings.body.season).toBe('2026')
    expect(standings.body.drivers).toHaveLength(1)
    expect(standings.body.constructors).toHaveLength(1)
    expect((await get('driver', 'code=VER')).body).toMatchObject({ season: '2026', driver: { points: 400 } })
    expect((await get('constructor', 'team=MCL')).body).toMatchObject({ season: '2026', constructor: { points: 400 } })
    expect((await get('weekend', 'round=1')).body).toMatchObject({ season: '2026', race: { date: '2026-03-08' } })
  })

  it('February, new calendar out but no race run: new calendar, last standings', async () => {
    vi.setSystemTime(new Date('2027-02-20T12:00:00Z'))
    calendars = ['2026', '2027']; championships = ['2026']
    expect((await get('schedule')).body).toMatchObject({ season: '2027', next: { round: 1, date: '2027-03-08' } })
    expect((await get('weekend', 'round=1')).body).toMatchObject({ season: '2027' })
    expect((await get('standings')).body.season).toBe('2026')
    expect((await get('driver', 'code=VER')).body.season).toBe('2026')
  })

  it('after the first race: everything is the new season, with no extra lookups', async () => {
    vi.setSystemTime(new Date('2027-03-10T12:00:00Z'))
    calendars = ['2026', '2027']; championships = ['2026', '2027']
    expect((await get('schedule')).body.season).toBe('2027')
    expect((await get('standings')).body.season).toBe('2027')
    expect(jolpica.every((p) => p.startsWith('2027'))).toBe(true)
  })

  it('an explicit season is answered as asked, and a bad one is refused', async () => {
    vi.setSystemTime(new Date('2027-01-05T12:00:00Z'))
    calendars = ['2026']; championships = ['2026']
    expect((await get('schedule', 'season=2027')).body).toMatchObject({ season: '2027', count: 0 })
    expect((await get('schedule', 'season=20x7')).status).toBe(400)
  })
})

it('constructor results ask for the whole season (two cars a race pass the 30-row default)', async () => {
  vi.setSystemTime(new Date('2026-12-21T12:00:00Z'))
  calendars = ['2026']; championships = ['2026']
  await get('constructor', 'team=MCL')
  expect(jolpica.find((p) => p.includes('/results.json'))).toContain('limit=100')
})
