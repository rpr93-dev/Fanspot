'use client'

import { useMemo } from 'react'
import Link from 'next/link'
import { EmptyState, ErrorState, SkeletonRows } from '@/components/feedback'
import type { AdvancedSport, MetricDef, TeamRankingsResponse, TeamUnit } from '@/lib/advanced-stats/types'
import { formatStat, isJudged, missingLabels, sortByValue, throughText, type SortDir } from '@/lib/advanced-stats/view'
import { teamLogoCrest } from '@/lib/teamLogo'
import { RankScatter } from './RankScatter'
import { AdvancedHeader, DataNotices, MetricGuide, MetricLine, RankPill, SelectField, SortButton, SourceNote, TableFrame, sentence, useAdvancedStats, useQueryState } from './shared'

interface Column { id: string; unit: TeamUnit; metric: MetricDef }

/** Offense and defense of every team, ranked. Every choice lives in the URL. */
export function TeamRankingsView({ sport, seasons }: { sport: AdvancedSport; seasons: { value: string; label: string }[] }) {
  const slug = sport.toLowerCase()
  const [params, setParams] = useQueryState()
  const season = params.get('season')
  const { data, error, recheckFailed, busy, retry } = useAdvancedStats<TeamRankingsResponse>(
    `/api/team-rankings?sport=${slug}${season ? `&season=${encodeURIComponent(season)}` : ''}`)

  // The NBA has one number per side: one table holds both.
  const split = sport === 'NFL'
  const view: TeamUnit = params.get('view') === 'defense' ? 'defense' : 'offense'
  const columns = useMemo<Column[]>(() => {
    if (!data) return []
    const units: TeamUnit[] = split ? [view] : ['offense', 'defense', 'overall']
    return units.flatMap((unit) => data.metrics[unit].map((metric) => ({ id: metric.key, unit, metric })))
  }, [data, split, view])

  const column = columns.find((c) => c.id === params.get('sort')) ?? columns[0]
  const reversed = params.get('dir') === 'worst'
  const rows = useMemo(() => {
    if (!data || !column) return []
    return sortByValue(data.teams, (t) => t[column.unit][column.metric.key]?.rank, reversed ? 'desc' : 'asc')
  }, [data, column, reversed])

  // Rank 1 sits on top by default, whatever the direction of the values.
  const valueDir: SortDir = (column?.metric.better === 'low') !== reversed ? 'asc' : 'desc'
  const sortOn = (id: string) => setParams({ sort: id, dir: id === column?.id && !reversed ? 'worst' : null })

  // The same stat on both sides of the ball, falling back to the first while its source loads.
  const pair = useMemo(() => {
    if (!data) return null
    const hasValues = (o: MetricDef, d: MetricDef) => data.teams.some((t) => t.offense[o.key]?.value != null && t.defense[d.key]?.value != null)
    const find = (key: string | undefined) => {
      const o = data.metrics.offense.find((m) => m.key === key)
      const d = data.metrics.defense.find((m) => m.key === key)
      return o && d && hasValues(o, d) ? { offense: o, defense: d } : null
    }
    if (split) return find(column?.id) ?? find('points')
    const [offense] = data.metrics.offense
    const [defense] = data.metrics.defense
    return offense && defense ? { offense, defense } : null
  }, [data, split, column])

  return (
    <>
      <AdvancedHeader sport={sport} title="team rankings">
        {sport === 'NFL'
          ? 'Where all 32 teams rank with the ball and without it. First is best on both sides, so the top defense allows the least and takes the ball away the most.'
          : 'Where all 30 teams rank at each end, per 100 possessions. First is best on both sides, so the top defense allows the fewest points.'}
      </AdvancedHeader>

      <div className="grid gap-4">
        <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
          {split && (
            <div role="group" aria-label="Side of the ball" className="flex gap-1">
              {(['offense', 'defense'] as const).map((u) => (
                <button key={u} type="button" aria-pressed={view === u} className={`fs-tab ${view === u ? 'fs-tab-active' : ''}`} onClick={() => setParams({ view: u === 'offense' ? null : u })}>
                  {u === 'offense' ? 'Offense' : 'Defense'}
                </button>
              ))}
            </div>
          )}
          <SelectField label="Season" className="w-32" value={season ?? String(data?.season ?? seasons[0].value)} options={seasons} onChange={(v) => setParams({ season: v })} />
          {column && (
            <SelectField label="Rank by" className="w-52 lg:hidden" value={column.id} options={columns.map((c) => ({ value: c.id, label: c.metric.label }))} onChange={(v) => setParams({ sort: v, dir: null })} />
          )}
        </div>

        {error ? (
          <>
            {error.status === 404 || error.status === 400
              ? <EmptyState title={sentence(error.message)} />
              : <ErrorState message={sentence(error.message)} onRetry={retry} />}
            {(error.status === 404 || error.status === 400) && (
              <button type="button" className="fs-btn justify-self-center" onClick={() => setParams({ season: null })}>Show the current season</button>
            )}
          </>
        ) : !data || !column ? (
          <div aria-busy="true"><span role="status" className="sr-only">Loading team rankings</span><SkeletonRows count={12} height="h-12" /></div>
        ) : (
          <>
            <DataNotices data={data} askedSeason={season != null} recheckFailed={recheckFailed} onRetry={retry}
              missing={data.complete ? [] : missingLabels(data.teams, columns)} />
            <div>
              <p className="fs-meta">{throughText(data, 'regular season')}.</p>
              <div className="mt-1.5"><MetricLine metric={column.metric} /></div>
            </div>

            <div className="grid gap-6 items-start lg:grid-cols-2">
              <div className={`min-w-0 grid gap-3 ${split ? 'lg:col-span-2' : ''}`}>
                <TableFrame label={`${split ? (view === 'offense' ? 'Offense' : 'Defense') : 'Team'} rankings table`} busy={busy} scrollTo={column.id}>
                  <table className="w-full text-sm border-separate border-spacing-0">
                    <thead>
                      <tr>
                        <th scope="col" className="sticky left-0 top-0 z-20 bg-fs-panel-2 text-left align-bottom fs-meta font-medium px-3 py-2.5 border-b border-fs-line-strong">Team</th>
                        <th scope="col" className="sticky top-0 z-10 bg-fs-panel-2 text-right align-bottom fs-meta font-medium px-2 py-2.5 border-b border-fs-line-strong">Games</th>
                        {columns.map((c) => (
                          <th key={c.id} data-col={c.id} scope="col" aria-sort={c.id === column.id ? (valueDir === 'asc' ? 'ascending' : 'descending') : undefined}
                            className="sticky top-0 z-10 bg-fs-panel-2 align-bottom fs-meta px-2 py-2.5 border-b border-fs-line-strong min-w-[5.4rem]">
                            <SortButton active={c.id === column.id} dir={valueDir} onClick={() => sortOn(c.id)} title={c.metric.description}>{c.metric.label}</SortButton>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((t) => (
                        <tr key={t.teamId} className="group">
                          <th scope="row" className="sticky left-0 z-[1] bg-fs-panel group-hover:bg-fs-panel-2 text-left font-normal px-3 py-2 border-b border-fs-line sm:w-56 sm:min-w-56">
                            <Link href={`/${slug}/${t.teamId}`} className="flex items-center gap-2 sm:gap-2.5 font-semibold hover:underline underline-offset-2">
                              <img src={teamLogoCrest(sport, t.teamId, t.abbreviation).replace('/500/', '/500-dark/')} alt="" width={26} height={26} loading="lazy" className="w-[26px] h-[26px] object-contain shrink-0" />
                              <span aria-hidden="true" className="sm:hidden">{t.abbreviation}</span>
                              <span className="sr-only sm:not-sr-only">{t.name}</span>
                            </Link>
                          </th>
                          <td className="text-right tabular-nums px-2 py-2 border-b border-fs-line text-fs-muted-2 group-hover:bg-fs-panel-2">{t.games}</td>
                          {columns.map((c) => {
                            const v = t[c.unit][c.metric.key]
                            return (
                              <td key={c.id} className={`text-right tabular-nums px-2 py-2 border-b border-fs-line group-hover:bg-fs-panel-2 ${c.id === column.id ? 'bg-[color-mix(in_srgb,var(--accent)_12%,var(--color-fs-panel))]' : ''}`}>
                                <RankPill value={v} metric={c.metric} of={data.teams.length} />
                                {v?.value != null && <span className="block fs-meta mt-0.5">{formatStat(v.value, c.metric)}</span>}
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableFrame>
                <p className="fs-meta">
                  Each cell shows the rank, then the number behind it. Teal is near the top of the league, coral near the bottom; T marks a tie.
                  {columns.some((c) => !isJudged(c.metric)) ? ' Pace has no color: first is only the fastest.' : ''}
                </p>
              </div>
              {pair && <RankScatter key={sport} sport={sport} teams={data.teams} offense={pair.offense} defense={pair.defense} />}
              <MetricGuide title={split ? `What the ${view} stats mean` : 'What these stats mean'} metrics={columns.map((c) => ({ ...c.metric, short: c.metric.label }))}
                columns={split ? 'sm:grid-cols-2' : 'sm:grid-cols-2 xl:grid-cols-4'} className={split ? '' : 'lg:col-span-2'} />
            </div>
            <SourceNote data={data} />
          </>
        )}
      </div>
    </>
  )
}
