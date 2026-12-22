import { invalidParam } from '@/lib/api-validation'
import { advancedStatsRoute } from '@/lib/advanced-stats/http'
import { NBA_CATEGORIES, nbaTrackingLeague } from '@/lib/advanced-stats/nba'
import { NFL_NGS_CATEGORIES, nflNgsLeague } from '@/lib/advanced-stats/nfl-ngs'

/**
 * GET /api/next-gen-stats?sport=nfl&category=receiving&season=2026&week=15
 *   One player-tracking table: season to date, or one NFL week.
 */
export async function GET(request: Request) {
  return advancedStatsRoute(request, 'next-gen-stats', (sport, params) => {
    const wanted = params.get('category')
    const weekParam = params.get('week')
    if (sport === 'NBA') {
      const category = NBA_CATEGORIES.find((c) => c === (wanted ?? 'advanced'))
      if (!category) return invalidParam(`category must be one of ${NBA_CATEGORIES.join(', ')}`)
      if (weekParam != null) return invalidParam('week is only available for nfl')
      return (season) => nbaTrackingLeague(category, season)
    }
    const category = NFL_NGS_CATEGORIES.find((c) => c === (wanted ?? 'passing'))
    if (!category) return invalidParam(`category must be one of ${NFL_NGS_CATEGORIES.join(', ')}`)
    const week = weekParam == null ? null : Number(weekParam)
    if (week != null && (!/^\d{1,2}$/.test(weekParam!) || week < 1 || week > 22)) {
      return invalidParam('week must be a number from 1 to 22')
    }
    return (season) => nflNgsLeague(category, season, week)
  })
}
