import { NextResponse } from 'next/server'
import { espnSportMap } from '@/lib/providers/espn'
import { getCached, setCached, isFresh } from '@/lib/cache/cacheService'
import { TTL } from '@/lib/cache/ttl'
import { invalidParam, isKnownEspnSport, isValidEventId } from '@/lib/api-validation'
import { normalizeSportKey } from '@/lib/models'
import { normalizePlays } from '@/lib/plays'
import { fetchGameSummary } from '@/lib/gameSummary'

/**
 * Normalized play-by-play for a game. Empty list when the provider carries
 * no usable play data (pre-game, unsupported shape) — the client hides the
 * Plays tab. Finals are cached; live games share one short-held ESPN summary.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sportParam = searchParams.get('sport')
  const eventId = searchParams.get('eventId')

  if (!sportParam || !eventId) {
    return NextResponse.json({ error: 'MISSING_PARAM', message: 'Missing sport or eventId' }, { status: 400 })
  }
  if (!isKnownEspnSport(sportParam)) {
    return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  }
  if (!isValidEventId(eventId)) {
    return invalidParam('eventId must be numeric')
  }
  const sport = normalizeSportKey(sportParam)!
  const espnPath = espnSportMap[sport]

  const headers = { 'Cache-Control': 'public, s-maxage=5' }
  const key = `plays:${sport}:${eventId}`
  try {
    // Only finished games are kept here; live ones share the held summary.
    const peek = getCached<any>(key)
    if (peek && isFresh(peek.ts, TTL.BOX_SCORE)) return NextResponse.json(peek.data, { headers })

    const summary = await fetchGameSummary(espnPath, eventId)
    if (!summary) return NextResponse.json({ eventId, sport, plays: [], status: null })
    const statusType = summary?.header?.competitions?.[0]?.status?.type ?? null

    const plays = normalizePlays(sport, summary)
    const payload = {
      eventId,
      sport,
      plays,
      status: statusType
        ? { state: statusType.state, completed: statusType.completed, shortDetail: statusType.shortDetail }
        : null,
    }
    if (plays.length > 0 && statusType?.completed) setCached(key, payload)
    return NextResponse.json(payload, { headers })
  } catch (err) {
    console.error('[plays] request failed:', err)
    return NextResponse.json({ error: 'PLAYS_UNAVAILABLE', message: 'Unable to load play-by-play' }, { status: 500 })
  }
}
