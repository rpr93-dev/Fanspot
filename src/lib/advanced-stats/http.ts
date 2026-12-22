import { NextResponse } from 'next/server'
import { invalidParam, isValidSeason } from '@/lib/api-validation'
import { NoDataError } from './dataset'
import { advancedSport } from './enabled'
import { currentSeason, FIRST_SEASON, withSeason } from './meta'
import type { AdvancedMeta, AdvancedSport } from './types'

/** Shared `sport` and `season` handling, caching headers and error bodies of the three routes. */
export async function advancedStatsRoute<T extends AdvancedMeta>(
  request: Request,
  name: string,
  handle: (sport: AdvancedSport, params: URLSearchParams) => ((season: number) => Promise<T>) | NextResponse,
): Promise<NextResponse> {
  const { searchParams } = new URL(request.url)
  const sport = searchParams.get('sport')?.toUpperCase()
  if (sport !== 'NFL' && sport !== 'NBA') return invalidParam('sport must be nfl or nba')
  if (!advancedSport(sport)) {
    return NextResponse.json({ error: 'NOT_ENABLED', message: `${sport} advanced stats are turned off` }, { status: 404 })
  }

  const seasonParam = searchParams.get('season')
  const season = seasonParam == null ? null : Number(seasonParam)
  if (season != null && (!isValidSeason(seasonParam) || season < FIRST_SEASON[sport] || season > currentSeason(sport))) {
    return invalidParam(`season must be a year from ${FIRST_SEASON[sport]} to ${currentSeason(sport)}`)
  }
  const build = handle(sport, searchParams)
  if (build instanceof NextResponse) return build

  try {
    const body = await withSeason(sport, season, build)
    const settled = !body.stale && body.sources.every((s) => s.status === 'ok')
    return NextResponse.json(body, {
      headers: { 'Cache-Control': settled ? 'public, s-maxage=600, stale-while-revalidate=3600' : 'no-store' },
    })
  } catch (err) {
    if (err instanceof NoDataError) return NextResponse.json({ error: 'NO_DATA', message: err.message }, { status: 404 })
    console.error(`[${name}] request failed:`, err instanceof Error ? err.message : err)
    return NextResponse.json(
      { error: 'ADVANCED_STATS_UNAVAILABLE', message: 'These stats are unavailable right now' }, { status: 503 },
    )
  }
}
