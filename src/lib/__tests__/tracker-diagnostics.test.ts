import { describe, it, expect } from 'vitest'
import { clusteredRatio, computeDiagnostics, evalPeriod, MIN_CI_GAMES, PROSPECTIVE_START, unitProfit } from '../trackerDiagnostics'
import type { TrackerPick } from '../propTracker'

const W = 100 / 110 // profit per $1 on a -110 win

let seq = 0
function pick(over: Partial<TrackerPick> = {}): TrackerPick {
  return {
    id: `p${seq++}`, modelVersion: 'v7', season: 2026, week: null, weekStart: '2026-12-08', gameKey: 'g1', teams: ['A', 'B'],
    kickoff: '2026-12-13T18:00:00+00:00', player: 'P', stat: 'receiving_yards', projection: 40, side: 'under', line: 45.5,
    odds: -110, predictionAt: '2026-12-12T18:00:00+00:00', oddsAt: '2026-12-12T18:00:00+00:00', lockedAt: '2026-12-12T18:00:00+00:00',
    stake: 100, playable: true, invalidReasons: [], headline: false, origin: 'backfill', excluded: null, status: 'won',
    actual: 30, settledAt: null, integrity: 'verified', ...over,
  }
}

describe('unitProfit', () => {
  it('prices wins at the locked odds; pushes are 0', () => {
    expect(unitProfit({ status: 'won', odds: -110 })).toBeCloseTo(W, 10)
    expect(unitProfit({ status: 'won', odds: 150 })).toBe(1.5)
    expect(unitProfit({ status: 'lost', odds: 150 })).toBe(-1)
    expect(unitProfit({ status: 'push', odds: -110 })).toBe(0)
  })
})

describe('clusteredRatio (game-clustered CI)', () => {
  it('suppresses the interval below the game minimum', () => {
    const r = clusteredRatio(Array.from({ length: MIN_CI_GAMES - 1 }, (_, i) => ({ game: `g${i}`, y: 1 })))
    expect(r.value).toBe(1)
    expect(r.lo).toBeNull()
    expect(r.games).toBe(MIN_CI_GAMES - 1)
    expect(clusteredRatio([])).toEqual({ value: null, lo: null, hi: null, games: 0, n: 0 })
  })

  it('matches the CR1 formula by hand (one pick per game)', () => {
    const rows = [...Array(6)].map((_, i) => ({ game: `w${i}`, y: W })).concat([...Array(4)].map((_, i) => ({ game: `l${i}`, y: -1 })))
    const r = clusteredRatio(rows)
    const m = (6 * W - 4) / 10
    const ss = 6 * (W - m) ** 2 + 4 * (-1 - m) ** 2
    const se = Math.sqrt((10 / 9) * ss) / 10
    expect(r.value).toBeCloseTo(m, 12)
    expect(r.lo).toBeCloseTo(m - 1.959964 * se, 9)
    expect(r.hi).toBeCloseTo(m + 1.959964 * se, 9)
  })

  it('correlated picks in one game widen the interval vs independent games', () => {
    const indep = clusteredRatio([...Array(20)].map((_, i) => ({ game: `g${i}`, y: i % 2 ? 1 : -1 })))
    // same 20 outcomes, but each game holds a pair that won or lost together
    const paired = clusteredRatio([...Array(20)].map((_, i) => ({ game: `g${Math.floor(i / 2)}`, y: Math.floor(i / 2) % 2 ? 1 : -1 })))
    expect(paired.value).toBe(indep.value)
    expect(paired.hi! - paired.lo!).toBeGreaterThan(indep.hi! - indep.lo!)
  })
})

describe('evalPeriod', () => {
  const after = '2026-12-15T01:15:00+00:00'
  it('is prospective only for verified live picks locked before a kickoff after the boundary', () => {
    expect(evalPeriod({ kickoff: after, lockedAt: '2026-12-14T20:00:00+00:00', origin: 'live', integrity: 'verified' })).toBe('prospective')
    expect(evalPeriod({ kickoff: PROSPECTIVE_START, lockedAt: '2026-12-14T20:00:00+00:00', origin: 'live', integrity: 'verified' })).toBe('development')
    expect(evalPeriod({ kickoff: after, lockedAt: '2026-12-14T20:00:00+00:00', origin: 'backfill', integrity: 'verified' })).toBe('development')
    expect(evalPeriod({ kickoff: after, lockedAt: after, origin: 'live', integrity: 'verified' })).toBe('development')
    expect(evalPeriod({ kickoff: after, lockedAt: '2026-12-14T20:00:00+00:00', origin: 'live', integrity: 'in_sample_discovery' })).toBe('development')
  })
})

describe('computeDiagnostics', () => {
  const PROS = { kickoff: '2026-12-21T18:00:00+00:00', lockedAt: '2026-12-21T16:00:00+00:00', origin: 'live', weekStart: '2026-12-15', gameKey: 'g9' }
  const store = (): TrackerPick[] => [
    // development, verified: A under wins, B over loses at +120, C not playable (eligible only)
    pick({ player: 'A' }),
    pick({ player: 'B', stat: 'receptions', line: 4.5, side: 'over', odds: 120, status: 'lost' }),
    pick({ player: 'C', stat: 'receptions', line: 3.5, playable: false }),
    pick({ player: 'V', status: 'void' }), // void: neither bet nor eligible
    pick({ player: 'X', excluded: 'missing_odds', odds: null }), // unpriced
    // in-sample calibration window
    pick({ player: 'D', gameKey: 'g2', stat: 'rushing_yards', line: 60.5, status: 'lost', integrity: 'in_sample_calibration' }),
    // prospective, still pending
    pick({ player: 'E', ...PROS, status: 'pending' }),
    // unders baseline: A same side (win), B under wins at -140, D lost; F at a different line than V7's
    pick({ modelVersion: 'unders', player: 'A' }),
    pick({ modelVersion: 'unders', player: 'B', stat: 'receptions', line: 4.5, odds: -140 }),
    pick({ modelVersion: 'unders', player: 'D', gameKey: 'g2', stat: 'rushing_yards', line: 60.5, status: 'lost' }),
    pick({ modelVersion: 'v7', player: 'F', line: 30.5 }),
    pick({ modelVersion: 'unders', player: 'F', line: 31.5 }),
  ]
  const run = (version = 'v7', extra: Partial<Parameters<typeof computeDiagnostics>[1]> = {}) =>
    computeDiagnostics(store(), { sport: 'nfl', version, stats: ['passing_yards', 'rushing_yards', 'receiving_yards', 'receptions'], scope: 'all', ...extra })

  it('splits prospective / development / excluded and never merges them', () => {
    const d = run()
    expect(d.groups.map((g) => g.key)).toEqual(['prospective', 'development', 'excluded:in_sample_calibration'])
    const [pros, dev, ins] = d.groups
    expect(pros.inVerifiedTotals && dev.inVerifiedTotals).toBe(true)
    expect(ins.inVerifiedTotals).toBe(false)
    expect(ins.label).toBe('In-sample (calibration window)')
    expect(dev.label).toMatch(/development-informed/)
    expect(pros.open).toBe(1)
    expect(pros.rows).toEqual([expect.objectContaining({ stat: 'all', bets: 0, eligible: 0 })])
    expect(d.prospectiveStart).toBe(PROSPECTIVE_START)
  })

  it('counts bets vs eligible, win % and ROI per stat', () => {
    const dev = run().groups[1]
    const by = Object.fromEntries(dev.rows.map((r) => [r.stat, r]))
    expect(Object.keys(by)).toEqual(['receiving_yards', 'receptions', 'all'])
    expect(by.receptions).toMatchObject({ bets: 1, eligible: 2, wins: 0, losses: 1, roi: -1 })
    expect(by.all).toMatchObject({ bets: 3, eligible: 4, wins: 2, losses: 1, pushes: 0, games: 1 })
    expect(by.all.winPct).toBeCloseTo(2 / 3, 12)
    expect(by.all.roi).toBeCloseTo((2 * W - 1) / 3, 12)
    expect(by.all.roiLo).toBeNull() // one game: no interval
  })

  it('compares with the unders baseline only on identical props (same line)', () => {
    const b = run().groups[1].rows.find((r) => r.stat === 'all')!.baseline!
    expect(b).toMatchObject({ n: 2, unmatched: 1, games: 1, sameSide: 1 })
    expect(b.modelRoi).toBeCloseTo((W - 1) / 2, 12)
    expect(b.baselineRoi).toBeCloseTo((W + 100 / 140) / 2, 12)
    expect(b.diff).toBeCloseTo((W - 1 - W - 100 / 140) / 2, 12)
    expect(run().baselineVersion).toBe('unders')
  })

  it('the baseline itself carries no comparison, with a reason', () => {
    const u = run('unders')
    expect(u.baselineVersion).toBeNull()
    expect(u.baselineNote).toMatch(/baseline itself/)
    expect(u.groups[1].rows[0].baseline).toBeNull()
    const nu = computeDiagnostics([pick({ modelVersion: 'nba-unders' })], { sport: 'nba', version: 'nba-unders', stats: ['points'], scope: 'all' })
    expect(nu.baselineVersion).toBeNull()
    expect(nu.baselineNote).toMatch(/baseline itself/)
  })

  it('NBA compares with nba-unders on identical props; historical replays never enter the prospective comparison', () => {
    const P = { kickoff: '2027-01-15T00:30:00+00:00', lockedAt: '2027-01-14T23:30:00+00:00', origin: 'live', stat: 'points', line: 20.5 }
    const nba: TrackerPick[] = [
      // development (backfill v2) vs a historical-simulation baseline: compared
      pick({ modelVersion: 'nba-v2', player: 'A', stat: 'points', line: 20.5, side: 'over', status: 'lost', gameKey: 'n1' }),
      pick({ modelVersion: 'nba-unders', player: 'A', stat: 'points', line: 20.5, gameKey: 'n1', integrity: 'historical_simulation' }),
      // prospective v2 vs a live verified baseline: compared
      pick({ modelVersion: 'nba-v2', player: 'B', gameKey: 'n2', ...P, side: 'over', status: 'won' }),
      pick({ modelVersion: 'nba-unders', player: 'B', gameKey: 'n2', ...P, status: 'lost' }),
      // prospective v2 whose only baseline record is a replay: NOT compared
      pick({ modelVersion: 'nba-v2', player: 'C', gameKey: 'n3', ...P, status: 'won' }),
      pick({ modelVersion: 'nba-unders', player: 'C', gameKey: 'n3', ...P, origin: 'backfill', integrity: 'historical_simulation', lockedAt: '2027-01-20T00:00:00+00:00' }),
    ]
    const d = computeDiagnostics(nba, { sport: 'nba', version: 'nba-v2', stats: ['points'], scope: 'all' })
    expect(d.baselineVersion).toBe('nba-unders')
    expect(d.baselineNote).toBeNull()
    const [pros, dev] = d.groups
    expect(pros.key).toBe('prospective')
    expect(pros.rows.find((r) => r.stat === 'all')!.baseline).toMatchObject({ n: 1, unmatched: 1, sameSide: 0 })
    expect(dev.rows.find((r) => r.stat === 'all')!.baseline).toMatchObject({ n: 1, unmatched: 0 })
    // the baseline's own view: replays are their own excluded group, never verified totals
    const u = computeDiagnostics(nba, { sport: 'nba', version: 'nba-unders', stats: ['points'], scope: 'all' })
    const hist = u.groups.find((g) => g.key === 'excluded:historical_simulation')!
    expect(hist.inVerifiedTotals).toBe(false)
    expect(hist.label).toMatch(/Historical simulation/)
    expect(hist.rows.find((r) => r.stat === 'all')!.bets).toBe(2)
    expect(u.groups.find((g) => g.key === 'prospective')!.rows.find((r) => r.stat === 'all')!.bets).toBe(1)
  })

  it('follows the panel time range', () => {
    const wk = run('v7', { scope: 'week', weekStart: '2026-12-15' })
    expect(wk.weekStart).toBe('2026-12-15')
    expect(wk.groups.map((g) => g.key)).toEqual(['prospective', 'development'])
    expect(wk.groups[1].rows).toEqual([expect.objectContaining({ stat: 'all', eligible: 0 })])
    expect(run('v7', { scope: 'season', season: 2025 }).groups.every((g) => g.rows.every((r) => r.eligible === 0))).toBe(true)
  })
})
