import { invalidParam } from '@/lib/api-validation'
import { advancedStatsRoute } from '@/lib/advanced-stats/http'
import { nbaTrackingPlayer } from '@/lib/advanced-stats/nba'
import { nflNgsPlayer } from '@/lib/advanced-stats/nfl-ngs'

/**
 * GET /api/next-gen-stats/player?sport=nfl&playerId=4430807&season=2026
 *   Every tracking category of one player, by ESPN athlete id, with NFL weeks.
 *   `player: null` (200) means he has no tracking data for the season.
 */
export async function GET(request: Request) {
  return advancedStatsRoute(request, 'next-gen-stats/player', (sport, params) => {
    const playerId = params.get('playerId') ?? ''
    if (!/^\d{1,12}$/.test(playerId)) return invalidParam('playerId must be a numeric ESPN athlete id')
    return (season) => (sport === 'NFL' ? nflNgsPlayer(playerId, season) : nbaTrackingPlayer(playerId, season))
  })
}
