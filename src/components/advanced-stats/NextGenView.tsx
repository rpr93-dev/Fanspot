'use client'

import { useMemo } from 'react'
import Link from 'next/link'
import { EmptyState, ErrorState, SkeletonRows } from '@/components/feedback'
import { PlayerHeadshot } from '@/components/PlayerHeadshot'
import type { AdvancedSport, NextGenLeagueResponse } from '@/lib/advanced-stats/types'
import { defaultDir, formatStat, sortByValue, throughText, weekLabel, type SortDir } from '@/lib/advanced-stats/view'
import { AdvancedHeader, DataNotices, MetricGuide, MetricLine, SelectField, SortButton, SourceNote, mainMetric, TableFrame, sentence, useAdvancedStats, useQueryState } from './shared'

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** League table of one tracking category. Every choice lives in the URL. */
export function NextGenView({ sport, seasons }: { sport: AdvancedSport; seasons: { value: string; label: string }[] }) {
  const slug = sport.toLowerCase()
  const [params, setParams] = useQueryState()
  const season = params.get('season')
  const week = params.get('week')
  const search = params.get('q') ?? ''
  const team = params.get('team') ?? ''
  const showAll = params.get('players') === 'all'

  const query = new URLSearchParams({ sport: slug })
  for (const k of ['category', 'season', 'week']) if (params.get(k)) query.set(k, params.get(k)!)
  const { data, error, recheckFailed, busy, retry } = useAdvancedStats<NextGenLeagueResponse>(`/api/next-gen-stats?${query}`)

  // Opens on the first ranked stat, not on one that only describes style.
  const metric = data?.metrics.find((m) => m.key === params.get('sort')) ?? (data && mainMetric(data.metrics))
  const dirParam = params.get('dir')
  const dir: SortDir = dirParam === 'asc' || dirParam === 'desc' ? dirParam : defaultDir(metric?.better ?? null)

  const teams = useMemo(
    () => [...new Map((data?.players ?? []).flatMap((p) => (p.teamId ? [[p.teamId, p.teamAbbr ?? p.teamId]] : [])))]
      .map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    [data],
  )
  const rows = useMemo(() => {
    if (!data || !metric) return []
    const wanted = fold(search.trim())
    const shown = data.players.filter((p) =>
      (showAll || p.qualified) && (!team || p.teamId === team) && (!wanted || fold(p.name).includes(wanted)))
    return sortByValue(shown, (p) => p.stats[metric.key], dir)
  }, [data, metric, dir, search, team, showAll])

  const sortOn = (key: string) => {
    const next = data?.metrics.find((m) => m.key === key)
    if (!next) return
    const best = defaultDir(next.better)
    const nextDir = key === metric?.key && dir === best ? (best === 'asc' ? 'desc' : 'asc') : best
    setParams({ sort: key, dir: nextDir === best ? null : nextDir })
  }

  const unqualified = data ? data.players.filter((p) => !p.qualified).length : 0
  const title = data?.categories.find((c) => c.key === data.category)?.label ?? ''
  const period = data && (data.week != null
    ? `${data.seasonLabel} season, ${weekLabel(data.week, data.weeks.find((w) => w.week === data.week)?.seasonType ?? 'REG', data.season).replace('Week', 'week')} only`
    : throughText(data))

  return (
    <>
      <AdvancedHeader sport={sport} title="Next Gen Stats">
        {sport === 'NFL'
          ? 'Player tracking from chips in the pads and the ball: how open receivers get, how long passers hold it, and what each run should have gained.'
          : 'Advanced ratings and player tracking: who covers the most ground, attacks off the dribble, creates shots and protects the rim.'}
        {sport === 'NFL' ? ' Yards, touchdowns' : ' Points, rebounds'} and other box-score leaders are under{' '}
        <Link href={`/${slug}#leaders`} className="underline underline-offset-2 hover:text-fs-text">stat leaders</Link>.
      </AdvancedHeader>

      <div className="grid gap-4">
        {data && (
          <div role="group" aria-label="Category" className="flex gap-2 fs-scroll-x -mx-4 px-4 py-1 sm:mx-0 sm:px-0 sm:flex-wrap">
            {data.categories.map((c) => {
              const active = c.key === (params.get('category') ?? data.categories[0].key)
              return (
                <button key={c.key} type="button" aria-pressed={active} className={`fs-chip shrink-0 !text-sm ${active ? 'fs-chip-active' : ''}`}
                  onClick={() => setParams({ category: c.key, sort: null, dir: null })}>
                  {c.label}
                </button>
              )
            })}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:items-end">
          <SelectField label="Season" className="sm:w-32" value={season ?? String(data?.season ?? seasons[0].value)} options={seasons}
            onChange={(v) => setParams({ season: v, week: null })} />
          {sport === 'NFL' && (
            <SelectField label="Week" className="sm:w-52" value={week ?? ''} onChange={(v) => setParams({ week: v })}
              options={[{ value: '', label: 'Season to date' }, ...weekOptions(data, week)]} />
          )}
          <SelectField label="Team" className="sm:w-32" value={team} onChange={(v) => setParams({ team: v })}
            options={[{ value: '', label: 'All teams' }, ...teams, ...(team && !teams.some((t) => t.value === team) ? [{ value: team, label: team.split('_')[0].toUpperCase() }] : [])]} />
          {data && metric && (
            <SelectField label="Sort by" className="lg:hidden sm:w-56" value={metric.key} onChange={(v) => setParams({ sort: v, dir: null })}
              options={data.metrics.map((m) => ({ value: m.key, label: m.label }))} />
          )}
          <label className="grid gap-1 col-span-2 sm:w-64">
            <span className="fs-meta">Player name</span>
            <input type="search" className="fs-input !text-sm" value={search} placeholder="Search this table" onChange={(e) => setParams({ q: e.target.value }, 'replace')} />
          </label>
          {unqualified > 0 && (
            <label className="col-span-2 flex items-center gap-2 text-sm py-2 cursor-pointer">
              <input type="checkbox" className="w-4 h-4 accent-[var(--accent)]" checked={showAll} onChange={(e) => setParams({ players: e.target.checked ? 'all' : null })} />
              Include {unqualified} players below the minimum
            </label>
          )}
        </div>

        {error ? (
          <div className="grid gap-3 justify-items-center">
            <div className="w-full">
              {error.status === 404 || error.status === 400
                ? <EmptyState title={sentence(error.message)} />
                : <ErrorState message={sentence(error.message)} onRetry={retry} />}
            </div>
            {(error.status === 404 || error.status === 400) && (
              <button type="button" className="fs-btn" onClick={() => setParams({ category: null, season: null, week: null, sort: null, dir: null })}>Show the current season</button>
            )}
          </div>
        ) : !data || !metric ? (
          <div aria-busy="true"><span role="status" className="sr-only">Loading Next Gen Stats</span><SkeletonRows count={10} height="h-12" /></div>
        ) : (
          <>
            <DataNotices data={data} askedSeason={season != null} recheckFailed={recheckFailed} onRetry={retry} />
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
              <h2 className="fs-title text-xl">{title}</h2>
              <p className="fs-meta">{period}. <span role="status">{rows.length} {rows.length === 1 ? 'player' : 'players'}.</span></p>
            </div>
            <MetricLine metric={metric} />
            {rows.length === 0 ? (
              <EmptyState title="No players match these filters." hint="Clear the name or pick another team." />
            ) : (
              <TableFrame label={`${title} table`} busy={busy} scrollTo={metric.key}>
                <table className="w-full text-sm border-separate border-spacing-0">
                  <thead>
                    <tr>
                      <th scope="col" className="sticky left-0 top-0 z-20 bg-fs-panel-2 text-left fs-meta font-medium px-3 py-2.5 border-b border-fs-line-strong">Player</th>
                      {data.metrics.map((m) => (
                        <th key={m.key} data-col={m.key} scope="col" aria-sort={m.key === metric.key ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
                          className="sticky top-0 z-10 bg-fs-panel-2 fs-meta px-3 py-2.5 border-b border-fs-line-strong whitespace-nowrap">
                          <SortButton active={m.key === metric.key} dir={dir} onClick={() => sortOn(m.key)} title={`${m.label}. ${m.description}`}>
                            <abbr title={m.label} className="no-underline">{m.short}</abbr>
                          </SortButton>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((p) => (
                      <tr key={p.sourceId} className="group">
                        <th scope="row" className="sticky left-0 z-[1] bg-fs-panel group-hover:bg-fs-panel-2 text-left font-normal px-3 py-2 border-b border-fs-line w-40 min-w-40 max-w-40 sm:w-60 sm:min-w-60 sm:max-w-60">
                          <span className="flex items-center gap-2.5">
                            <span className="hidden sm:block shrink-0"><PlayerHeadshot sport={sport} athleteId={p.espnId} name={p.name} size={32} /></span>
                            <span className="min-w-0">
                              {p.espnId
                                ? <Link href={`/${slug}/player/${p.espnId}`} className="font-semibold hover:underline underline-offset-2">{p.name}</Link>
                                : <span className="font-semibold">{p.name}</span>}
                              <span className="block fs-meta">{[p.teamAbbr, p.position].filter(Boolean).join(', ') || 'No team listed'}</span>
                            </span>
                          </span>
                        </th>
                        {data.metrics.map((m) => (
                          <td key={m.key} className={`text-right tabular-nums px-3 py-2 border-b border-fs-line group-hover:bg-fs-panel-2 align-top ${m.key === metric.key ? 'font-bold bg-[color-mix(in_srgb,var(--accent)_12%,var(--color-fs-panel))]' : ''}`}>
                            {formatStat(p.stats[m.key], m)}
                            {p.ranks[m.key] != null && <span className="block fs-meta font-normal"><span className="sr-only">rank </span>#{p.ranks[m.key]}</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableFrame>
            )}
            <p className="fs-meta max-w-[80ch]">
              {data.qualification}. #1 is the best end of a stat, so the lowest number leads where lower is better. Stats without a # describe style and aren&apos;t ranked.
            </p>

            <MetricGuide title={`What the ${title.toLowerCase()} stats mean`} metrics={data.metrics} columns="sm:grid-cols-2 xl:grid-cols-3" className="mt-2" />
            <SourceNote data={data} />
          </>
        )}
      </div>
    </>
  )
}

/** Weeks of the loaded season, plus the one in the URL while (or if) it isn't among them. */
function weekOptions(data: NextGenLeagueResponse | null, week: string | null) {
  const options = (data?.weeks ?? []).map((w) => ({ value: String(w.week), label: weekLabel(w.week, w.seasonType, data!.season) })).reverse()
  return week && !options.some((o) => o.value === week) ? [{ value: week, label: `Week ${week}` }, ...options] : options
}
