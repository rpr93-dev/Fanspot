import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { NextGenView } from '@/components/advanced-stats/NextGenView'
import { advancedSport, seasonOptions } from '@/lib/advanced-stats/enabled'

export const dynamic = 'force-dynamic'

type Params = { params: Promise<{ sport: string }> }

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const sport = advancedSport((await params).sport)
  if (!sport) return { title: 'Page not found - Fanspot' }
  return {
    title: `${sport} Next Gen Stats - Fanspot`,
    description: sport === 'NFL'
      ? 'NFL player tracking: separation, time to throw, completion and rush yards over expected, by season and week.'
      : 'NBA player tracking and advanced ratings: speed, drives, touches, shot types and rim defense.',
  }
}

/** NFL always, NBA only with NBA_STATS_ENABLED; every other league 404s. */
export default async function NextGenStatsPage({ params }: Params) {
  const sport = advancedSport((await params).sport)
  if (!sport) notFound()
  return (
    <div className="min-h-screen fs-page">
      <div className="fs-shell px-4 sm:px-6 py-6 sm:py-10">
        <NextGenView sport={sport} seasons={seasonOptions(sport)} />
      </div>
    </div>
  )
}
