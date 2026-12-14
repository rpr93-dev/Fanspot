import { normalizeEventDate, gameOutcome, relativeDateLabel, resultBadgeClasses, clampPercent } from '@/lib/schedule-helpers'
import { processScheduleForState } from '@/app/[sport]/[team]/page'

function espnEvent(overrides: any = {}) {
  return {
    id: 'e1',
    name: 'Test Game',
    shortName: 'Test',
    date: '2026-09-10T01:00:00Z',
    competitions: [
      {
        status: { type: { id: '5', name: 'STATUS_FINAL', state: 'post', completed: true, detail: 'Final', shortDetail: 'Final' } },
        competitors: [
          { id: '1', team: { abbreviation: 'HOU' }, score: { displayValue: '21' }, winner: true, homeAway: 'home' },
          { id: '2', team: { abbreviation: 'LV' }, score: { displayValue: '17' }, winner: false, homeAway: 'away' },
        ],
      },
    ],
    ...overrides,
  } as any
}

describe('normalizeEventDate', () => {
  it('converts ISO to compact YYYYMMDD', () => {
    expect(normalizeEventDate('2026-09-10T01:00:00Z')).toBe('20260910')
  })
  it('returns undefined for missing date instead of crashing', () => {
    expect(normalizeEventDate(undefined)).toBeUndefined()
    expect(normalizeEventDate(null)).toBeUndefined()
    expect(normalizeEventDate('')).toBeUndefined()
  })
})

describe('processScheduleForState', () => {
  it('survives an upcoming event with no date (no whole-page crash)', () => {
    const up = espnEvent()
    delete up.date
    const result = processScheduleForState({ upcoming: up, lastFive: [] }, 'HOU', 'nfl')
    expect(result.upcomingEventId).toBe('e1')
    expect(result.upcomingDate).toBeNull()
    expect(result.upcoming?.eventDate).toBeUndefined()
    expect(result.upcoming?.kickoff).toBeUndefined()
  })

  it('returns compact date when present', () => {
    const result = processScheduleForState({ upcoming: espnEvent(), lastFive: [] }, 'HOU', 'nfl')
    expect(result.upcomingDate).toBe('20260910')
    expect(result.upcoming?.eventDate).toBe('20260910')
  })

  it('maps lastFive winner flags to W/L/T', () => {
    const tie = espnEvent({
      id: 'tie1',
      competitions: [
        {
          status: { type: { id: '5', name: 'STATUS_FINAL', state: 'post', completed: true, detail: 'Final', shortDetail: 'Final' } },
          competitors: [
            { id: '1', team: { abbreviation: 'HOU' }, score: { displayValue: '24' }, homeAway: 'home' },
            { id: '2', team: { abbreviation: 'LV' }, score: { displayValue: '24' }, homeAway: 'away' },
          ],
        },
      ],
    })
    const scheduled = espnEvent({
      id: 'future1',
      competitions: [
        {
          status: { type: { id: '2', name: 'STATUS_SCHEDULED', state: 'pre', completed: false, detail: 'Sched', shortDetail: 'Sched' } },
          competitors: [
            { id: '1', team: { abbreviation: 'HOU' }, homeAway: 'home' },
            { id: '2', team: { abbreviation: 'LV' }, homeAway: 'away' },
          ],
        },
      ],
    })
    const result = processScheduleForState({ upcoming: null, lastFive: [espnEvent(), tie, scheduled] }, 'HOU', 'nfl')
    expect(result.lastFive[0].result).toBe('W')
    expect(result.lastFive[1].result).toBe('T')
    expect(result.lastFive[2].result).toBe('T')
  })
})

describe('gameOutcome', () => {
  it('never invents a loss for ties/unplayed', () => {
    expect(gameOutcome(true)).toBe('W')
    expect(gameOutcome(false)).toBe('L')
    expect(gameOutcome(undefined)).toBe('T')
    expect(gameOutcome(null)).toBe('T')
  })
})

describe('relativeDateLabel', () => {
  it('uses real date arithmetic across month boundaries', () => {
    const now = new Date(2026, 8, 1, 12) // Sep 1 2026 local noon
    expect(relativeDateLabel(now, 0)).toBe('Sep 1')
    expect(relativeDateLabel(now, -2)).toBe('Aug 30')
    expect(relativeDateLabel(now, -4)).toBe('Aug 28')
    expect(relativeDateLabel(now, -6)).toBe('Aug 26')
    expect(relativeDateLabel(now, 2)).toBe('Sep 3')
  })
})

describe('resultBadgeClasses', () => {
  it('gives ties a neutral badge, not the loss red', () => {
    expect(resultBadgeClasses('W').text).toBe('text-fs-turf')
    expect(resultBadgeClasses('L').text).toBe('text-fs-red')
    expect(resultBadgeClasses('T').text).toBe('text-fs-muted-2')
    expect(resultBadgeClasses('T').background).not.toBe('rgba(232,93,76,0.15)')
  })
})

describe('clampPercent', () => {
  it('clamps odds-bar widths and guards NaN', () => {
    expect(clampPercent(57.3)).toBe(57.3)
    expect(clampPercent(-12)).toBe(0)
    expect(clampPercent(140)).toBe(100)
    expect(clampPercent(NaN)).toBe(0)
    expect(clampPercent(undefined)).toBe(0)
    expect(clampPercent(null)).toBe(0)
  })
})
