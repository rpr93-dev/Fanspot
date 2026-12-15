import { NextResponse } from 'next/server'
import path from 'path'
import fs from 'fs/promises'
import { gunzipSync } from 'zlib'
import { checkRateLimit } from '@/lib/rate-limit'
import { MODEL_DIR, PYTHON, runModelCli } from '@/lib/propModel'
import { filterPicks, latestWeek, summarize, TRACKER_SPORTS, type TrackerFilter, type TrackerPick } from '@/lib/propTracker'
import { computeDiagnostics, evalPeriod, type TrackerDiagnostics } from '@/lib/trackerDiagnostics'

/**
 * Simulated betting tracker (SIMULATION ONLY — no wagering of any kind).
 *
 * GET /api/prop-tracker?sport=nfl|nba&version=<TRACKER_SPORTS versions>&scope=week|season|all
 *                      &pool=playable|headline|all&stat=all|passing_yards|...&side=all|over|under
 *                      &stake=100&weekStart=YYYY-MM-DD&season=2026&offset=0&limit=50&diagnostics=1
 *   -> { summary, history: { total, offset, rows }, meta, diagnostics? }
 *   Reads prop-model/tracker/tracker.json directly. Every figure is derived
 *   from the immutable recorded line/odds/status at the requested stake.
 *   Only the displayed versions are served (TRACKER_SPORTS): NFL v6 and NBA
 *   nba-v1 are still locked and stored, just not shown. `diagnostics=1` adds
 *   the read-only per-stat block (src/lib/trackerDiagnostics.ts) for the
 *   version + time range; it ignores the stat/side/pool/verified filters.
 *
 * POST /api/prop-tracker { action: 'lock'|'settle', team, opponent, eventDate, week?, eventId? }
 *   Shells out to prop-model-tracker.py, which derives picks ONLY from
 *   server-stored, pre-kickoff ledger records (the request body carries no
 *   pick data), so a client cannot inject or alter a pick. Idempotent.
 */

type Sport = 'nfl' | 'nba'
/** NFL keeps the original full-record store; NBA uses the compact gzip store
 *  (prop-model/propmodel/nba/tracker_nba.py) expanded here to the same shape. */
const TRACKER_PATHS: Record<Sport, string> = {
  nfl: path.join(MODEL_DIR, 'tracker', 'tracker.json'),
  nba: path.join(MODEL_DIR, 'tracker', 'tracker-nba.json.gz'),
}
const MAX_LIMIT = 200
/** Served = displayed versions (TRACKER_SPORTS in src/lib/propTracker.ts). */
const VERSIONS: Record<Sport, Set<string>> = {
  nfl: new Set(TRACKER_SPORTS.nfl.versions.map((o) => o.v)),
  nba: new Set(TRACKER_SPORTS.nba.versions.map((o) => o.v)),
}
const DEFAULT_VERSION: Record<Sport, string> = { nfl: TRACKER_SPORTS.nfl.defaultVersion, nba: TRACKER_SPORTS.nba.defaultVersion }
const STATS: Record<Sport, Set<string>> = {
  nfl: new Set(['all', ...TRACKER_SPORTS.nfl.stats]),
  nba: new Set(['all', ...TRACKER_SPORTS.nba.stats]),
}

const memo: Partial<Record<Sport, { mtimeMs: number; picks: TrackerPick[] }>> = {}
/** Diagnostics per (sport, store mtime, version, range); dropped when the store changes. */
const diagMemo = new Map<string, TrackerDiagnostics>()
const DIAG_MAX = 64

/** Test hook. */
export function __clearTrackerMemo(): void { delete memo.nfl; delete memo.nba; diagMemo.clear() }

/** ET (UTC-5 approx) calendar helpers, mirroring tracker_nba.py. */
function etDate(iso: string): Date {
  const d = new Date(new Date(iso).getTime() - 5 * 3600 * 1000)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}
function nbaWeekStart(iso: string): string {
  const d = etDate(iso)
  const back = (d.getUTCDay() + 6) % 7 // Monday-start weeks
  return new Date(d.getTime() - back * 86400000).toISOString().slice(0, 10)
}
function nbaSeason(iso: string): number {
  const d = etDate(iso)
  return d.getUTCMonth() >= 7 ? d.getUTCFullYear() + 1 : d.getUTCFullYear()
}

/** Compact NBA record -> TrackerPick (same fields the NFL store carries). */
export function expandNbaPicks(raw: any): TrackerPick[] {
  const games = (raw && typeof raw.games === 'object' && raw.games) || {}
  const picks = (raw && typeof raw.picks === 'object' && raw.picks) || {}
  const out: TrackerPick[] = []
  for (const [id, p] of Object.entries<any>(picks)) {
    const g = games[p.g] ?? {}
    const kickoff: string = g.kickoff ?? ''
    if (!kickoff) continue
    const st = p.set ?? null
    out.push({
      id, modelVersion: p.v, season: nbaSeason(kickoff), week: null, weekStart: nbaWeekStart(kickoff),
      gameKey: p.g, teams: g.teams, kickoff, player: p.player, team: p.team ?? null, stat: p.stat,
      projection: Number(p.proj), side: p.side ?? null, line: p.line ?? null, odds: p.odds ?? null,
      // both prices: only the nba-unders baseline stores them (ov/un)
      overOdds: p.ov ?? null, underOdds: p.un ?? null,
      book: 'DraftKings', predictionAt: p.pa ?? g.predictionAt ?? kickoff, oddsAt: p.oa ?? g.oddsAt ?? null,
      // per-pick lock time / origin: nba-unders added after the game was first locked, or replayed (backfill)
      lockedAt: p.la ?? g.lockedAt ?? kickoff, stake: 100,
      confidence: { pWin: p.pw ?? null, ev: p.ev ?? null },
      playable: !p.bad, invalidReasons: Array.isArray(p.bad) ? p.bad : [], headline: false,
      origin: p.o ?? g.origin ?? 'live', excluded: null, status: p.status, actual: p.actual ?? null,
      settledAt: null, settlement: st ? { source: st.src ?? null, note: st.note ?? null } : null,
      // shadow rules stamp games from their discovery window as in-sample
      integrity: typeof p.ig === 'string' ? p.ig : 'verified',
    })
  }
  return out
}

async function loadPicks(sport: Sport): Promise<TrackerPick[]> {
  const file = TRACKER_PATHS[sport]
  try {
    const st = await fs.stat(file)
    const m = memo[sport]
    if (m && m.mtimeMs === st.mtimeMs) return m.picks
    const buf = await fs.readFile(file)
    const raw = JSON.parse((file.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf-8'))
    const picks = sport === 'nba'
      ? expandNbaPicks(raw)
      : raw && typeof raw.picks === 'object' ? (Object.values(raw.picks) as TrackerPick[]) : []
    memo[sport] = { mtimeMs: st.mtimeMs, picks }
    return picks
  } catch {
    return []
  }
}

function keyOf(team: unknown, opponent: unknown, eventDate: unknown): string | null {
  const t = String(team ?? '').toUpperCase()
  const o = String(opponent ?? '').toUpperCase()
  const d = String(eventDate ?? '').replace(/\D/g, '').slice(0, 8)
  if (!/^[A-Z]{1,4}$/.test(t) || !/^[A-Z]{1,4}$/.test(o) || d.length !== 8) return null
  const [a, b] = [t, o].sort()
  return `${d}|${a}|${b}`
}

export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams
  const sportRaw = (sp.get('sport') ?? 'nfl').toLowerCase()
  if (sportRaw !== 'nfl' && sportRaw !== 'nba') return NextResponse.json({ error: 'BAD_SPORT', message: 'sport must be nfl or nba' }, { status: 400 })
  const sport = sportRaw as Sport
  const version = sp.get('version') ?? DEFAULT_VERSION[sport]
  if (!VERSIONS[sport].has(version)) return NextResponse.json({ error: 'BAD_VERSION', message: `version must be one of ${Array.from(VERSIONS[sport]).join(', ')}` }, { status: 400 })
  const scope = (sp.get('scope') ?? 'season') as TrackerFilter['scope']
  if (!['week', 'season', 'all'].includes(scope)) return NextResponse.json({ error: 'BAD_SCOPE', message: 'scope must be week, season or all' }, { status: 400 })
  const pool = (sp.get('pool') ?? 'playable') as TrackerFilter['pool']
  if (!['playable', 'headline', 'all'].includes(pool)) return NextResponse.json({ error: 'BAD_POOL', message: 'pool must be playable, headline or all' }, { status: 400 })
  const stat = sp.get('stat') ?? 'all'
  if (!STATS[sport].has(stat)) return NextResponse.json({ error: 'BAD_STAT', message: 'unsupported stat' }, { status: 400 })
  const side = (sp.get('side') ?? 'all') as TrackerFilter['side']
  if (!['all', 'over', 'under'].includes(side ?? '')) return NextResponse.json({ error: 'BAD_SIDE', message: 'side must be all, over or under' }, { status: 400 })
  const stake = Number(sp.get('stake') ?? 100)
  if (!Number.isFinite(stake) || stake <= 0 || stake > 100000) return NextResponse.json({ error: 'BAD_STAKE', message: 'stake must be between 0 and 100000' }, { status: 400 })
  const offset = Math.max(0, Math.floor(Number(sp.get('offset') ?? 0)) || 0)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(sp.get('limit') ?? 50)) || 50))

  const all = await loadPicks(sport)
  const versionPicks = all.filter((p) => p.modelVersion === version)
  const latest = latestWeek(versionPicks)
  const weekStart = sp.get('weekStart') && /^\d{4}-\d{2}-\d{2}$/.test(sp.get('weekStart')!) ? sp.get('weekStart')! : latest.weekStart ?? undefined
  const seasonRaw = sp.get('season')
  const season = seasonRaw && /^\d{4}$/.test(seasonRaw) ? Number(seasonRaw) : latest.season ?? undefined
  const verifiedOnly = sp.get('verified') !== '0'
  const filter: TrackerFilter = { version, scope, pool, stat, side, weekStart, season, verifiedOnly }
  const rows = filterPicks(versionPicks, filter)
  const summary = summarize(rows, stake)

  const live = versionPicks.filter((p) => p.origin === 'live')
  const trackingStart = live.reduce<string | null>((m, p) => (!m || p.predictionAt < m ? p.predictionAt : m), null)
  const excluded = versionPicks.filter((p) => p.excluded)
  const excludedSettled = excluded.filter((p) => p.actual != null)
  const sorted = [...rows].sort((a, b) => (a.kickoff < b.kickoff ? 1 : a.kickoff > b.kickoff ? -1 : a.player.localeCompare(b.player)))
  // Evaluation period of the SETTLED picks behind the summary figures
  // (pending prospective picks must not relabel development-informed results).
  const periods = { prospective: 0, development: 0 }
  for (const p of rows) if (p.status === 'won' || p.status === 'lost' || p.status === 'push') periods[evalPeriod(p)]++
  let diagnostics: TrackerDiagnostics | undefined
  if (sp.get('diagnostics') === '1') {
    const key = `${sport}|${memo[sport]?.mtimeMs ?? 0}|${version}|${scope}|${scope === 'week' ? weekStart : ''}|${scope === 'season' ? season : ''}`
    diagnostics = diagMemo.get(key)
    if (!diagnostics) {
      diagnostics = computeDiagnostics(all, { sport, version, stats: TRACKER_SPORTS[sport].stats, scope, weekStart, season })
      if (diagMemo.size >= DIAG_MAX) diagMemo.clear()
      diagMemo.set(key, diagnostics)
    }
  }
  return NextResponse.json({
    simulation: true,
    sport,
    filter: { ...filter, stake },
    summary,
    history: { total: sorted.length, offset, rows: sorted.slice(offset, offset + limit) },
    meta: {
      trackingStart,
      versions: Array.from(new Set(all.map((p) => p.modelVersion))).filter((v) => VERSIONS[sport].has(v)).sort(),
      weeks: Array.from(new Set(versionPicks.map((p) => p.weekStart))).sort().reverse(),
      seasons: Array.from(new Set(versionPicks.map((p) => p.season))).sort().reverse(),
      latestWeekStart: latest.weekStart,
      totals: {
        recorded: versionPicks.length,
        live: live.length,
        backfill: versionPicks.length - live.length,
        excludedMissingOdds: excluded.length,
        excludedWithResult: excludedSettled.length,
        unverified: versionPicks.filter((p) => p.integrity !== 'verified').length,
        // which kinds those are (in-sample calibration / discovery window / pre-fix)
        unverifiedKinds: Array.from(new Set(versionPicks.map((p) => p.integrity).filter((i): i is string => !!i && i !== 'verified'))).sort(),
      },
      periods,
    },
    ...(diagnostics ? { diagnostics } : {}),
  })
}

export async function POST(request: Request) {
  const limited = checkRateLimit(request, 'prop-tracker')
  if (limited) return limited
  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'BAD_JSON', message: 'Invalid JSON body' }, { status: 400 })
  }
  const action = body?.action
  if (action !== 'lock' && action !== 'settle') {
    return NextResponse.json({ error: 'BAD_ACTION', message: "action must be 'lock' or 'settle'" }, { status: 400 })
  }
  const key = keyOf(body?.team, body?.opponent, body?.eventDate)
  if (!key) return NextResponse.json({ error: 'BAD_GAME', message: 'team, opponent (1-4 letters) and eventDate (YYYYMMDD) required' }, { status: 400 })
  const sport: Sport = String(body?.sport ?? 'nfl').toLowerCase() === 'nba' ? 'nba' : 'nfl'
  const args = ['prop-model-tracker.py', action, '--game', key, '--sport', sport]
  if (action === 'lock') {
    const week = Number(body?.week)
    if (Number.isInteger(week) && week >= 1 && week <= 23) args.push('--week', String(week))
    const eventId = String(body?.eventId ?? '')
    if (/^\d{1,12}$/.test(eventId)) args.push('--event-id', eventId)
    // NBA only: post-lineup shadow lock (a no-op until ESPN posts both starting fives)
    if (sport === 'nba' && body?.late === true) args.push('--late')
  } else if (body?.gameStatus === 'canceled' || body?.gameStatus === 'postponed') {
    args.push('--game-status', body.gameStatus)
  }
  try {
    await fs.access(PYTHON)
  } catch {
    return NextResponse.json({ error: 'MODEL_ENV_MISSING', message: 'prop-model venv not set up' }, { status: 503 })
  }
  try {
    const { stdout } = await runModelCli(args)
    const result = JSON.parse(stdout)
    if (!result?.ok) throw new Error('tracker CLI rejected the request')
    delete memo[sport]
    return NextResponse.json({ ok: true, results: result.results ?? [] })
  } catch (err: any) {
    console.error('[prop-tracker] failed:', String(err?.stderr || err?.message || err).slice(-1500))
    return NextResponse.json({ error: 'TRACKER_FAILED', message: 'Tracker update failed' }, { status: 500 })
  }
}
