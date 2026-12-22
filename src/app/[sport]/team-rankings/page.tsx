import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { TeamRankingsView } from '@/components/advanced-stats/TeamRankingsView'
import { advancedSport, seasonOptions } from '@/lib/advanced-stats/enabled'

export const dynamic = 'force-dynamic'

type Params = { params: Promise<{ sport: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const sport = advancedSport((await params).sport)
  if (!sport) return { title: 'Page not found - Fanspot' }
  return {
    title: `${sport} Team Rankings - Fanspot`,
    description: `Every ${sport} team ranked on offense and defense.`,
  }
}

/** NFL always, NBA only with NBA_STATS_ENABLED; every other league 404s. */
export default async function TeamRankingsPage({ params }: Params) {
  const sport = advancedSport((await params).sport)
  if (!sport) notFound()
  return (
    <div className="min-h-screen fs-page">
      <div className="fs-shell px-4 sm:px-6 py-6 sm:py-10">
        <TeamRankingsView sport={sport} seasons={seasonOptions(sport)} />
      </div>
    </div>
  )
}
