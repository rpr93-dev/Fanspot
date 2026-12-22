import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  dispScore,
  isPrimetime,
  isLiveGame,
  isFinalGame,
  liveSideStats,
  nflSeasonYear,
  LIVE_STAT_ROWS,
} from '../scheduleWeek'
import { nflWeekLabel } from '../season-types'
import { normalizeEvent } from '../models'

const ev = (state: string, completed = false) => ({
  competitions: [{ status: { type: { state, completed } } }],
})

describe('dispScore', () => {
  it('reads plain-string and object score shapes', () => {
    expect(dispScore('27')).toBe('27')
    expect(dispScore({ displayValue: '27' })).toBe('27')
    expect(dispScore(null)).toBe('')
    expect(dispScore(undefined)).toBe('')
  })
})

describe('game state helpers', () => {
  it('classifies live / final / pre', () => {
    expect(isLiveGame(ev('in'))).toBe(true)
    expect(isLiveGame(ev('pre'))).toBe(false)
    expect(isFinalGame(ev('post', true))).toBe(true)
    expect(isFinalGame(ev('pre'))).toBe(false)
    expect(isFinalGame(ev('in'))).toBe(false)
    expect(isLiveGame({})).toBe(false)
    expect(isFinalGame(undefined)).toBe(false)
  })
})

describe('nflSeasonYear', () => {
  it('attributes Jan/Feb to the prior season', () => {
    expect(nflSeasonYear(new Date(2026, 0, 15))).toBe(2025)
    expect(nflSeasonYear(new Date(2026, 1, 1))).toBe(2025)
    expect(nflSeasonYear(new Date(2026, 8, 10))).toBe(2026)
    expect(nflSeasonYear(new Date(2026, 11, 31))).toBe(2026)
  })
})

describe('isPrimetime', () => {
  it('flags Sunday night (8:20 PM ET kickoff)', () => {
    const game = new Date(Date.UTC(2026, 8, 14, 0, 20)) // Mon 00:20 UTC = Sun 20:20 ET
    expect(isPrimetime(game.toISOString())).toBe(true)
  })
  it('flags Monday night and Thursday night', () => {
    expect(isPrimetime('2026-09-15T00:15:00Z')).toBe(true) // Mon 8:15 PM ET
    expect(isPrimetime('2026-09-11T00:35:00Z')).toBe(true) // Fri 00:35 UTC -> Thu 8:35 PM ET
  })
  it('rejects Sunday afternoon slots', () => {
    expect(isPrimetime('2026-09-13T17:00:00Z')).toBe(false) // Sun 1 PM ET
  })
  it('survives garbage input', () => {
    expect(isPrimetime('not-a-date')).toBe(false)
  })
})

describe('liveSideStats', () => {
  const boxscore = {
    teams: [
      {
        homeAway: 'away',
        statistics: [
          { name: 'totalYards', displayValue: '257' },
          { name: 'possessionTime', displayValue: '18:19' },
        ],
      },
      {
        homeAway: 'home',
        statistics: [{ name: 'totalYards', displayValue: '180' }],
      },
    ],
  }

  it('maps away/home stat maps by name', () => {
    const sides = liveSideStats(boxscore)
    expect(sides?.away.totalYards).toBe('257')
    expect(sides?.home.totalYards).toBe('180')
    expect(sides?.home.possessionTime ?? '').toBe('')
  })

  it('returns null without two-sided data', () => {
    expect(liveSideStats(null)).toBeNull()
    expect(liveSideStats({ teams: [{ homeAway: 'away' }] })).toBeNull()
  })

  it('has a fixed live row set with keys matching ESPN stat names', () => {
    const keys = LIVE_STAT_ROWS.map((r) => r.key)
    expect(keys).toContain('totalYards')
    expect(keys).toContain('thirdDownEff')
  })
})

/**
 * ESPN's scoreboard, reduced to what the schedule reads. Week numbers and dates are its
 * 2025 and 2026 calendars, read on 2026-12-21. The date-dependent answer (which week the
 * default feed is on) is replayed from those calendars.
 */
const POSTSEASON: Record<number, { week: number; start: string; games: string[] }[]> = {
  2025: [
    { week: 1, start: '2026-01-07', games: ['LAR @ CAR', 'GB @ CHI'] },
    { week: 2, start: '2026-01-14', games: ['BUF @ DEN'] },
    { week: 3, start: '2026-01-21', games: ['NE @ DEN', 'LAR @ SEA'] },
    { week: 4, start: '2026-01-28', games: ['NFC VS AFC'] },
    { week: 5, start: '2026-02-04', games: ['SEA VS NE'] },
  ],
  2026: [
    { week: 1, start: '2027-01-13', games: ['TBD @ TBD'] },
    { week: 2, start: '2027-01-20', games: ['TBD @ TBD'] },
    { week: 3, start: '2027-01-27', games: ['TBD @ TBD'] },
    { week: 4, start: '2027-02-03', games: ['TBD VS TBD'] },
  ],
}
const END: Record<number, string> = { 2025: '2026-02-12T07:59Z', 2026: '2027-02-16T07:59Z' }

const game = (shortName: string, year: number, type: number, week: number) => ({
  id: `${year}-${type}-${week}-${shortName}`,
  shortName,
  season: { year, type },
  week: { number: week },
  competitions: [{ type: { abbreviation: shortName === 'NFC VS AFC' ? 'ALLSTAR' : 'STD' }, status: { type: { state: 'pre' } } }],
})

function espn(url: string): unknown {
  const q = new URL(url).searchParams
  const now = new Date()
  const year = now < new Date('2026-08-01') ? 2025 : 2026
  const league = { season: { year, endDate: END[year] } }
  if (!q.has('week')) {
    const round = POSTSEASON[year].filter((r) => now >= new Date(`${r.start}T08:00Z`)).pop()
    if (now > new Date(END[year])) return { leagues: [league], season: { year, type: 4 }, week: { number: 1 }, events: [] }
    if (now < new Date('2026-09-06') && year === 2026) return { leagues: [league], season: { year, type: 1 }, week: { number: 3 }, events: [] }
    if (!round) return { leagues: [league], season: { year, type: 2 }, week: { number: 18 }, events: [] }
    return { leagues: [league], season: { year, type: 3 }, week: { number: round.week }, events: [] }
  }
  const season = Number(q.get('dates')), type = Number(q.get('seasontype')), week = Number(q.get('week'))
  if (type === 2) return { events: [game(`W${week}`, season, 2, week)] }
  return { events: (POSTSEASON[season].find((r) => r.week === week)?.games ?? []).map((g) => game(g, season, 3, week)) }
}

describe('NFL schedule through the playoffs', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => new Response(JSON.stringify(espn(String(url))))))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function open(date: string, week?: number) {
    vi.setSystemTime(new Date(date))
    const { GET } = await import('../../app/api/schedule-week/route')
    const res = await GET(new Request(`http://x/api/schedule-week?sport=NFL${week ? `&week=${week}` : ''}`))
    const json = await res.json()
    return { status: res.status, season: json.season, label: json.label, games: json.events?.map((e: any) => e.shortName) }
  }

  it.each([
    ['last days of the regular season', '2027-01-11T20:00Z', 2026, 'Week 18', ['W18']],
    ['Wild Card weekend', '2027-01-16T20:00Z', 2026, 'Wild Card', ['TBD @ TBD']],
    ['Divisional weekend', '2027-01-23T20:00Z', 2026, 'Divisional Round', ['TBD @ TBD']],
    ['Conference Championships', '2027-01-31T20:00Z', 2026, 'Conference Championships', ['TBD @ TBD']],
    ['the week before the Super Bowl, no Pro Bowl week', '2027-02-06T20:00Z', 2026, 'Super Bowl', ['TBD VS TBD']],
    ['the Pro Bowl week', '2026-02-01T20:00Z', 2025, 'Super Bowl', ['SEA VS NE']],
    ['Super Bowl Sunday', '2026-02-08T20:00Z', 2025, 'Super Bowl', ['SEA VS NE']],
    ['March, after the season', '2026-03-15T20:00Z', 2025, 'Super Bowl', ['SEA VS NE']],
    ['August preseason', '2026-08-25T20:00Z', 2026, 'Week 1', ['W1']],
  ])('opens on the right round: %s', async (_, date, season, label, games) => {
    expect(await open(date)).toEqual({ status: 200, season, label, games })
  })

  it('still reaches Week 1 during the playoffs, and rejects weeks past the Super Bowl', async () => {
    expect(await open('2027-01-16T20:00Z', 1)).toMatchObject({ season: 2026, label: 'Week 1', games: ['W1'] })
    expect((await open('2027-01-16T20:00Z', 23)).status).toBe(400)
  })

  it('only calls a week current during the season', async () => {
    const { currentNflWeek } = await import('../scheduleWeek')
    expect(currentNflWeek(espnAt('2027-01-16T20:00Z')).active).toBe(true)
    expect(currentNflWeek(espnAt('2026-03-15T20:00Z')).active).toBe(false)
  })
})

function espnAt(date: string) {
  vi.setSystemTime(new Date(date))
  return espn('https://x/scoreboard')
}

describe('NFL week labels', () => {
  it('names the rounds', () => {
    expect([18, 19, 20, 21, 22].map(nflWeekLabel)).toEqual(['Week 18', 'Wild Card', 'Divisional Round', 'Conference Championships', 'Super Bowl'])
  })

  it('does not call a playoff game or the Pro Bowl "Week n" on its card', () => {
    const label = (e: any) => normalizeEvent('NFL', { ...e, competitions: [{ ...e.competitions[0], competitors: [
      { homeAway: 'home', team: { abbreviation: 'NE' } }, { homeAway: 'away', team: { abbreviation: 'SEA' } },
    ] }] })?.weekText
    expect(label(game('GB @ CHI', 2025, 3, 1))).toBe('Wild Card')
    expect(label(game('SEA VS NE', 2025, 3, 5))).toBe('Super Bowl')
    expect(label(game('NFC VS AFC', 2025, 3, 4))).toBe('Pro Bowl')
    expect(label(game('SEA @ NE', 2025, 2, 5))).toBe('Week 5')
  })
})
