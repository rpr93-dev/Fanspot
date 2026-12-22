'use client'

import Link from 'next/link'
import { ErrorState } from '@/components/feedback'
import type { AdvancedSport, TeamRankingsResponse, TeamUnit } from '@/lib/advanced-stats/types'
import { formatStat, throughText } from '@/lib/advanced-stats/view'
import { DataNotices, RankPill, SourceNote, useAdvancedStats } from './shared'

const NFL_KEYS = ['points', 'totalYards', 'passingYards', 'rushingYards', 'turnovers']
const TITLES: Record<TeamUnit, string> = { offense: 'Offense', defense: 'Defense', overall: 'Overall' }

/** Team page: this team's offense and defense ranks. */
export function TeamRankBlock({ sport, teamId }: { sport: AdvancedSport; teamId: string }) {
  const slug = sport.toLowerCase()
  const { data, error, recheckFailed, retry } = useAdvancedStats<TeamRankingsResponse>(`/api/team-rankings?sport=${slug}`)
  const team = data?.teams.find((t) => t.teamId === teamId)
  if (data && !team) return null
  return (
    <section aria-labelledby="team-ranks" className="fs-panel p-4 sm:p-6 mt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 id="team-ranks" className="fs-title text-xl">Offense and defense ranks</h2>
        <Link href={`/${slug}/team-rankings`} className="text-sm font-semibold underline underline-offset-2">See all team rankings</Link>
      </div>
      {error ? (
        <div className="mt-4"><ErrorState message="Couldn't load the team ranks." onRetry={retry} /></div>
      ) : !data || !team ? (
        <div className="fs-skeleton h-44 mt-4" aria-hidden="true" />
      ) : (
        <>
          <p className="fs-meta mt-1">{throughText(data, 'regular season')}, {team.games} games played. First of {data.teams.length} is best on both sides.</p>
          <div className="mt-3 empty:hidden"><DataNotices data={data} recheckFailed={recheckFailed} onRetry={retry} /></div>
          <div className={`grid gap-x-10 gap-y-5 mt-4 ${sport === 'NFL' ? 'md:grid-cols-2' : 'md:grid-cols-3'}`}>
            {(['offense', 'defense', 'overall'] as const).map((unit) => {
              const metrics = data.metrics[unit].filter((m) => sport === 'NBA' || NFL_KEYS.includes(m.key))
              if (!metrics.length) return null
              return (
                <div key={unit}>
                  <h3 className="font-semibold">{TITLES[unit]}</h3>
                  <dl className="mt-1.5">
                    {metrics.map((m) => (
                      <div key={m.key} className="flex items-center gap-3 py-1.5 border-b border-fs-line last:border-0" title={m.description}>
                        <dt className="flex-1 min-w-0 text-sm text-fs-muted-2">{m.label}{m.key === 'pace' ? ' (1 is fastest)' : ''}</dt>
                        <dd className="flex items-center gap-3 tabular-nums">
                          {formatStat(team[unit][m.key]?.value, m)}
                          <span className="sr-only">, rank</span>
                          <RankPill value={team[unit][m.key]} metric={m} of={data.teams.length} />
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )
            })}
          </div>
          <SourceNote data={data} className="mt-4" />
        </>
      )}
    </section>
  )
}
