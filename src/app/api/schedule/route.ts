import { NextResponse } from 'next/server'
import { espnSportMap } from '@/lib/providers/espn'
import { getCached, setCached, isFresh } from '@/lib/cache/cacheService'
import { scheduleTtlFor } from '@/lib/cache/ttl'
import { invalidParam, isKnownEspnSport, isValidSeason, isValidDateRange, isValidTeam } from '@/lib/api-validation'
import { espnFetch } from '@/lib/espn-fetch'

/** Carries the upstream status through fetchOrCache so error responses stay uncached and exact. */
class EspnStatusError extends Error {
  status: number
  constructor(status: number) {
    super(`ESPN API error ${status}`)
    this.status = status
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sport = searchParams.get('sport')
  const team = searchParams.get('team')
  const season = searchParams.get('season')
  const source = searchParams.get('source')
  const dates = searchParams.get('dates')
  const seasonType = searchParams.get('seasontype')

  if (!sport || !team) {
    return NextResponse.json({ error: 'Missing sport or team' }, { status: 400 })
  }
  if (!isKnownEspnSport(sport)) {
    return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  }
  if (!isValidTeam(team)) {
    return invalidParam('team must be a 2-4 character team abbreviation')
  }
  if (season && !isValidSeason(season)) {
    return invalidParam('season must be a 4-digit year')
  }
  if (seasonType && !/^[1-3]$/.test(seasonType)) {
    return invalidParam('seasontype must be 1, 2 or 3')
  }
  if (dates && !isValidDateRange(dates)) {
    return invalidParam('dates must be YYYYMM or YYYYMMDD, optionally as a start-end range')
  }

  const espnPath = espnSportMap[sport.toUpperCase()]
  if (!espnPath) {
    return NextResponse.json({ error: 'Invalid sport' }, { status: 400 })
  }

  let url: string
  if (source === 'scoreboard') {
    url = `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/scoreboard`
    // ESPN stops at 100 events without a limit; an NBA month has about 200.
    const params = new URLSearchParams({ limit: '500' })
    if (dates) params.set('dates', dates)
    url += `?${params}`
  } else {
    url = `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/teams/${encodeURIComponent(team.toUpperCase())}/schedule`
    const params = new URLSearchParams()
    if (season) params.set('season', season)
    if (seasonType) params.set('seasontype', seasonType)
    if (params.size) url += `?${params}`
  }

  try {
    // Route-level cache: the client schedule poll re-runs the full ESPN fan-out
    // (up to 6 of these proxy calls, ~2 MB JSON) from every open tab every
    // 300s (F1); failures stay uncached so the next poll retries.
    // The TTL follows the game clock (scheduleTtlFor): a flat 6h TTL drops
    // live games from the dashboard — a feed cached pre-kickoff still marks
    // the game `pre`, and once its date passes it matches neither the future
    // list nor the live list, so the game vanishes until the cache expires.
    const key = `schedule:${sport.toUpperCase()}:${team.toUpperCase()}:${season ?? ''}:${source ?? ''}:${dates ?? ''}:${seasonType ?? ''}`
    const peek = getCached<any>(key)
    if (peek && isFresh(peek.ts, scheduleTtlFor(peek.data?.events))) {
      return NextResponse.json(peek.data, { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } })
    }
    const res = await espnFetch(url, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) {
      throw new EspnStatusError(res.status)
    }
    const data = await res.json()
    if (source === 'scoreboard' && Array.isArray(data?.events)) {
      // Callers only read this team's games; a whole month is several MB.
      data.events = data.events.filter((e: any) =>
        e?.competitions?.[0]?.competitors?.some((c: any) => c?.team?.abbreviation?.toUpperCase() === team.toUpperCase()))
    }
    setCached(key, data)
    return NextResponse.json(data, { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } })
  } catch (err) {
    if (err instanceof EspnStatusError) {
      console.error(`[schedule] ESPN upstream error for ${sport}/${team}: ${err.status}`)
      return NextResponse.json({ error: 'ESPN_ERROR', message: `ESPN API error ${err.status}` }, { status: err.status })
    }
    console.error('[schedule] request failed:', err)
    return NextResponse.json({ error: 'SCHEDULE_UNAVAILABLE', message: 'Unable to load schedule' }, { status: 500 })
  }
}
