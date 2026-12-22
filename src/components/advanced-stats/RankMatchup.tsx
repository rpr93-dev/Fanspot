'use client'

import Link from 'next/link'
import { ErrorState } from '@/components/feedback'
import type { AdvancedSport, TeamRankingRow, TeamRankingsResponse } from '@/lib/advanced-stats/types'
import { rowByEspnAbbr, throughText } from '@/lib/advanced-stats/view'
import { DataNotices, RankPill, SourceNote, useAdvancedStats } from './shared'

/** What both sides share, in words that fit either: [offense key, defense key, label]. */
const ROWS: Record<AdvancedSport, [string, string, string][]> = {
  NFL: [['points', 'points', 'Points'], ['passingYards', 'passingYards', 'Passing yards'], ['rushingYards', 'rushingYards', 'Rushing yards']],
  NBA: [['offRating', 'defRating', 'Points per 100 possessions']],
}

/** Upcoming game: each offense's rank next to the rank of the defense it faces. `away`/`home`: ESPN abbreviations. */
export function RankMatchup({ sport, away, home }: { sport: AdvancedSport; away: string; home: string }) {
  const { data, error, recheckFailed, retry } = useAdvancedStats<TeamRankingsResponse>(`/api/team-rankings?sport=${sport.toLowerCase()}`)
  const a = data && rowByEspnAbbr(data.teams, away)
  const h = data && rowByEspnAbbr(data.teams, home)
  if (data && (!a || !h)) return null
  return (
    <section className="fs-panel p-5 sm:p-6" aria-labelledby="rank-matchup">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h3 id="rank-matchup" className="fs-title text-xl">Offense against defense</h3>
        <Link href={`/${sport.toLowerCase()}/team-rankings`} className="text-sm font-semibold underline underline-offset-2">See all team rankings</Link>
      </div>
      {error ? (
        <div className="mt-3"><ErrorState message="Couldn't load the team ranks." onRetry={retry} /></div>
      ) : !data || !a || !h ? (
        <div className="fs-skeleton h-36 mt-3" aria-hidden="true" />
      ) : (
        <>
          <p className="fs-meta mt-1">League ranks, 1 to {data.teams.length}. First is the best offense or the best defense. {throughText(data, 'regular season')}.</p>
          <div className="mt-3 empty:hidden"><DataNotices data={data} recheckFailed={recheckFailed} onRetry={retry} /></div>
          <div className="grid gap-6 sm:grid-cols-2 mt-4">
            <Side data={data} attack={a} defend={h} />
            <Side data={data} attack={h} defend={a} />
          </div>
          <SourceNote data={data} className="mt-4" />
        </>
      )}
    </section>
  )
}

function Side({ data, attack, defend }: { data: TeamRankingsResponse; attack: TeamRankingRow; defend: TeamRankingRow }) {
  const head = 'text-right fs-meta font-medium pb-1.5 pl-3'
  return (
    <table className="w-full text-sm">
      <caption className="text-left font-semibold pb-2">When the {attack.name} have the ball</caption>
      <thead>
        <tr className="align-bottom">
          <th scope="col" className="text-left fs-meta font-medium pb-1.5">Rank in</th>
          <th scope="col" className={head}>{attack.abbreviation} offense</th>
          <th scope="col" className={head}>{defend.abbreviation} defense</th>
        </tr>
      </thead>
      <tbody>
        {ROWS[data.sport].map(([offKey, defKey, label]) => {
          const off = data.metrics.offense.find((m) => m.key === offKey)
          const def = data.metrics.defense.find((m) => m.key === defKey)
          if (!off || !def) return null
          return (
            <tr key={offKey}>
              <th scope="row" className="text-left font-normal text-fs-muted-2 border-t border-fs-line py-2">{label}</th>
              <td className="text-right border-t border-fs-line py-2 pl-3"><RankPill value={attack.offense[offKey]} metric={off} of={data.teams.length} /></td>
              <td className="text-right border-t border-fs-line py-2 pl-3"><RankPill value={defend.defense[defKey]} metric={def} of={data.teams.length} /></td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
