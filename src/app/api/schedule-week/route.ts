import { NextResponse } from 'next/server'
import { fetchNflWeekEvents, fetchCurrentNflWeek } from '@/lib/scheduleWeek'
import { NFL_WEEKS, nflWeekLabel } from '@/lib/season-types'

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sport = searchParams.get('sport')
  const weekParam = searchParams.get('week')
  const seasonParam = searchParams.get('season')

  if (!sport) {
    return NextResponse.json({ error: 'Missing sport' }, { status: 400 })
  }
  if (sport.toUpperCase() !== 'NFL') {
    return NextResponse.json({ error: 'Weekly schedule only supported for NFL' }, { status: 400 })
  }

  // Strict season parsing: parseInt('2026junk') === 2026 and parseInt('abc')
  // is NaN — both used to slip into the ESPN fetch unchecked.
  if (seasonParam && !/^\d{4}$/.test(seasonParam)) {
    return NextResponse.json({ error: 'Invalid season, expected YYYY' }, { status: 400 })
  }
  const current = await fetchCurrentNflWeek()
  const season = seasonParam ? parseInt(seasonParam, 10) : current.season
  let weekNum: number
  if (weekParam) {
    weekNum = parseInt(weekParam, 10)
    if (!/^\d{1,2}$/.test(weekParam) || weekNum < 1 || weekNum > NFL_WEEKS) {
      return NextResponse.json({ error: 'Invalid week for NFL' }, { status: 400 })
    }
  } else {
    weekNum = current.week
  }

  try {
    const events = await fetchNflWeekEvents(weekNum, season)
    return NextResponse.json({ week: weekNum, label: nflWeekLabel(weekNum), season, sport: 'NFL', events })
  } catch (err) {
    console.error('[schedule-week] request failed:', err)
    return NextResponse.json({ error: 'SCHEDULE_WEEK_UNAVAILABLE', message: 'Unable to load weekly schedule' }, { status: 500 })
  }
}
