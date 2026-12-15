import { describe, it, expect, vi, beforeEach } from 'vitest'

const cliCalls: string[][] = []
let trackerJson = ''
let nbaGz: Buffer = Buffer.alloc(0)

vi.mock('@/lib/propModel', () => ({
  MODEL_DIR: '/fake/prop-model',
  PYTHON: '/fake/venv/python',
  runModelCli: async (args: string[]) => {
    cliCalls.push(args)
    return { stdout: JSON.stringify({ ok: true, results: [{ created: 2 }] }) }
  },
}))
vi.mock('fs/promises', () => {
  const api = {
    stat: async () => ({ mtimeMs: trackerJson.length }),
    readFile: async (p: string) => (String(p).endsWith('.gz') ? nbaGz : trackerJson),
    access: async () => undefined,
  }
  return { default: api, ...api }
})

const base = {
  season: 2026, week: 12, weekStart: '2026-11-24', gameKey: '20261129|DET|GB', teams: ['DET', 'GB'],
  kickoff: '2026-11-29T18:00:00+00:00', stat: 'passing_yards', projection: 250, side: 'over', line: 245.5,
  predictionAt: '2026-11-28T18:00:00+00:00', oddsAt: '2026-11-28T18:00:00+00:00', lockedAt: 'x', stake: 100,
  invalidReasons: [], headline: false, origin: 'live', excluded: null, actual: 260, settledAt: 'x',
  integrity: 'verified',
}

function setPicks(picks: any[]) {
  trackerJson = JSON.stringify({ version: 1, picks: Object.fromEntries(picks.map((p) => [p.id, p])), byGame: {}, log: [] })
}

describe('/api/prop-tracker', () => {
  beforeEach(async () => {
    cliCalls.length = 0
    const mod = await import('../route')
    mod.__clearTrackerMemo()
    setPicks([
      { ...base, id: 'a', modelVersion: 'v3', player: 'A', status: 'won', odds: -110, playable: true },
      { ...base, id: 'b', modelVersion: 'v3', player: 'B', status: 'lost', odds: -110, playable: true },
      { ...base, id: 'c', modelVersion: 'unders', player: 'A', status: 'won', odds: 120, playable: true },
      { ...base, id: 'd', modelVersion: 'unders', player: 'B', status: 'lost', odds: -110, playable: false, invalidReasons: ['below_ev_threshold'] },
    ])
  })

  it('validates query params', async () => {
    const { GET } = await import('../route')
    for (const q of ['version=v9', 'version=v6', 'version=v4', 'sport=nba&version=nba-v1', 'scope=year', 'pool=x', 'stat=tds', 'side=both', 'stake=-5']) {
      const res = await GET(new Request(`http://x/api/prop-tracker?${q}`))
      expect(res.status).toBe(400)
    }
  })

  it('keeps versions separate and excludes invalidated picks by default', async () => {
    const { GET } = await import('../route')
    const v3 = await (await GET(new Request('http://x/api/prop-tracker?version=v3&scope=all'))).json()
    expect(v3.simulation).toBe(true)
    expect(v3.summary.wins).toBe(1)
    expect(v3.summary.losses).toBe(1)
    expect(v3.summary.net).toBeCloseTo(-9.09, 2)
    const un = await (await GET(new Request('http://x/api/prop-tracker?version=unders&scope=all'))).json()
    expect(un.summary.settled).toBe(1)
    expect(un.summary.net).toBe(120)
    const unAll = await (await GET(new Request('http://x/api/prop-tracker?version=unders&scope=all&pool=all'))).json()
    expect(unAll.summary.settled).toBe(2)
  })

  it('unverified pre-fix picks are excluded unless verified=0', async () => {
    const { GET, __clearTrackerMemo } = await import('../route')
    setPicks([
      { ...base, id: 'x', modelVersion: 'v3', player: 'A', status: 'won', odds: -110, playable: true },
      { ...base, id: 'y', modelVersion: 'v3', player: 'B', status: 'won', odds: -110, playable: true, integrity: 'unverified_pre_cutoff_fix' },
    ])
    __clearTrackerMemo()
    const a = await (await GET(new Request('http://x/api/prop-tracker?version=v3&scope=all'))).json()
    expect(a.summary.wins).toBe(1)
    expect(a.meta.totals.unverified).toBe(1)
    const b = await (await GET(new Request('http://x/api/prop-tracker?version=v3&scope=all&verified=0'))).json()
    expect(b.summary.wins).toBe(2)
  })

  it('stored V6 picks are not displayed and never mix into V7', async () => {
    const { GET, __clearTrackerMemo } = await import('../route')
    setPicks([
      { ...base, id: 'v6a', modelVersion: 'v6', player: 'A', status: 'lost', odds: -110, playable: true },
      { ...base, id: 'v7a', modelVersion: 'v7', player: 'A', status: 'won', odds: -110, playable: true },
    ])
    __clearTrackerMemo()
    const j = await (await GET(new Request('http://x/api/prop-tracker?scope=all'))).json()
    expect(j.filter.version).toBe('v7')
    expect(j.summary.wins).toBe(1)
    expect(j.summary.losses).toBe(0)
    expect(j.meta.versions).toEqual(['v7'])
    expect((await GET(new Request('http://x/api/prop-tracker?version=v6&scope=all'))).status).toBe(400)
  })

  it('labels the evaluation period and integrity kinds; diagnostics only on request', async () => {
    const { GET, __clearTrackerMemo } = await import('../route')
    const later = { kickoff: '2026-12-21T18:00:00+00:00', lockedAt: '2026-12-21T16:00:00+00:00', weekStart: '2026-12-15', gameKey: '20261221|DET|GB' }
    setPicks([
      { ...base, id: 'a', modelVersion: 'v7', player: 'A', status: 'won', odds: -110, playable: true },
      { ...base, ...later, id: 'b', modelVersion: 'v7', player: 'B', status: 'lost', odds: -110, playable: true },
      { ...base, id: 'c', modelVersion: 'v7', player: 'C', status: 'won', odds: -110, playable: true, integrity: 'in_sample_calibration' },
      { ...base, id: 'u', modelVersion: 'unders', player: 'A', side: 'under', status: 'lost', odds: -110, playable: true },
    ])
    __clearTrackerMemo()
    const plain = await (await GET(new Request('http://x/api/prop-tracker?version=v7&scope=all'))).json()
    expect(plain.diagnostics).toBeUndefined()
    expect(plain.meta.periods).toEqual({ prospective: 1, development: 1 })
    setPicks([...Object.values(JSON.parse(trackerJson).picks), { ...base, ...later, id: 'e', modelVersion: 'v7', player: 'E', status: 'pending', odds: -110, playable: true }])
    __clearTrackerMemo()
    const pend = await (await GET(new Request('http://x/api/prop-tracker?version=v7&scope=all'))).json()
    expect(pend.meta.periods).toEqual({ prospective: 1, development: 1 }) // pending picks do not count
    expect(plain.meta.totals.unverifiedKinds).toEqual(['in_sample_calibration'])
    const d = (await (await GET(new Request('http://x/api/prop-tracker?version=v7&scope=all&diagnostics=1&stat=receptions&verified=0'))).json()).diagnostics
    expect(d.baselineVersion).toBe('unders')
    expect(d.groups.map((g: any) => g.key)).toEqual(['prospective', 'development', 'excluded:in_sample_calibration'])
    const all = (g: any) => g.rows.find((r: any) => r.stat === 'all')
    expect(all(d.groups[0])).toMatchObject({ bets: 1, losses: 1 }) // live, locked before a kickoff after the boundary
    expect(all(d.groups[1])).toMatchObject({ bets: 1, wins: 1 })
    expect(all(d.groups[1]).baseline).toMatchObject({ n: 1, diff: expect.closeTo(100 / 110 + 1, 9) })
    expect(all(d.groups[2])).toMatchObject({ bets: 1 }) // stat/verified chips do not apply
  })

  it('stake rescales the response only', async () => {
    const { GET } = await import('../route')
    const j = await (await GET(new Request('http://x/api/prop-tracker?version=unders&scope=all&stake=10'))).json()
    expect(j.summary.net).toBe(12)
    expect(JSON.parse(trackerJson).picks.c.stake).toBe(100)
  })

  it('POST lock forwards only the game key (never client pick data)', async () => {
    const { POST } = await import('../route')
    const res = await POST(new Request('http://x/api/prop-tracker', {
      method: 'POST',
      body: JSON.stringify({ action: 'lock', team: 'GB', opponent: 'DET', eventDate: '20261129', week: 12, picks: [{ side: 'over' }] }),
    }))
    expect(res.status).toBe(200)
    expect(cliCalls[0]).toEqual(['prop-model-tracker.py', 'lock', '--game', '20261129|DET|GB', '--sport', 'nfl', '--week', '12'])
  })

  it('NBA: reads the compact gzip store and expands it to the shared pick shape', async () => {
    const { gzipSync } = await import('zlib')
    nbaGz = gzipSync(JSON.stringify({
      version: 2, sport: 'NBA',
      games: { '20270114|BOS|NYK': { kickoff: '2027-01-15T00:30:00+00:00', teams: ['BOS', 'NYK'], origin: 'backfill',
        predictionAt: '2027-01-14T23:30:00+00:00', oddsAt: '2027-01-14T23:30:00+00:00', lockedAt: 'x' } },
      picks: {
        p1: { v: 'nba-v2', g: '20270114|BOS|NYK', player: 'A', pid: '1', team: 'BOS', stat: 'points', proj: 21.2,
          side: 'under', line: 22.5, odds: -110, ev: 0.03, pw: 0.54, status: 'won', actual: 18 },
        p2: { v: 'nba-v2', g: '20270114|BOS|NYK', player: 'B', pid: '2', team: 'NYK', stat: 'threes', proj: 2.1,
          side: 'over', line: 1.5, odds: 120, ev: 0.0, pw: 0.45, status: 'lost', actual: 1, bad: ['below_ev_threshold'] },
        p3: { v: 'nba-v1', g: '20270114|BOS|NYK', player: 'B', pid: '2', team: 'NYK', stat: 'threes', proj: 2.3,
          side: 'over', line: 1.5, odds: 120, ev: 0.1, pw: 0.5, status: 'won', actual: 2 },
        p4: { v: 'nba-v3', g: '20270114|BOS|NYK', player: 'B', pid: '2', team: 'NYK', stat: 'threes', proj: 2.4,
          side: 'over', line: 1.5, odds: 120, ev: 0.04, pw: 0.48, status: 'won', actual: 2 },
      },
      byGame: {}, log: [],
    }))
    const { GET, __clearTrackerMemo } = await import('../route')
    __clearTrackerMemo()
    const j = await (await GET(new Request('http://x/api/prop-tracker?sport=nba&scope=all'))).json()
    expect(j.sport).toBe('nba')
    expect(j.filter.version).toBe('nba-v2')
    expect(j.summary.wins).toBe(1) // p2 is not playable
    expect(j.history.rows[0]).toMatchObject({ player: 'A', stat: 'points', season: 2027, weekStart: '2027-01-11', origin: 'backfill' })
    // nba-v1 stays in the store but is no longer displayed or served
    expect((await GET(new Request('http://x/api/prop-tracker?sport=nba&version=nba-v1&scope=all'))).status).toBe(400)
    expect(j.meta.versions).not.toContain('nba-v1')
    // nba-v3 is a shadow version: served on request, never the default
    const v3 = await (await GET(new Request('http://x/api/prop-tracker?sport=nba&version=nba-v3&scope=all'))).json()
    expect(v3.summary.net).toBe(120)
    expect(v3.history.rows[0]).toMatchObject({ modelVersion: 'nba-v3', integrity: 'verified' })
    expect(j.meta.versions).toContain('nba-v3')
    const bad = await GET(new Request('http://x/api/prop-tracker?sport=nba&version=v6'))
    expect(bad.status).toBe(400)
  })

  it('NBA: nba-unders is served with both prices; replayed picks keep their own origin/lock time and stay out of verified totals', async () => {
    const { gzipSync } = await import('zlib')
    const G = '20270114|BOS|NYK'
    nbaGz = gzipSync(JSON.stringify({
      version: 2, sport: 'NBA',
      games: { [G]: { kickoff: '2027-01-15T00:30:00+00:00', teams: ['BOS', 'NYK'], origin: 'live',
        predictionAt: '2027-01-14T23:30:00+00:00', oddsAt: '2027-01-14T23:30:00+00:00', lockedAt: '2027-01-14T23:30:00+00:00' } },
      picks: {
        u1: { v: 'nba-unders', g: G, player: 'A', pid: '1', team: 'BOS', stat: 'points', proj: 21.2, side: 'under',
          line: 22.5, odds: -110, ov: -110, un: -110, status: 'won', actual: 18 },
        u2: { v: 'nba-unders', g: G, player: 'B', pid: '2', team: 'NYK', stat: 'threes', proj: 2.3, side: 'under',
          line: 1.5, odds: -150, ov: 120, un: -150, status: 'lost', actual: 2,
          o: 'backfill', ig: 'historical_simulation', la: '2027-01-20T10:00:00+00:00' },
      },
      byGame: {}, log: [],
    }))
    const { GET, __clearTrackerMemo } = await import('../route')
    __clearTrackerMemo()
    const j = await (await GET(new Request('http://x/api/prop-tracker?sport=nba&version=nba-unders&scope=all&verified=0'))).json()
    expect(j.filter.version).toBe('nba-unders')
    const byPlayer = Object.fromEntries(j.history.rows.map((r: any) => [r.player, r]))
    expect(byPlayer.A).toMatchObject({ side: 'under', odds: -110, overOdds: -110, underOdds: -110, origin: 'live', integrity: 'verified', lockedAt: '2027-01-14T23:30:00+00:00' })
    expect(byPlayer.B).toMatchObject({ overOdds: 120, underOdds: -150, origin: 'backfill', integrity: 'historical_simulation', lockedAt: '2027-01-20T10:00:00+00:00' })
    const verified = await (await GET(new Request('http://x/api/prop-tracker?sport=nba&version=nba-unders&scope=all'))).json()
    expect(verified.history.total).toBe(1)
    expect(verified.summary.wins).toBe(1)
    expect(verified.meta.totals.unverifiedKinds).toEqual(['historical_simulation'])
  })

  it('POST rejects bad actions and keys', async () => {
    const { POST } = await import('../route')
    expect((await POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ action: 'bet', team: 'A', opponent: 'B', eventDate: '20261129' }) }))).status).toBe(400)
    expect((await POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ action: 'lock', team: 'A1', opponent: 'B', eventDate: '2026' }) }))).status).toBe(400)
  })
})
