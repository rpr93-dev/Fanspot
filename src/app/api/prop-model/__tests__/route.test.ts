import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Regression: the server must never pass a client-supplied path to the CLI's
 * --weights-json flag (arbitrary file read). It must always use the server's
 * tuned weights path and ignore body.weightsJson.
 */

const cliArgs: string[][] = []
/** Per-test CLI output files, keyed by the route's out-file suffix. */
let cliOutputs = { v6: '[]', v3: '[]' }
const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

vi.mock('@/lib/propModel', () => ({
  CACHE_DIR: '/fake/cache',
  PYTHON: '/fake/venv/python',
  eventDateToAsOf: (d?: string | null) =>
    d && /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null,
  isColdStartFailure: async () => false,
  preferredDataSource: async () => 'nflverse',
  propModelSport: (raw: unknown) => (raw === 'nba' ? 'nba' : 'nfl'),
  runModelCli: async (args: string[]) => {
    cliArgs.push(args)
    return { stdout: '[]' }
  },
  tunedWeightsPath: async () => '/fake/cache/tuned_weights_avg.json',
  warmPropModel: () => {},
}))

vi.mock('fs/promises', () => ({
  default: {
    access: async () => {},
    mkdtemp: async () => '/tmp/propmodel-test',
    writeFile: async () => {},
    readFile: async (p: string) => {
      if (String(p).endsWith('v6-out.json')) return cliOutputs.v6
      if (String(p).endsWith('v3-out.json')) return cliOutputs.v3
      return '[]'
    },
    rm: async () => {},
  },
}))

import { POST, __clearPropModelCacheForTests } from '@/app/api/prop-model/route'

const post = (body: unknown) =>
  new Request('http://localhost/api/prop-model', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const targets = [{ player: 'Drake Maye', stat: 'passing_yards', team: 'NE', opponent: 'NYJ' }]

describe('POST /api/prop-model ignores client-supplied weightsJson', () => {
  beforeEach(() => {
    cliArgs.length = 0
    warnSpy.mockClear()
    __clearPropModelCacheForTests()
  })

  it.each(['/etc/passwd', '../../x'])('never passes %s to the CLI', async (evil) => {
    const res = await POST(post({ targets, weightsJson: evil }))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.source).toBe('prop-model')

    expect(cliArgs).toHaveLength(1)
    const args = cliArgs[0]
    expect(args).not.toContain(evil)

    const idx = args.indexOf('--weights-json')
    expect(idx).toBeGreaterThanOrEqual(0)
    expect(args[idx + 1]).toBe('/fake/cache/tuned_weights_avg.json')
  })

  it('logs a server-side warning when weightsJson is present', async () => {
    await POST(post({ targets, weightsJson: '/etc/passwd' }))
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('weightsJson'),
    )
  })

  it('does not warn when weightsJson is absent', async () => {
    await POST(post({ targets }))
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

describe('POST /api/prop-model sport routing', () => {
  beforeEach(() => {
    cliArgs.length = 0
    warnSpy.mockClear()
    __clearPropModelCacheForTests()
  })

  const nbaTargets = [{ player: 'Shai Gilgeous-Alexander', stat: 'points', team: 'OKC', opponent: 'DEN' }]

  it('passes --sport nba and skips NFL flags for sport=nba', async () => {
    const res = await POST(post({ targets: nbaTargets, sport: 'nba' }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(1)
    const args = cliArgs[0]
    expect(args).toContain('--sport')
    expect(args[args.indexOf('--sport') + 1]).toBe('nba')
    // The NBA runner reads ESPN box scores and ignores NFL ModelWeights.
    expect(args).not.toContain('--data-source')
    expect(args).not.toContain('--weights-json')
    const json = await res.json()
    expect(json.source).toBe('prop-model')
  })

  it('defaults to the NFL pipeline (weights + data source) when sport is absent', async () => {
    const res = await POST(post({ targets }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(1)
    const args = cliArgs[0]
    expect(args).not.toContain('--sport')
    const idx = args.indexOf('--weights-json')
    expect(idx).toBeGreaterThanOrEqual(0)
    expect(args[idx + 1]).toBe('/fake/cache/tuned_weights_avg.json')
  })
})

describe('POST /api/prop-model result cache', () => {
  beforeEach(() => {
    cliArgs.length = 0
    warnSpy.mockClear()
    __clearPropModelCacheForTests()
  })

  it('serves an identical repeat batch from cache without re-running the CLI', async () => {
    const first = await POST(post({ targets }))
    expect(first.status).toBe(200)
    expect(cliArgs).toHaveLength(1)

    const second = await POST(post({ targets }))
    expect(second.status).toBe(200)
    expect(cliArgs).toHaveLength(1)
    const json = await second.json()
    expect(json.cached).toBe(true)
    expect(json.source).toBe('prop-model')
  })

  it('does not confuse batches that differ only by ignored weightsJson', async () => {
    // weightsJson is server-ignored, so it must not bust the cache either —
    // both requests describe the same effective run.
    await POST(post({ targets }))
    const res = await POST(post({ targets, weightsJson: '/etc/passwd' }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(1)
  })
})

describe('POST /api/prop-model V6 standard', () => {
  beforeEach(() => {
    cliArgs.length = 0
    warnSpy.mockClear()
    __clearPropModelCacheForTests()
  })

  const kickoffUtc = '2026-12-06T18:00:00Z'
  const tdTarget = { player: 'Jahmyr Gibbs', stat: 'tds', team: 'DET', opponent: 'GB' }

  it('runs V6 with an as-of cutoff for a modeled stat when kickoff is known', async () => {
    const res = await POST(post({ targets, kickoffUtc }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(1)
    const args = cliArgs[0]
    expect(args[args.indexOf('--model-version') + 1]).toBe('v6')
    expect(args).toContain('--as-of-ts')
    // V6 owns its features; the V3 weights flag must not leak into that run.
    expect(args).not.toContain('--weights-json')
    const json = await res.json()
    expect(json.cutoffPolicy).toBe('v6-pit')
  })

  it('splits touchdowns onto the retained V3 engine in the same batch', async () => {
    const res = await POST(post({ targets: [...targets, tdTarget], kickoffUtc }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(2)
    const versions = cliArgs.map((a) => a[a.indexOf('--model-version') + 1]).sort()
    expect(versions).toEqual(['v3', 'v6'])
    const v3Args = cliArgs.find((a) => a[a.indexOf('--model-version') + 1] === 'v3')!
    expect(v3Args).toContain('--weights-json')
  })

  it('falls back to V3 for the whole batch without a kickoff (V6 cannot project)', async () => {
    const res = await POST(post({ targets }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(1)
    expect(cliArgs[0][cliArgs[0].indexOf('--model-version') + 1]).toBe('v3')
    const json = await res.json()
    expect(json.cutoffPolicy).toBe('schedule-v2')
  })
})

describe('POST /api/prop-model per-row V3 fallback', () => {
  beforeEach(() => {
    cliArgs.length = 0
    warnSpy.mockClear()
    __clearPropModelCacheForTests()
    cliOutputs = { v6: '[]', v3: '[]' }
  })

  const kickoffUtc = '2026-12-20T21:05:00Z'
  const thinTarget = { player: 'Carson Beck', stat: 'passing_yards', team: 'ARI', opponent: 'NYJ' }

  it('replaces a refused V6 row with the V3 projection', async () => {
    cliOutputs.v6 = JSON.stringify([{
      player: 'Carson Beck', stat: 'passing_yards', team: 'ARI', opponent: 'NYJ',
      point: null, quantiles: {}, refused_reason: 'INSUFFICIENT_HISTORY: < 3 prior games',
    }])
    cliOutputs.v3 = JSON.stringify([{
      player: 'Carson Beck', stat: 'passing_yards', my_projection: 147.9,
      baseline: 150, low: 100, high: 200, confidence: 'low', n_games: 2,
      opponent_factor: 1, script_factor: 1, refused_reason: null,
      model_version: 'v3',
    }])

    const res = await POST(post({ targets: [thinTarget], kickoffUtc }))
    expect(res.status).toBe(200)
    expect(cliArgs).toHaveLength(2)

    const json = await res.json()
    expect(json.projections).toHaveLength(1)
    expect(json.projections[0]).toMatchObject({
      player: 'Carson Beck',
      stat: 'passing_yards',
      projection: 147.9,
      model_version: 'v3',
      fallback_from: 'v6',
    })
    expect(json.projections[0].v6_refused_reason).toContain('INSUFFICIENT_HISTORY')
  })

  it('keeps the V6 refusal (no duplicate row) when V3 also cannot project', async () => {
    cliOutputs.v6 = JSON.stringify([{
      player: 'Carson Beck', stat: 'passing_yards', team: 'ARI', opponent: 'NYJ',
      point: null, quantiles: {}, refused_reason: 'INSUFFICIENT_HISTORY: < 3 prior games',
    }])
    cliOutputs.v3 = JSON.stringify([{
      player: 'Carson Beck', stat: 'passing_yards', my_projection: null,
      refused_reason: 'INSUFFICIENT_HISTORY', model_version: 'v3',
    }])

    const res = await POST(post({ targets: [thinTarget], kickoffUtc }))
    expect(res.status).toBe(200)
    const json = await res.json()
    expect(json.projections).toHaveLength(1)
    expect(json.projections[0].projection).toBeNull()
    expect(json.projections[0].refused_reason).toContain('INSUFFICIENT_HISTORY')
  })
})
