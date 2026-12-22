import { NextResponse } from 'next/server'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { DATE_RE, TEAM_RE, invalidParam, isAllowedSport } from '@/lib/api-validation'
import { checkRateLimit } from '@/lib/rate-limit'
import { MODEL_DIR, PYTHON } from '@/lib/propModel'
import { dkDiskCacheArgs, dkDiskCacheMode, dkMemoryCacheAllowed } from '@/lib/dkPropsCache'

/**
 * GET-less POST /api/dk-props — keyless DraftKings player-prop O/U lines.
 *
 * Runs `python -m propmodel.dk_props` (curl_cffi Chrome TLS impersonation —
 * the DK sportscontent endpoint 403s plain Node fetch), with a transparent
 * disk cache inside the module (30 min TTL) for display only — see
 * `src/lib/dkPropsCache.ts`: NFL never uses it, and `fresh: true` (banked
 * captures) bypasses both caches. `cached: true` in the response marks a
 * cache hit; `scrapedAt` is always the DK fetch time. Returns the same envelope the
 * Docker scraper produced (`{ results: { '<book>': { props, count } } }`), so
 * the panel join and the ledger flatten read it unchanged. The Docker scraper
 * stays available as a fallback (SCRAPER_UNAVAILABLE semantics) but nothing
 * depends on it. No lines: 404 DK_LINES_NOT_POSTED (DraftKings answered, the
 * game or its props are not up yet) or 502 DK_LINES_UNAVAILABLE (an outage).
 */
const execFileAsync = promisify(execFile)

const SCRAPER_URL = process.env.SCRAPER_URL || 'http://localhost:8770'

/** Same 2-4 letter alias families the Oddds API route already accepts. */
function normAbbr(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const up = v.trim().toUpperCase()
  return TEAM_RE.test(up) ? up : null
}

/** In-process result cache: many visitors open the same game panel; the DK
 * module already disk-caches, but a spawn-free hit keeps hot panels snappy. */
const RESULT_TTL_MS = 60 * 1000
const MAX_ENTRIES = 500
interface Entry { at: number; body: unknown }
const cache = new Map<string, Entry>()
const inflight = new Map<string, Promise<{ body?: unknown; error?: NextResponse }>>()

function cached(key: string, fn: () => Promise<{ body?: unknown; error?: NextResponse }>, useMemory = true): Promise<{ body?: unknown; error?: NextResponse; memoryHit?: boolean }> {
  if (useMemory) {
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < RESULT_TTL_MS) return Promise.resolve({ body: hit.body, memoryHit: true })
    const running = inflight.get(key)
    if (running) return running
  }
  const p = fn().then(({ body, error }) => {
    if (body) {
      cache.set(key, { at: Date.now(), body })
      if (cache.size > MAX_ENTRIES) {
        const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest) cache.delete(oldest[0])
      }
    }
    if (inflight.get(key) === p) inflight.delete(key)
    return { body, error }
  })
  if (useMemory) inflight.set(key, p)
  return p
}

/** dk_props.py exit codes that are an answer, not a failure. */
const DK_NOT_LISTED_EXIT = 4
const DK_NO_PROPS_EXIT = 5

function runDkPython(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(PYTHON, ['-m', 'propmodel.dk_props', ...args], {
      cwd: MODEL_DIR,
      timeout: 120_000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      // execFile's error has no stderr of its own; `code` is the exit code.
      if (err) reject(Object.assign(err, { stderr }))
      else resolve(stdout)
    })
  })
}

async function dockerScrape(sport: string, team: string, opponent: string, gameDate: string, gameTime?: string) {
  const res = await fetch(`${SCRAPER_URL}/scrape`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      team, opponent, game_date: gameDate, sport,
      ...(gameTime ? { game_time: gameTime } : {}),
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`scraper ${res.status}: ${text.slice(0, 300)}`)
  }
  return res.json()
}

export async function POST(request: Request) {
  const limited = checkRateLimit(request, 'scraper')
  if (limited) return limited

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { gameDate, gameTime, sport = 'NFL' } = body
  const team = normAbbr(body.team)
  const opponent = normAbbr(body.opponent)
  if (!team || !opponent || !gameDate) {
    return NextResponse.json(
      { error: 'Missing required fields: team, opponent, gameDate' },
      { status: 400 },
    )
  }
  if (gameTime && (typeof gameTime !== 'string' || Number.isNaN(Date.parse(gameTime)))) {
    return invalidParam('gameTime must be an ISO date-time')
  }
  if (typeof gameDate !== 'string' || !DATE_RE.test(gameDate)) {
    return invalidParam('gameDate must be YYYYMMDD')
  }
  if (!isAllowedSport(sport)) {
    return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  }
  // An undecided playoff opponent: no board can exist, so don't run two scrapers to find out.
  if (team === 'TBD' || opponent === 'TBD') {
    return NextResponse.json(
      { error: 'DK_LINES_NOT_POSTED', message: 'This matchup is not set yet.' },
      { status: 404 },
    )
  }
  const game = { team, opponent, gameDate, sport, ...(gameTime ? { gameTime } : {}) }
  const fresh = body.fresh === true
  const diskMode = dkDiskCacheMode(String(sport), fresh)
  const isNfl = String(sport).toUpperCase() === 'NFL'

  const key = JSON.stringify(game)
  const { body: payload, error, memoryHit } = await cached(key, async () => {
    let cliErr: any = null
    try {
      const stdout = await runDkPython([
        `--sport`, String(sport).toUpperCase(),
        `--team`, team,
        `--opponent`, opponent,
        `--game-date`, gameDate,
        // NFL arguments stay as they are: a registered experiment reads its captures.
        ...(gameTime && !isNfl ? ['--game-time', new Date(gameTime).toISOString()] : []),
        ...dkDiskCacheArgs(diskMode),
      ])
      return { body: JSON.parse(stdout) as unknown }
    } catch (e) {
      cliErr = e
    }
    // Degrade to the Docker scraper before giving up, even on a clean "not
    // posted": it has found boards the direct fetch missed.
    const stderr = String(cliErr?.stderr ?? '')
    const msg = String(cliErr?.message ?? cliErr ?? '')
    const notPosted = cliErr?.code === DK_NOT_LISTED_EXIT || cliErr?.code === DK_NO_PROPS_EXIT
    const notPostedResponse = () => NextResponse.json(
      { error: 'DK_LINES_NOT_POSTED', message: 'DraftKings has not posted player props for this game yet. They usually appear 1-2 days before it.' },
      { status: 404 },
    )
    // The scraper matches by date only, so it must not guess at a rematch.
    if (cliErr?.code === DK_NOT_LISTED_EXIT && !isNfl) return { error: notPostedResponse() }
    const pythonUnavailable = /ENOENT/i.test(msg) || /ModuleNotFoundError|No module named/i.test(stderr)
    if (!pythonUnavailable && !notPosted) {
      console.error('[dk-props] python run failed:', stderr.slice(0, 500) || msg.slice(0, 300))
    }
    try {
      const docker = await dockerScrape(String(sport).toUpperCase(), team, opponent, gameDate, gameTime)
      return { body: { results: docker.results, total_props: docker.total_props, scrape_time: docker.scrape_time, source: 'docker-scraper' } }
    } catch (d) {
      if (notPosted) return { error: notPostedResponse() }
      console.error(`[dk-props] upstream failed: ${d}`)
      return { error: NextResponse.json(
        { error: 'DK_LINES_UNAVAILABLE', message: 'DraftKings lines are temporarily unavailable — try again in a moment.' },
        { status: 502 },
      ) }
    }
  }, dkMemoryCacheAllowed(fresh))

  if (error) return error
  const scraperPayload = payload as Record<string, any> | null
  const count = scraperPayload?.results
    ? Object.values(scraperPayload.results as Record<string, any>)
        .reduce((n: number, b: any) => n + (Array.isArray(b?.props) ? b.props.length : 0), 0)
    : 0
  return NextResponse.json({
    success: true,
    game,
    results: scraperPayload?.results ?? null,
    totalProps: count,
    source: scraperPayload?.results ? sourceOf(scraperPayload) : null,
    scrapedAt: scraperPayload?.scrape_time ?? null,
    cached: memoryHit === true || scraperPayload?.cached === true,
  })
}

function sourceOf(p: Record<string, any>): string | null {
  const books = p.results ? Object.values(p.results as Record<string, any>) : []
  const src = books.map((b: any) => b?.source).find(Boolean)
  return typeof src === 'string' ? src : null
}
