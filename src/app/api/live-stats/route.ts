import { NextResponse } from 'next/server'
import { isValidEventId, invalidParam } from '@/lib/api-validation'
import { liveSideStats } from '@/lib/scheduleWeek'
import { fetchGameSummary } from '@/lib/gameSummary'

/** Compact head-to-head team stat lines for a single game (live or final),
 *  derived from the ESPN summary boxscore the game page also reads. */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const eventId = searchParams.get('eventId')

  if (!eventId) {
    return NextResponse.json({ error: 'Missing eventId' }, { status: 400 })
  }
  if (!isValidEventId(eventId)) {
    return invalidParam('eventId must be numeric')
  }

  try {
    const data = await fetchGameSummary('football/nfl', eventId)
    if (!data) return NextResponse.json({ error: 'GAME_NOT_FOUND', message: 'Game not found' }, { status: 404 })

    const sides = liveSideStats(data?.boxscore)
    const status = data?.header?.competitions?.[0]?.status?.type ?? null
    return NextResponse.json({
      status: status
        ? {
            state: status.state,
            completed: status.completed,
            shortDetail: status.shortDetail,
            detail: status.detail,
          }
        : null,
      stats: sides,
    })
  } catch (err) {
    console.error('[live-stats] request failed:', err)
    return NextResponse.json({ error: 'LIVE_STATS_UNAVAILABLE', message: 'Unable to load live stats' }, { status: 500 })
  }
}
