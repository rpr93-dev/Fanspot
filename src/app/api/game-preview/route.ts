import { NextResponse } from 'next/server'
import { espnSportMap } from '@/lib/providers/espn'
import { getCached, setCachedChecked, isFresh } from '@/lib/cache/cacheService'
import { invalidParam, isKnownEspnSport, isValidEventId } from '@/lib/api-validation'
import { espnFetch } from '@/lib/espn-fetch'
import { parseGamePreview } from '@/lib/gamePreview'

const TTL_MS = 5 * 60_000

/** GET /api/game-preview?sport=NBA&eventId=… — pregame preview for the Tonight desk. */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const eventId = searchParams.get('eventId')
  const sportParam = searchParams.get('sport') ?? ''
  if (!eventId || !isValidEventId(eventId)) return invalidParam('eventId must be numeric')
  if (!isKnownEspnSport(sportParam)) return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  const sport = sportParam.toUpperCase()
  const espnPath = espnSportMap[sport]
  if (!espnPath) return invalidParam('sport must be one of NFL, NBA, NHL, MLB')

  const key = `game-preview:${sport}:${eventId}`
  const peek = getCached<any>(key)
  if (peek && isFresh(peek.ts, TTL_MS)) {
    return NextResponse.json(peek.data, { headers: { 'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300' } })
  }
  try {
    const res = await espnFetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/summary?event=${encodeURIComponent(eventId)}`,
      { signal: AbortSignal.timeout(10000) },
    )
    if (!res.ok) {
      if (res.status === 404) return NextResponse.json({ error: 'GAME_NOT_FOUND', message: 'Game not found' }, { status: 404 })
      throw new Error(`ESPN summary error ${res.status}`)
    }
    const payload = { preview: parseGamePreview(await res.json()) }
    setCachedChecked(key, payload)
    return NextResponse.json(payload, { headers: { 'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300' } })
  } catch (err) {
    console.error('[game-preview] request failed:', err)
    return NextResponse.json({ error: 'PREVIEW_UNAVAILABLE', message: 'Unable to load the game preview' }, { status: 500 })
  }
}
