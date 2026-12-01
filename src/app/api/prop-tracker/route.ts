import { NextResponse } from 'next/server'
import path from 'path'
import fs from 'fs/promises'
import { checkRateLimit } from '@/lib/rate-limit'
import { MODEL_DIR, PYTHON, runModelCli } from '@/lib/propModel'
import { filterPicks, latestWeek, summarize, type TrackerFilter, type TrackerPick } from '@/lib/propTracker'

/**
 * Simulated betting tracker (SIMULATION ONLY — no wagering of any kind).
 *
 * GET /api/prop-tracker?version=v3|v4&scope=week|season|all&pool=playable|headline|all
 *                      &stat=all|passing_yards|...&side=all|over|under&stake=100
 *                      &weekStart=YYYY-MM-DD&season=2026&offset=0&limit=50
 *   -> { summary, history: { total, offset, rows }, meta }
 *   Reads prop-model/tracker/tracker.json directly. Every figure is derived
 *   from the immutable recorded line/odds/status at the requested stake.
 *
 * POST /api/prop-tracker { action: 'lock'|'settle', team, opponent, eventDate, week?, eventId? }
 *   Shells out to prop-model-tracker.py, which derives picks ONLY from
 *   server-stored, pre-kickoff ledger records (the request body carries no
 *   pick data), so a client cannot inject or alter a pick. Idempotent.
 */

const TRACKER_PATH = path.join(MODEL_DIR, 'tracker', 'tracker.json')
const MAX_LIMIT = 200
const VERSIONS = new Set(['v3', 'v4', 'v5', 'v6'])
const STATS = new Set(['all', 'passing_yards', 'rushing_yards', 'receiving_yards', 'receptions'])

let memo: { mtimeMs: number; picks: TrackerPick[] } | null = null

/** Test hook. */
export function __clearTrackerMemo(): void { memo = null }

async function loadPicks(): Promise<TrackerPick[]> {
  try {
    const st = await fs.stat(TRACKER_PATH)
    if (memo && memo.mtimeMs === st.mtimeMs) return memo.picks
    const raw = JSON.parse(await fs.readFile(TRACKER_PATH, 'utf-8'))
    const picks = raw && typeof raw.picks === 'object' ? (Object.values(raw.picks) as TrackerPick[]) : []
    memo = { mtimeMs: st.mtimeMs, picks }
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
  const version = sp.get('version') ?? 'v3'
  if (!VERSIONS.has(version)) return NextResponse.json({ error: 'BAD_VERSION', message: 'version must be v3, v4, v5 or v6' }, { status: 400 })
  const scope = (sp.get('scope') ?? 'season') as TrackerFilter['scope']
  if (!['week', 'season', 'all'].includes(scope)) return NextResponse.json({ error: 'BAD_SCOPE', message: 'scope must be week, season or all' }, { status: 400 })
  const pool = (sp.get('pool') ?? 'playable') as TrackerFilter['pool']
  if (!['playable', 'headline', 'all'].includes(pool)) return NextResponse.json({ error: 'BAD_POOL', message: 'pool must be playable, headline or all' }, { status: 400 })
  const stat = sp.get('stat') ?? 'all'
  if (!STATS.has(stat)) return NextResponse.json({ error: 'BAD_STAT', message: 'unsupported stat' }, { status: 400 })
  const side = (sp.get('side') ?? 'all') as TrackerFilter['side']
  if (!['all', 'over', 'under'].includes(side ?? '')) return NextResponse.json({ error: 'BAD_SIDE', message: 'side must be all, over or under' }, { status: 400 })
  const stake = Number(sp.get('stake') ?? 100)
  if (!Number.isFinite(stake) || stake <= 0 || stake > 100000) return NextResponse.json({ error: 'BAD_STAKE', message: 'stake must be between 0 and 100000' }, { status: 400 })
  const offset = Math.max(0, Math.floor(Number(sp.get('offset') ?? 0)) || 0)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(sp.get('limit') ?? 50)) || 50))

  const all = await loadPicks()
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
  return NextResponse.json({
    simulation: true,
    filter: { ...filter, stake },
    summary,
    history: { total: sorted.length, offset, rows: sorted.slice(offset, offset + limit) },
    meta: {
      trackingStart,
      versions: Array.from(new Set(all.map((p) => p.modelVersion))).sort(),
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
      },
    },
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
  const args = ['prop-model-tracker.py', action, '--game', key]
  if (action === 'lock') {
    const week = Number(body?.week)
    if (Number.isInteger(week) && week >= 1 && week <= 23) args.push('--week', String(week))
    const eventId = String(body?.eventId ?? '')
    if (/^\d{1,12}$/.test(eventId)) args.push('--event-id', eventId)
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
    memo = null
    return NextResponse.json({ ok: true, results: result.results ?? [] })
  } catch (err: any) {
    console.error('[prop-tracker] failed:', String(err?.stderr || err?.message || err).slice(-1500))
    return NextResponse.json({ error: 'TRACKER_FAILED', message: 'Tracker update failed' }, { status: 500 })
  }
}
