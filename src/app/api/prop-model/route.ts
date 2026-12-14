import { NextResponse } from 'next/server'
import path from 'path'
import os from 'os'
import fs from 'fs/promises'
import { checkRateLimit } from '@/lib/rate-limit'
import {
  CACHE_DIR,
  PYTHON,
  eventDateToAsOf,
  isColdStartFailure,
  preferredDataSource,
  propModelSport,
  runModelCli,
  tunedWeightsPath,
  warmPropModel,
} from '@/lib/propModel'

/**
 * Runs the Python prop-projection model (prop-model/propmodel) on demand.
 *
 * POST /api/prop-model
 *   { targets: [{ player, stat, team, opponent }, ...],
 *     sport?: 'nfl' | 'nba',   // NBA runs the minutes-x-rate model
 *     lines?: { [team]: { total, spread, favorite } },
 *     eventDate?: "YYYYMMDD",
 *     kickoffUtc?: ISO string, // scheduled kickoff; V6 requires it
 *     modelVersion?: 'v6' | 'v3' }  // NFL only; default v6
 *
 * V6 is the standard NFL model (propmodel/v6): point-in-time features,
 * conformal quantiles, push-aware probabilities and EV selection. It models
 * passing/rushing/receiving yards, receptions, attempts, targets and carries.
 * It has no touchdown model, so touchdown targets are projected by the
 * retained V3 engine and labelled `model_version: 'v3'`. A batch may therefore
 * contain both versions; `projections` is the merged, per-row-labelled list.
 *
 * V6 needs `--as-of-ts` (a prediction timestamp) and a per-target kickoff.
 * The cutoff is `min(now, kickoff)` so a late page load can never admit the
 * target game's own stats (V6 only admits a game from kickoff + 4h).
 */

const STAT_LABELS: Record<string, { label: string; unit: string }> = {
  passing_yards: { label: 'Passing Yards', unit: 'yds' },
  rushing_yards: { label: 'Rushing Yards', unit: 'yds' },
  receiving_yards: { label: 'Receiving Yards', unit: 'yds' },
  receptions: { label: 'Receptions', unit: 'rec' },
  tds: { label: 'Touchdowns', unit: 'td' },
  passing_tds: { label: 'Passing Touchdowns', unit: 'td' },
  passing_attempts: { label: 'Pass Attempts', unit: 'att' },
  completions: { label: 'Completions', unit: 'cmp' },
  interceptions: { label: 'Interceptions', unit: 'int' },
  // NBA (propmodel/nba — minutes x rate model over ESPN box scores).
  points: { label: 'Points', unit: 'pts' },
  rebounds: { label: 'Rebounds', unit: 'reb' },
  assists: { label: 'Assists', unit: 'ast' },
  threes: { label: '3-Pointers Made', unit: '3pm' },
}

/** Stats with a frozen V6 model. Everything else uses the V3 fallback. */
const V6_STATS = new Set([
  'passing_yards', 'rushing_yards', 'receiving_yards', 'receptions',
  'passing_attempts', 'targets', 'carries',
])

const WARMING_MESSAGES: Record<string, string> = {
  nfl: 'The prop model is warming up — its first run downloads NFL data. Try again in a minute.',
  nba: 'The prop model is warming up — its first run downloads NBA box scores. Try again in a minute.',
}

/**
 * In-memory result cache: every game-hub view (both teams' panels, re-renders,
 * live polls re-running the same batch) posts the same targets, so share one
 * Python run per distinct batch instead of spawning a process per view.
 * Successes only — errors/warm-ups are never cached. Per server process.
 */
const RESULT_TTL_MS = 10 * 60 * 1000
const MAX_RESULT_ENTRIES = 100
interface ModelResultEntry {
  at: number
  projections: unknown[]
}
const resultCache = new Map<string, ModelResultEntry>()
/** Single-flight: concurrent identical POSTs share one in-progress CLI run. */
const resultInFlight = new Map<string, Promise<{ projections: unknown[] }>>()

/** Test hook — the route test suite clears this between cases. */
export function __clearPropModelCacheForTests(): void {
  resultCache.clear()
  resultInFlight.clear()
}

function resultCacheKey(parts: unknown): string {
  return JSON.stringify(parts)
}

function getFreshResult(key: string): ModelResultEntry | null {
  const hit = resultCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at >= RESULT_TTL_MS) {
    resultCache.delete(key)
    return null
  }
  // LRU bump so a hot game isn't evicted by one-off batches.
  resultCache.delete(key)
  resultCache.set(key, hit)
  return hit
}

function setResult(key: string, projections: unknown[]): void {
  resultCache.delete(key)
  resultCache.set(key, { at: Date.now(), projections })
  while (resultCache.size > MAX_RESULT_ENTRIES) {
    const oldest = resultCache.keys().next()
    if (oldest.done) break
    resultCache.delete(oldest.value)
  }
}

/** Normalize the effective CLI inputs so equivalent batches share a cache entry. */
function normalizeTargets(targets: any[]): { player: string; stat: string; team: string; opponent: string; prior?: number }[] {
  return targets
    .map((t) => ({
      player: String(t?.player ?? ''),
      stat: String(t?.stat ?? ''),
      team: String(t?.team ?? '').toUpperCase(),
      opponent: String(t?.opponent ?? '').toUpperCase(),
      ...(t?.prior != null && Number.isFinite(Number(t.prior)) ? { prior: Number(t.prior) } : {}),
    }))
    .sort((a, b) => `${a.player}|${a.stat}|${a.team}`.localeCompare(`${b.player}|${b.stat}|${b.team}`))
}

function normalizeLines(lines: unknown): Record<string, unknown> | null {
  if (!lines || typeof lines !== 'object' || Array.isArray(lines)) return null
  const entries = Object.entries(lines as Record<string, unknown>)
  if (!entries.length) return null
  return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)))
}

/** Map a V6 CLI row onto the panel's projection contract. */
function mapV6Row(r: any): Record<string, unknown> {
  const q = (r?.quantiles ?? {}) as Record<string, unknown>
  const qv = (k: string): number | null => (q[k] == null ? null : Number(q[k]))
  const point = r?.point ?? {}
  const market = r?.market ?? null
  // V7 is the standard pick (V6 distribution + market-anchored calibration);
  // the raw V6 selection stays alongside for comparison.
  const sel = r?.selection_v7 ?? r?.selection ?? null
  // V6 publishes no confidence scale. The badge is display emphasis derived
  // from the pick's playability/EV — never a separate model claim.
  const ev = sel?.ev ?? null
  const confidence = r?.refused_reason ? 'low' : sel?.playable ? (ev != null && ev >= 0.06 ? 'high' : 'medium') : 'low'
  return {
    player: r?.player,
    stat: r?.stat,
    stat_label: STAT_LABELS[r?.stat]?.label ?? r?.stat,
    unit: STAT_LABELS[r?.stat]?.unit ?? '',
    projection: point.median ?? qv('0.50'),
    baseline: r?.baselines?.weighted8 ?? null,
    low: qv('0.10'),
    high: qv('0.90'),
    p10: qv('0.10'),
    p25: qv('0.25'),
    p50: qv('0.50'),
    p75: qv('0.75'),
    p90: qv('0.90'),
    confidence,
    confidence_score: null,
    n_games: 0,
    effective_sample_size: null,
    opponent_factor: null,
    script_factor: null,
    role_factor: null,
    recent_form_factor: null,
    expected_volume: null,
    expected_volume_source: null,
    role: null,
    refused_reason: r?.refused_reason ?? null,
    note: null,
    warnings: null,
    last_updated: null,
    reliability: 0,
    pred_sd: point.pred_sd ?? null,
    model_version: 'v6',
    v6: {
      selection: sel,
      selection_v6: r?.selection ?? null,
      market,
      // With a V7 pick, p_over is the calibrated probability the pick was made on.
      p_over: r?.selection_v7?.p_cal_over ?? market?.p_model_over ?? null,
      quantiles: q,
      cutoff_policy: r?.cutoff_policy ?? null,
    },
  }
}

/** Stable key for matching a target to its projected row. */
function projectionKey(r: any): string {
  return `${r?.player ?? ''}|${r?.stat ?? ''}`
}

/** Map a V3 CLI row (touchdowns, plus the per-row fallback for refused V6 rows). */
function mapV3Row(r: any): Record<string, unknown> {
  return {
    player: r.player,
    stat: r.stat,
    stat_label: STAT_LABELS[r.stat]?.label ?? r.stat,
    unit: STAT_LABELS[r.stat]?.unit ?? '',
    projection: r.my_projection,
    baseline: r.baseline,
    low: r.low,
    high: r.high,
    p10: r.p10 ?? null,
    p25: r.p25 ?? null,
    p50: r.p50 ?? null,
    p75: r.p75 ?? null,
    p90: r.p90 ?? null,
    confidence: r.confidence,
    confidence_score: r.confidence_score ?? null,
    n_games: r.n_games,
    effective_sample_size: r.effective_sample_size ?? null,
    opponent_factor: r.opponent_factor,
    script_factor: r.script_factor,
    role_factor: r.role_factor ?? null,
    recent_form_factor: r.recent_form_factor ?? null,
    expected_volume: r.expected_volume ?? null,
    expected_volume_source: r.expected_volume_source ?? null,
    role: r.role ?? null,
    refused_reason: r.refused_reason,
    note: r.note ?? null,
    // The CLI historically emitted warnings as a JSON-encoded string;
    // normalize to an array (or null) so the panel can .join() safely.
    warnings: Array.isArray(r.warnings)
      ? r.warnings
      : typeof r.warnings === 'string' && r.warnings
        ? (() => { try { const p = JSON.parse(r.warnings); return Array.isArray(p) ? p : [r.warnings] } catch { return [r.warnings] } })()
        : null,
    last_updated: r.last_updated ?? null,
    reliability: r.reliability ?? 0,
    pred_sd: r.pred_sd ?? null,
    model_version: r.model_version ?? 'v3',
  }
}

export async function POST(request: Request) {
  const limited = checkRateLimit(request, 'prop-model')
  if (limited) return limited

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  // Anything unrecognized is NFL — the dashboard only ever sends nfl/nba.
  const sport = propModelSport(body?.sport)
  warmPropModel(sport)

  const targets = body?.targets
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 40) {
    return NextResponse.json(
      { error: 'targets must be a non-empty array of { player, stat, team, opponent } (max 40)' },
      { status: 400 },
    )
  }
  const asOf = eventDateToAsOf(body?.eventDate)

  // V6 needs the scheduled kickoff per target and a prediction timestamp.
  const kickoffRaw = typeof body?.kickoffUtc === 'string' ? body.kickoffUtc : null
  const kickoffMs = kickoffRaw ? Date.parse(kickoffRaw) : NaN
  const kickoffUtc = Number.isFinite(kickoffMs) ? new Date(kickoffMs).toISOString() : null
  const nowMs = Date.now()
  // Never let a late request read past kickoff: V6 only admits a game's stats
  // from kickoff + 4h, so clamping here keeps the projection pregame.
  const asOfTs = new Date(kickoffMs && kickoffMs < nowMs ? kickoffMs : nowMs).toISOString()

  try {
    await fs.access(PYTHON)
  } catch {
    return NextResponse.json(
      {
        error:
          'prop-model venv not set up. Run: cd prop-model && python -m venv .venv && .venv/Scripts/pip install -r requirements.txt',
      },
      { status: 503 },
    )
  }

  // Resolve every effective CLI input up front: the cache key must capture
  // exactly what changes the output (and nothing the server ignores).
  const dataSource = body?.dataSource === 'espn' || body?.dataSource === 'nflverse'
    ? body.dataSource as string
    : await preferredDataSource()
  if (body?.weightsJson !== undefined) {
    // Security: never let a client path the model's --weights-json flag —
    // the CLI reads whatever file it points at. Always use server-owned
    // tuned weights; a supplied value is ignored (logged once, audit trail).
    console.warn('[prop-model] ignoring client-supplied weightsJson; using server tuned weights')
  }
  const weightsPath = await tunedWeightsPath()
  const normLines = normalizeLines(body?.lines)
  // Optional timestamped pregame depth chart / availability feed. A client may
  // send an array of {player, team, position, role, status, effective, source};
  // the CLI drops rows effective after --as-of, so a pre-kickoff run can never
  // see post-kickoff news. Per-target role/status hints ride along in `targets`.
  const depthChart = Array.isArray(body?.depthChart) ? body.depthChart : null
  const preseason = !!body?.preseason

  // V6 is the standard. Fall back to V3 for the whole batch when the caller has
  // no kickoff (V6 cannot project without one) or explicitly asks for v3.
  const wantsV6 = sport === 'nfl' && body?.modelVersion !== 'v3' && kickoffUtc != null
  const v6Targets = wantsV6 ? targets.filter((t: any) => V6_STATS.has(String(t?.stat))) : []
  const v3Targets = targets.filter((t: any) => !v6Targets.includes(t))

  const cacheKey = resultCacheKey({
    targets: normalizeTargets(targets),
    sport, asOf, dataSource, weightsPath, lines: normLines, preseason,
    version: wantsV6 ? 'v6' : 'v3', kickoffUtc,
    depthChart: depthChart ? JSON.stringify(depthChart) : null,
  })

  // Set when the V6 run failed and its targets were re-run on V3, so the
  // panel gets labelled v3 rows instead of a dead 500.
  let v6Fallback: string | null = null

  const respond = (rows: unknown[], cached: boolean) => {
    return NextResponse.json({
      projections: rows,
      // The policy the run actually used (V6's point-in-time builder when it
      // ran); both values are tracker-verified.
      cutoffPolicy: wantsV6 && !v6Fallback ? 'v6-pit' : 'schedule-v2',
      source: 'prop-model',
      ...(v6Fallback ? { v6Fallback } : {}),
      ...(cached ? { cached: true } : {}),
    })
  }
  const cached = getFreshResult(cacheKey)
  if (cached) return respond(cached.projections, true)
  const inflight = resultInFlight.get(cacheKey)
  if (inflight) {
    try {
      const { projections } = await inflight
      return respond(projections, true)
    } catch {
      // The owner maps the failure to a response below; fall through and join
      // a fresh attempt rather than duplicating the error mapping here.
    }
  }

  const runOnce = async (): Promise<{ projections: any[] }> => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'propmodel-'))
    const v6Mapped: Record<string, unknown>[] = []
    const v6RefusedTargets: any[] = []
    const v6RefusedReasons = new Map<string, string>()
    try {
      if (v6Targets.length) {
        try {
          const batchPath = path.join(tmp, 'v6-batch.json')
          const outPath = path.join(tmp, 'v6-out.json')
          const withKickoff = v6Targets.map((t: any) => ({ ...t, kickoff_utc: kickoffUtc }))
          await fs.writeFile(batchPath, JSON.stringify(withKickoff))
          await runModelCli([
            '-m', 'propmodel.cli',
            '--input', batchPath,
            '--output', outPath,
            '--cache-dir', CACHE_DIR,
            '--model-version', 'v6',
            '--as-of-ts', asOfTs,
          ])
          const out = JSON.parse(await fs.readFile(outPath, 'utf-8'))
          for (const r of Array.isArray(out) ? out : []) {
            const mapped = mapV6Row(r)
            v6Mapped.push(mapped)
            if (mapped.projection == null) {
              const t = v6Targets.find((x: any) => x.player === r.player && x.stat === r.stat)
              if (t) v6RefusedTargets.push(t)
              v6RefusedReasons.set(projectionKey(mapped), String(mapped.refused_reason ?? 'V6 refused'))
            }
          }
        } catch (err: any) {
          // A V6 environment problem (missing nflreadpy, no frozen models, an
          // unreadable source) must not blank the whole prop board: re-run
          // those targets on V3, labelled v3, and say why in the response.
          const detail = (err?.stderr || err?.message || String(err)).toString().trim()
          v6Fallback = detail.slice(-300) || 'V6 run failed'
          v6Mapped.length = 0
          v6RefusedTargets.length = 0
          v6RefusedReasons.clear()
          console.error('[prop-model] V6 run failed; falling back to V3:', detail.slice(-2000))
        }
      }

      // V6 targets join the V3 run when V6 failed, so the panel still renders.
      // A per-row V6 refusal (thin history, name miss, missing source) also
      // gets one V3 attempt: V3 can project from an ESPN/position prior, so a
      // posted line never has to render as "n/a" while a usable model exists.
      const v3Run = v6Fallback ? v3Targets.concat(v6Targets) : v3Targets.concat(v6RefusedTargets)
      const v3FallbackKeys = new Set(v6RefusedTargets.map((t: any) => projectionKey(t)))
      const v3Rows: Record<string, unknown>[] = []
      if (v3Run.length) {
        const batchPath = path.join(tmp, 'v3-batch.json')
        const outPath = path.join(tmp, 'v3-out.json')
        await fs.writeFile(batchPath, JSON.stringify(v3Run))
        const args = [
          '-m', 'propmodel.cli',
          '--input', batchPath,
          '--output', outPath,
          '--cache-dir', CACHE_DIR,
          '--model-version', 'v3',
        ]
        if (sport === 'nba') {
          // The NBA runner reads ESPN box scores under cache/nba and ignores NFL
          // flags (--data-source, --weights-json take NFL ModelWeights).
          args.push('--sport', 'nba')
        } else {
          args.push('--data-source', dataSource)
          if (weightsPath) args.push('--weights-json', weightsPath)
        }
        if (asOf) args.push('--as-of', asOf)
        // V6 owns the depth chart now (it has no --depth-chart flag); V3 keeps
        // its timestamped role feed for the touchdown market.
        if (depthChart) {
          const depthPath = path.join(tmp, 'depth.json')
          await fs.writeFile(depthPath, JSON.stringify(depthChart))
          args.push('--depth-chart', depthPath)
        }
        if (preseason) args.push('--preseason')
        if (normLines) {
          const linesPath = path.join(tmp, 'lines.json')
          await fs.writeFile(linesPath, JSON.stringify(normLines))
          args.push('--lines-json', linesPath)
        }
        await runModelCli(args)
        const out = JSON.parse(await fs.readFile(outPath, 'utf-8'))
        for (const r of Array.isArray(out) ? out : []) {
          const row = mapV3Row(r)
          const key = projectionKey(row)
          if (v3FallbackKeys.has(key) && row.projection == null) {
            // V3 could not project this either: keep the V6 refusal row (it
            // carries the more specific reason) instead of adding a duplicate.
            continue
          }
          if (v3FallbackKeys.has(key)) {
            row.fallback_from = 'v6'
            row.v6_refused_reason = v6RefusedReasons.get(key) ?? null
            if (!row.note) row.note = 'V6 refused this market; projected with the V3 fallback.'
          }
          v3Rows.push(row)
        }
      }

      // Drop a refused V6 row only when V3 actually produced a number for the
      // same market; otherwise the V6 refusal remains as the visible row.
      const v3Filled = new Set(
        v3Rows.filter((r) => r.projection != null).map((r) => projectionKey(r)),
      )
      const keptV6 = v6Fallback
        ? []
        : v6Mapped.filter((r) => !(r.projection == null && v3Filled.has(projectionKey(r))))
      return { projections: keptV6.concat(v3Rows) }
    } finally {
      fs.rm(tmp, { recursive: true, force: true }).catch(() => {})
    }
  }

  const owned = runOnce()
  resultInFlight.set(cacheKey, owned)
  try {
    const { projections } = await owned
    setResult(cacheKey, projections)
    return respond(projections, false)
  } catch (err: any) {
    const detail = (err?.stderr || err?.message || String(err)).toString()
    console.error('[prop-model] run failed:', detail.slice(-2000))
    if (await isColdStartFailure(err, sport)) {
      // Cold start (empty cache → multi-MB download) or a stale data pull:
      // a friendly retry beats a Python traceback tail. The warm-up fetch has
      // been kicked off in the background; the next click usually succeeds.
      warmPropModel(sport)
      return NextResponse.json({ error: WARMING_MESSAGES[sport], warmingUp: true }, { status: 503 })
    }
    // Generic user-safe message; full detail already logged server-side.
    return NextResponse.json(
      { error: 'MODEL_RUN_FAILED', message: 'Prop model run failed' },
      { status: 500 },
    )
  } finally {
    resultInFlight.delete(cacheKey)
  }
}
