import { describe, it, expect } from 'vitest'
import parity from './fixtures-v4-parity.json'
import { americanPayout, expectedValue, gammaCdf, lineProbabilities, noVig, selectPickV4, type V4Dist } from '@/lib/propDist'
import { filterPicks, latestWeek, pickProfit, summarize, winProfit, type TrackerPick } from '@/lib/propTracker'

describe('propDist (mirror of propmodel/v4)', () => {
  it('matches the Python implementation on shared fixtures', () => {
    for (const c of parity as any[]) {
      const p = lineProbabilities(c.dist as V4Dist, c.line)
      expect(p.over).toBeCloseTo(c.probs.over, 6)
      expect(p.under).toBeCloseTo(c.probs.under, 6)
      expect(p.push).toBeCloseTo(c.probs.push, 6)
      const pk = selectPickV4(c.dist as V4Dist, c.line, c.over, c.under)
      expect(pk.side).toBe(c.side)
      expect(pk.pWin).toBeCloseTo(c.pWin, 6)
      if (c.ev == null) expect(pk.ev).toBeNull()
      else expect(pk.ev!).toBeCloseTo(c.ev, 6)
      expect(pk.reasons).toEqual(c.reasons)
    }
  })

  it('gamma CDF closed form (exponential)', () => {
    expect(gammaCdf(10, 1, 5)).toBeCloseTo(1 - Math.exp(-2), 10)
  })

  it('American payouts and no-vig', () => {
    expect(americanPayout(-110)! * 100).toBeCloseTo(90.909, 3)
    expect(americanPayout(120)).toBeCloseTo(1.2)
    expect(americanPayout(-50)).toBeNull()
    const nv = noVig(-110, -110)!
    expect(nv[0]).toBeCloseTo(0.5)
    expect(expectedValue(0.4, 0.2, 100)).toBeCloseTo(0)
  })

  it('missing price is never playable', () => {
    const pk = selectPickV4({ kind: 'gamma', shape: 9, scale: 9 }, 60.5, null, null)
    expect(pk.playable).toBe(false)
    expect(pk.reasons).toContain('missing_odds')
  })
})

function pick(over: Partial<TrackerPick>): TrackerPick {
  return {
    id: Math.random().toString(36).slice(2), modelVersion: 'v4', season: 2026, week: 12, weekStart: '2026-11-24',
    gameKey: '20261129|DET|GB', kickoff: '2026-11-29T18:00:00+00:00', player: 'P', stat: 'passing_yards',
    projection: 250, side: 'over', line: 245.5, odds: -110, predictionAt: '2026-11-28T18:00:00+00:00',
    oddsAt: '2026-11-28T18:00:00+00:00', lockedAt: '2026-11-28T18:00:00+00:00', stake: 100, playable: true,
    invalidReasons: [], headline: false, origin: 'live', excluded: null, status: 'won', actual: 260, settledAt: 'x',
    integrity: 'verified',
    ...over,
  }
}

describe('propTracker aggregation', () => {
  it('profit by status at recorded American odds', () => {
    expect(pickProfit({ status: 'won', odds: -110 }, 100)).toBe(90.91)
    expect(pickProfit({ status: 'won', odds: -125 }, 100)).toBe(80)
    expect(pickProfit({ status: 'won', odds: 120 }, 100)).toBe(120)
    expect(pickProfit({ status: 'lost', odds: 120 }, 100)).toBe(-100)
    expect(pickProfit({ status: 'push', odds: -110 }, 100)).toBe(0)
    expect(pickProfit({ status: 'void', odds: -110 }, 100)).toBe(0)
    expect(pickProfit({ status: 'pending', odds: -110 }, 100)).toBeNull()
    expect(winProfit(null, 100)).toBeNull()
  })

  it('ROI includes pushes in the denominator; voids and pending excluded', () => {
    const s = summarize([
      pick({ status: 'won', odds: -110 }), pick({ status: 'lost' }), pick({ status: 'push' }),
      pick({ status: 'void' }), pick({ status: 'pending' }), pick({ status: 'awaiting_verification' }),
    ], 100)
    expect(s.net).toBeCloseTo(-9.09, 2)
    expect(s.staked).toBe(300)
    expect(s.roi!).toBeCloseTo(-9.09 / 300, 6)
    expect(s.winPct).toBeCloseTo(0.5)
    expect(s.pending).toBe(1)
    expect(s.awaiting).toBe(1)
    expect(s.pendingExposure).toBe(200)
    expect(s.voids).toBe(1)
  })

  it('stake changes rescale totals without touching records', () => {
    const picks = [pick({ status: 'won', odds: 150 }), pick({ status: 'lost' })]
    const frozen = JSON.stringify(picks)
    expect(summarize(picks, 100).net).toBe(50)
    expect(summarize(picks, 20).net).toBe(10)
    expect(JSON.stringify(picks)).toBe(frozen)
  })

  it('cumulative series is ordered by kickoff with a final value equal to net', () => {
    const s = summarize([
      pick({ kickoff: '2026-11-30T01:00:00Z', status: 'lost' }),
      pick({ kickoff: '2026-11-29T18:00:00Z', status: 'won', odds: 100 }),
    ], 100)
    expect(s.series.map((x) => x.cumulative)).toEqual([100, 0])
    expect(s.series[s.series.length - 1].cumulative).toBe(s.net)
  })

  it('filters: version separation, playable/headline pools, week/season, stat, side, excluded', () => {
    const all = [
      pick({ modelVersion: 'v3' }), pick({}), pick({ playable: false }), pick({ headline: true }),
      pick({ stat: 'receptions', side: 'under' }), pick({ weekStart: '2026-11-17', week: 11 }),
      pick({ season: 2025, weekStart: '2025-11-25' }), pick({ excluded: 'missing_recorded_odds', odds: null }),
    ]
    const base = { version: 'v4', scope: 'all' as const, pool: 'playable' as const }
    expect(filterPicks(all, base)).toHaveLength(5)
    expect(filterPicks(all, { ...base, version: 'v3' })).toHaveLength(1)
    expect(filterPicks(all, { ...base, pool: 'headline' })).toHaveLength(1)
    expect(filterPicks(all, { ...base, pool: 'all' })).toHaveLength(6)
    expect(filterPicks(all, { ...base, scope: 'week', weekStart: '2026-11-24' })).toHaveLength(3)
    expect(filterPicks(all, { ...base, scope: 'season', season: 2026 })).toHaveLength(4)
    expect(filterPicks(all, { ...base, stat: 'receptions' })).toHaveLength(1)
    expect(filterPicks(all, { ...base, side: 'under' })).toHaveLength(1)
    expect(latestWeek(all).weekStart).toBe('2026-11-24')
  })

  it('pre-fix (unverified) picks are excluded by default and countable on request', () => {
    const all = [pick({}), pick({ integrity: 'unverified_pre_cutoff_fix' }), pick({ integrity: undefined })]
    const base = { version: 'v4', scope: 'all' as const, pool: 'playable' as const }
    expect(filterPicks(all, base)).toHaveLength(1)
    expect(filterPicks(all, { ...base, verifiedOnly: false })).toHaveLength(3)
  })

  it('standardized -110 estimate is reported separately from recorded odds', () => {
    const s = summarize([pick({ status: 'won', odds: 150 }), pick({ status: 'lost' })], 100)
    expect(s.net).toBe(50)
    expect(s.netAtMinus110).toBeCloseTo(-9.09, 2)
  })
})
