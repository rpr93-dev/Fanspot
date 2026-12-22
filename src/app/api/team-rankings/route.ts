import { advancedStatsRoute } from '@/lib/advanced-stats/http'
import { nbaTeamRankings } from '@/lib/advanced-stats/nba'
import { nflTeamRankings } from '@/lib/advanced-stats/nfl-teams'

/**
 * GET /api/team-rankings?sport=nfl|nba&season=2026
 *   Offence and defence of every team with league ranks, regular season.
 */
export async function GET(request: Request) {
  return advancedStatsRoute(request, 'team-rankings', (sport) => (sport === 'NFL' ? nflTeamRankings : nbaTeamRankings))
}
