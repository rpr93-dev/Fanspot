import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * Regression: POST /api/prop-ledger rejects oversized bodies (413), bad
 * record schemas (400), and second pre-snapshots for a game key (409),
 * without ever echoing Python internals to the client.
 */

let ledgerFile: { version: number; games: Record<string, any> } = { version: 1, games: {} }
const cliCalls: string[][] = []
// Rows of the most recently posted body, so the mocked CLI can persist exactly
// what the route validated (the write-once guard compares stored vs incoming
// players, so an empty mock write would defeat it).
let lastPostRows: any[] = []

vi.mock('@/lib/propModel', () => ({
  MODEL_DIR: '/fake/prop-model',
  PYTHON: '/fake/venv/python',
  runModelCli: async (args: string[]) => {
    cliCalls.push(args)
    // Simulate the CLI's write so write-once checks see prior snapshots.
    const action = args[1]
    if (action === 'pre') {
      const di = args.indexOf('--event-date')
      const ti = args.indexOf('--team')
      const oi = args.indexOf('--opponent')
      ledgerFile.games[`${args[di + 1]}|${args[ti + 1]}|${args[oi + 1]}`] = { pre: { rows: lastPostRows } }
    }
    return { stdout: JSON.stringify({ ok: true, recordedAt: new Date().toISOString() }) }
  },
}))

vi.mock('fs/promises', () => ({
  default: {
    readFile: async () => JSON.stringify(ledgerFile),
    access: async () => {},
    mkdtemp: async () => '/tmp/propledger-test',
    writeFile: async () => {},
    rm: async () => {},
  },
}))

import { POST } from '@/app/api/prop-ledger/route'

function postJson(body: unknown, raw?: string) {
  lastPostRows = ((body as any)?.record?.rows as any[]) ?? []
  return new Request('http://localhost/api/prop-ledger', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  })
}

const preBody = {
  action: 'pre',
  team: 'NE',
  opponent: 'NYJ',
  eventDate: '20260913',
  record: { asOf: '2026-09-12', rows: [{ player: 'Drake Maye', stat: 'passing_yards', projection: 241.5 }] },
}

beforeEach(() => {
  ledgerFile = { version: 1, games: {} }
  cliCalls.length = 0
  lastPostRows = []
})

describe('413 body cap', () => {
  it('rejects bodies over ~256KB before any parsing', async () => {
    const res = await POST(postJson(null, JSON.stringify({ ...preBody, pad: 'x'.repeat(300_000) })))
    expect(res.status).toBe(413)
    expect(cliCalls).toHaveLength(0)
  })
})

describe('record schema validation', () => {
  it('rejects rows that are not an array (pre)', async () => {
    const res = await POST(postJson({ ...preBody, record: { rows: { a: 1 } } }))
    expect(res.status).toBe(400)
    const j = await res.json()
    expect(j.error).toBe('INVALID_RECORD')
  })
  it('rejects pre rows over 200 entries', async () => {
    const rows = Array.from({ length: 201 }, (_, i) => ({ player: `P${i}`, stat: 'tds', projection: 1 }))
    const res = await POST(postJson({ ...preBody, record: { rows } }))
    expect(res.status).toBe(400)
  })
  it.each([
    { player: '', stat: 'tds', projection: 1 },
    { player: 'x'.repeat(101), stat: 'tds', projection: 1 },
    { player: 'x', stat: 'y'.repeat(101), projection: 1 },
    { player: 'x', stat: 'tds', projection: 'lots' },
    { player: 42, stat: 'tds', projection: 1 },
  ])('rejects malformed row %j', async (row) => {
    const res = await POST(postJson({ ...preBody, record: { rows: [row] } }))
    expect(res.status).toBe(400)
  })
  it('accepts projection: null (model-refused target rows)', async () => {
    const res = await POST(postJson({ ...preBody, record: { rows: [{ player: 'P', stat: 'tds', projection: null }] } }))
    expect(res.status).toBe(200)
  })
  it('accepts live points (rows map, quarters number)', async () => {
    const res = await POST(postJson({
      action: 'live', team: 'NE', opponent: 'NYJ', eventDate: '20260913',
      record: { quarters: 2, state: 'in', rows: { 'Drake Maye': { passing_yards: 167 } } },
    }))
    expect(res.status).toBe(200)
  })
  it('rejects live points with a non-numeric quarters', async () => {
    const res = await POST(postJson({
      action: 'live', team: 'NE', opponent: 'NYJ', eventDate: '20260913',
      record: { quarters: 'two', rows: {} },
    }))
    expect(res.status).toBe(400)
  })
})

describe('write-once pre snapshots', () => {
  it('returns 409 SNAPSHOT_EXISTS when a pre snapshot already exists', async () => {
    expect((await POST(postJson(preBody))).status).toBe(200)
    const second = await POST(postJson(preBody))
    expect(second.status).toBe(409)
    expect((await second.json()).error).toBe('SNAPSHOT_EXISTS')
    // The CLI is never invoked a second time.
    expect(cliCalls.filter((a) => a.includes('pre'))).toHaveLength(1)
  })

  it('repairs a partial snapshot with a strict player superset (200)', async () => {
    // The PIT@TB class: a snapshot locked while one team's outlook feed was
    // down must be replaceable by one that covers the missing team, or the
    // dropped team is stuck missing forever.
    const partial = {
      ...preBody,
      record: { asOf: '2026-09-12', rows: [
        { player: 'Drake Maye', stat: 'passing_yards', projection: 241.5 },
      ] },
    }
    expect((await POST(postJson(partial))).status).toBe(200)
    const full = {
      ...preBody,
      record: { asOf: '2026-09-12', rows: [
        { player: 'Drake Maye', stat: 'passing_yards', projection: 241.5 },
        { player: 'Breece Hall', stat: 'rushing_yards', projection: 71 },
      ] },
    }
    const repair = await POST(postJson(full))
    expect(repair.status).toBe(200)
    expect(cliCalls.filter((a) => a.includes('pre'))).toHaveLength(2)
  })

  it('refuses a non-superset second snapshot (shrinking or swapping players)', async () => {
    const wide = {
      ...preBody,
      record: { asOf: '2026-09-12', rows: [
        { player: 'Drake Maye', stat: 'passing_yards', projection: 241.5 },
        { player: 'Breece Hall', stat: 'rushing_yards', projection: 71 },
      ] },
    }
    expect((await POST(postJson(wide))).status).toBe(200)
    // Dropping a player is not a repair.
    const shrink = await POST(postJson({
      ...preBody,
      record: { asOf: '2026-09-12', rows: [{ player: 'Drake Maye', stat: 'passing_yards', projection: 241.5 }] },
    }))
    expect(shrink.status).toBe(409)
    // Same size but a different player is not a superset either.
    const swap = await POST(postJson({
      ...preBody,
      record: { asOf: '2026-09-12', rows: [
        { player: 'Drake Maye', stat: 'passing_yards', projection: 241.5 },
        { player: 'Garrett Wilson', stat: 'receiving_yards', projection: 68 },
      ] },
    }))
    expect(swap.status).toBe(409)
  })

  it('live records still append after a pre snapshot exists', async () => {
    await POST(postJson(preBody))
    const live = await POST(postJson({
      action: 'live', team: 'NE', opponent: 'NYJ', eventDate: '20260913',
      record: { quarters: 1, rows: { 'Drake Maye': { passing_yards: 10 } } },
    }))
    expect(live.status).toBe(200)
  })
})

describe('error hygiene', () => {
  it('a failing CLI run never echoes the Python traceback tail', async () => {
    const err: any = new Error('boom')
    err.stderr = 'Traceback (most recent call last):\n  File "/opt/secret/path/ledger.py", line 9\nValueError: nope'
    vi.resetModules()
    vi.doMock('@/lib/propModel', () => ({
      MODEL_DIR: '/fake/prop-model',
      PYTHON: '/fake/venv/python',
      runModelCli: async () => { throw err },
    }))
    const mod = await import('@/app/api/prop-ledger/route')
    const res = await mod.POST(postJson(preBody))
    expect(res.status).toBe(500)
    const j = await res.json()
    expect(j.error).toBeDefined()
    expect(JSON.stringify(j)).not.toContain('Traceback')
    expect(JSON.stringify(j)).not.toContain('/opt/secret/path')
  })
})

describe('ledger file problems', () => {
  async function routeWith(readFile: () => Promise<string>, cli = async () => ({ stdout: '{"ok":true}' })) {
    vi.resetModules()
    const calls: string[][] = []
    vi.doMock('@/lib/propModel', () => ({
      MODEL_DIR: '/fake/prop-model', PYTHON: '/fake/venv/python',
      runModelCli: async (args: string[]) => { calls.push(args); return cli() },
    }))
    vi.doMock('fs/promises', () => ({
      default: { readFile, access: async () => {}, mkdtemp: async () => '/tmp/x', writeFile: async () => {}, rm: async () => {} },
    }))
    return { mod: await import('@/app/api/prop-ledger/route'), calls }
  }
  const get = 'http://localhost/api/prop-ledger?team=NE&opponent=NYJ&eventDate=20260913'

  it('reports a damaged ledger instead of "no record of this game"', async () => {
    const { mod, calls } = await routeWith(async () => '{"version":1,"games":{"2026')
    expect((await mod.GET(new Request(get))).status).toBe(500)
    expect((await mod.POST(postJson(preBody))).status).toBe(500)
    expect(calls).toHaveLength(0)
  })

  it('a ledger that does not exist yet is simply empty', async () => {
    const { mod } = await routeWith(async () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }) })
    const res = await mod.GET(new Request(get))
    expect(res.status).toBe(200)
    expect((await res.json()).game).toBeNull()
  })

  it('answers 409 when another writer saved the snapshot first', async () => {
    const { mod, calls } = await routeWith(async () => '{"version":1,"games":{}}',
      async () => ({ stdout: '{"ok": false, "error": "SNAPSHOT_EXISTS", "message": "x"}' }))
    const res = await mod.POST(postJson(preBody))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('SNAPSHOT_EXISTS')
    expect(calls[0]).toContain('--once')
  })
})

describe('NFL playoffs', () => {
  it('a snapshot the ledger does not track is a 409 with its own code, not a failure', async () => {
    vi.resetModules()
    vi.doMock('@/lib/propModel', () => ({
      MODEL_DIR: '/fake/prop-model', PYTHON: '/fake/venv/python',
      runModelCli: async () => ({ stdout: '{"ok": false, "error": "NFL_PLAYOFFS_NOT_TRACKED", "message": "x"}' }),
    }))
    vi.doMock('fs/promises', () => ({ default: {
      readFile: async () => '{"games":{}}', access: async () => {}, mkdtemp: async () => '/tmp/x', writeFile: async () => {}, rm: async () => {},
    } }))
    const res = await (await import('@/app/api/prop-ledger/route')).POST(postJson({ ...preBody, eventDate: '20270116' }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('NFL_PLAYOFFS_NOT_TRACKED')
  })
})

describe('two leagues, one matchup and date', () => {
  const nfl = { lines: [{ lines: [{ player: 'A', stat: 'rushing_yards', line: 50.5 }] }] }
  const nhl = { lines: [{ lines: [{ player: 'B', stat: 'saves', line: 24.5 }] }] }
  async function route(games: Record<string, unknown>) {
    vi.resetModules()
    const calls: string[][] = []
    vi.doMock('@/lib/propModel', () => ({
      MODEL_DIR: '/fake/prop-model', PYTHON: '/fake/venv/python',
      runModelCli: async (args: string[]) => { calls.push(args); return { stdout: '{"ok": true, "recordedAt": "x"}' } },
    }))
    vi.doMock('fs/promises', () => ({ default: {
      readFile: async () => JSON.stringify({ games }), access: async () => {}, mkdtemp: async () => '/tmp/x', writeFile: async () => {}, rm: async () => {},
    } }))
    const mod = await import('@/app/api/prop-ledger/route')
    const get = async (sport = '') => (await (await mod.GET(new Request(
      `http://x/api/prop-ledger?team=CAR&opponent=PIT&eventDate=20261227${sport && `&sport=${sport}`}`))).json()).game
    return { mod, calls, get }
  }

  it('reads each league its own record, including NHL ones stored under the old key', async () => {
    const both = await route({ '20261227|CAR|PIT': nfl, '20261227|CAR|PIT|NHL': nhl })
    expect([await both.get(), await both.get('NFL'), await both.get('NHL')]).toEqual([nfl, nfl, nhl])
    expect(await (await route({ '20261227|CAR|PIT': nhl })).get('NHL')).toEqual(nhl)
    expect(await (await route({ '20261227|CAR|PIT': nfl })).get('NHL')).toBeNull()
  })

  it('passes the sport on for NHL and MLB only, so NFL writes are unchanged', async () => {
    const { mod, calls } = await route({})
    for (const sport of ['NHL', 'NFL', undefined]) {
      await mod.POST(postJson({ action: 'finalize', team: 'CAR', opponent: 'PIT', eventDate: '20261227', sport }))
    }
    expect(calls[0].slice(-2)).toEqual(['--sport', 'NHL'])
    expect(calls[1]).toEqual(['prop-model-ledger.py', 'finalize', '--team', 'CAR', '--opponent', 'PIT', '--event-date', '20261227'])
    expect(calls[2]).toEqual(calls[1])
  })
})
