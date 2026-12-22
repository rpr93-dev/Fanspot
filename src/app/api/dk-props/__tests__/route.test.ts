import { afterEach, describe, it, expect, vi } from 'vitest'

const runs: string[][] = []
let nextStdout = ''
let failWith: Error | null = null

vi.mock('@/lib/propModel', () => ({ MODEL_DIR: '/fake/prop-model', PYTHON: '/fake/venv/python' }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => null }))
vi.mock('child_process', () => {
  const execFile = (_cmd: string, args: string[], _opts: unknown, cb: (e: unknown, out: string, err: string) => void) => {
    runs.push(args)
    if (failWith) cb(failWith, '', '{"message": "why"}')
    else cb(null, nextStdout, '')
  }
  return { default: { execFile }, execFile }
})

const body = (over: Record<string, unknown>) => new Request('http://x/api/dk-props', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ team: 'BOS', opponent: 'NYK', gameDate: '20261214', sport: 'nba', gameTime: '2026-12-15T00:30Z', ...over }),
})
const envelope = (scrape: string, cached?: boolean) => JSON.stringify({
  results: { 'DK NJ': { props: [{ player: 'A', stat: 'points', line: 20.5, over: -110, under: -110 }] } },
  scrape_time: scrape, ...(cached ? { cached: true } : {}),
})

describe('/api/dk-props cache policy', () => {
  it('an undecided team is "not posted" without running any scraper', async () => {
    const { POST } = await import('../route')
    const before = runs.length
    const res = await POST(body({ team: 'TBD', opponent: 'TBD', fresh: true }))
    expect(res.status).toBe(404)
    expect((await res.json()).error).toBe('DK_LINES_NOT_POSTED')
    expect(runs.length).toBe(before)
  })

  it('NFL: python always runs with --no-cache; the request itself is unchanged', async () => {
    const { POST } = await import('../route')
    nextStdout = envelope('2026-12-14T16:00:05+00:00')
    const j = await (await POST(body({ team: 'BUF', opponent: 'MIA', sport: 'nfl', gameTime: '2026-12-14T18:00Z' }))).json()
    expect(runs.at(-1)).toEqual(['-m', 'propmodel.dk_props', '--sport', 'NFL', '--team', 'BUF', '--opponent', 'MIA',
      '--game-date', '20261214', '--no-cache'])
    expect(j).toMatchObject({ success: true, scrapedAt: '2026-12-14T16:00:05+00:00', cached: false })
  })

  it('fresh: skips the in-process cache and asks python for a live --refresh pull every time', async () => {
    const { POST } = await import('../route')
    const before = runs.length
    nextStdout = envelope('2026-12-15T00:10:07+00:00')
    const a = await (await POST(body({ fresh: true }))).json()
    nextStdout = envelope('2026-12-15T00:10:37+00:00')
    const b = await (await POST(body({ fresh: true }))).json()
    expect(runs.length - before).toBe(2)
    expect(runs.at(-1)!.at(-1)).toBe('--refresh')
    expect([a.cached, b.cached]).toEqual([false, false])
    expect(b.scrapedAt).toBe('2026-12-15T00:10:37+00:00')
    // a panel view right after reuses that result from memory, and says so
    const c = await (await POST(body({}))).json()
    expect(runs.length - before).toBe(2)
    expect(c).toMatchObject({ cached: true, scrapedAt: '2026-12-15T00:10:37+00:00' })
  })

  it('panel views (not fresh) of NBA may hit the disk cache; a hit is flagged', async () => {
    const { POST } = await import('../route')
    nextStdout = envelope('2026-12-14T19:00:00+00:00', true)
    const j = await (await POST(body({ team: 'MIA', opponent: 'ORL' }))).json()
    expect(runs.at(-1)).not.toContain('--no-cache')
    expect(runs.at(-1)).not.toContain('--refresh')
    expect(j).toMatchObject({ cached: true, scrapedAt: '2026-12-14T19:00:00+00:00' })
  })
})

describe('/api/dk-props when there are no lines', () => {
  // Node reports a non-zero exit as err.code; stderr is a callback argument,
  // never a property of the error.
  const exits = (code: number | string) => { failWith = Object.assign(new Error('Command failed'), { code }) }
  const docker = (ok: boolean) => vi.stubGlobal('fetch', vi.fn(async () => ok
    ? Response.json({ results: { 'DK NJ': { props: [{ player: 'A' }] } }, scrape_time: 't' })
    : new Response('no open DraftKings event', { status: 500 })))
  afterEach(() => { failWith = null; vi.unstubAllGlobals() })
  const post = async (over: Record<string, unknown>) => (await import('../route')).POST(body({ fresh: true, ...over }))

  it.each([[4, 'nba'], [5, 'nba'], [4, 'nfl'], [5, 'nfl']])('exit %i (%s): 404 not posted', async (code, sport) => {
    exits(code); docker(false)
    const res = await post({ sport })
    expect(res.status).toBe(404)
    expect((await res.json()).error).toBe('DK_LINES_NOT_POSTED')
  })

  it.each([3, 1, 'ENOENT'])('exit %s: 502 outage', async (code) => {
    exits(code); docker(false)
    const res = await post({})
    expect(res.status).toBe(502)
    expect((await res.json()).error).toBe('DK_LINES_UNAVAILABLE')
  })

  it('still tries the Docker scraper first: it has found NFL boards the direct fetch missed', async () => {
    exits(5); docker(true)
    const res = await post({ sport: 'nfl' })
    expect(res.status).toBe(200)
    expect((await res.json()).totalProps).toBe(1)
  })
})

describe('/api/dk-props game time', () => {
  it('non-NFL passes the start time, so a rematch cannot be mistaken for this game', async () => {
    const { POST } = await import('../route')
    nextStdout = envelope('2026-12-14T19:00:00+00:00')
    await POST(body({ team: 'TOR', gameTime: '2026-12-15T00:30Z' }))
    const args = runs.at(-1)!
    expect(args[args.indexOf('--game-time') + 1]).toBe('2026-12-15T00:30:00.000Z')
  })

  it('rejects a start time that is not a date', async () => {
    const { POST } = await import('../route')
    const before = runs.length
    expect((await POST(body({ team: 'TOR', gameTime: '--refresh' }))).status).toBe(400)
    expect(runs.length).toBe(before)
  })

  it('does not ask the Docker scraper for a non-NFL game DraftKings has not listed', async () => {
    const { POST } = await import('../route')
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    failWith = Object.assign(new Error('x'), { code: 4 })
    expect((await POST(body({ team: 'TOR', fresh: true }))).status).toBe(404)
    expect(fetchSpy).not.toHaveBeenCalled()
    failWith = null
    vi.unstubAllGlobals()
  })
})
