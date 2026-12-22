'use client'

import { useState } from 'react'
import Link from 'next/link'
import { ErrorState } from '@/components/feedback'
import type { AdvancedSport, MetricDef, NextGenPlayerCategory, NextGenPlayerResponse } from '@/lib/advanced-stats/types'
import { formatStat, throughText, weekLabel } from '@/lib/advanced-stats/view'
import { DataNotices, MetricList, SelectField, SourceNote, explains, mainMetric, niceTicks, useAdvancedStats, useWidth } from './shared'

const MAIN_CATEGORY: Record<string, string> = { QB: 'passing', RB: 'rushing', FB: 'rushing', WR: 'receiving', TE: 'receiving' }

/**
 * Player page: tracking data, kept apart from the box-score stats. Renders
 * nothing until it knows there is something, as most linemen and defenders have none.
 */
export function PlayerNextGen({ sport, playerId }: { sport: AdvancedSport; playerId: string }) {
  const slug = sport.toLowerCase()
  const { data, error, recheckFailed, retry } = useAdvancedStats<NextGenPlayerResponse>(
    `/api/next-gen-stats/player?sport=${slug}&playerId=${encodeURIComponent(playerId)}`)
  const [picked, setPicked] = useState<string | null>(null)
  const [trendKey, setTrendKey] = useState<string | null>(null)

  if (error && error.status !== 404 && error.status !== 400) {
    return (
      <section aria-labelledby="player-ngs">
        <h2 id="player-ngs" className="fs-title text-xl mb-4">Next Gen Stats</h2>
        <ErrorState message="Couldn't load the tracking data." onRetry={retry} />
      </section>
    )
  }
  if (!data?.player || data.categories.length === 0) return null

  const main = MAIN_CATEGORY[data.player.position ?? '']
  const category = data.categories.find((c) => c.category === (picked ?? main)) ?? data.categories[0]
  const trend = category.metrics.find((m) => m.key === trendKey) ?? mainMetric(category.metrics)!
  const { season } = category

  return (
    <section aria-labelledby="player-ngs" className="fs-panel p-5 sm:p-6" style={{ '--tint-border': 'color-mix(in srgb, var(--accent) 45%, transparent)' } as React.CSSProperties}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 id="player-ngs" className="fs-title text-xl">Next Gen Stats</h2>
        <Link href={`/${slug}/next-gen-stats?category=${category.category}`} className="text-sm font-semibold underline underline-offset-2">Compare all players</Link>
      </div>
      <p className="fs-meta mt-1">{sport === 'NFL' ? 'Player tracking' : 'Advanced ratings and tracking'}, separate from the box-score stats on this page. {throughText(data)}.</p>
      <div className="mt-3 empty:hidden"><DataNotices data={data} recheckFailed={recheckFailed} onRetry={retry} /></div>

      {data.categories.length > 1 && (
        <div role="group" aria-label="Tracking category" className="flex flex-wrap gap-2 mt-4">
          {data.categories.map((c) => (
            <button key={c.category} type="button" aria-pressed={c === category} className={`fs-chip ${c === category ? 'fs-chip-active' : ''}`} onClick={() => setPicked(c.category)}>{c.label}</button>
          ))}
        </div>
      )}

      {season ? (
        <table className="w-full text-sm mt-4">
          <caption className="sr-only">{category.label}, season to date</caption>
          <thead>
            <tr>
              <th scope="col" className="text-left fs-meta font-medium pb-1.5">{category.label}</th>
              <th scope="col" className="text-right fs-meta font-medium pb-1.5 pl-3">Season</th>
              <th scope="col" className="text-right fs-meta font-medium pb-1.5 pl-3 whitespace-nowrap">Rank of {category.rankedPlayers}</th>
            </tr>
          </thead>
          <tbody>
            {category.metrics.map((m) => (
              <tr key={m.key} title={m.description}>
                <th scope="row" className="text-left font-normal text-fs-muted-2 border-t border-fs-line py-1.5">{m.label}</th>
                <td className="text-right font-semibold tabular-nums whitespace-nowrap border-t border-fs-line py-1.5 pl-3">{formatStat(season.stats[m.key], m, true)}</td>
                <td className="text-right tabular-nums border-t border-fs-line py-1.5 pl-3">{season.ranks[m.key] ?? <span className="text-fs-muted-2">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="text-sm text-fs-muted-2 mt-4">Too few plays to qualify for season numbers. The single weeks he qualified in are below.</p>
      )}
      {season && !season.qualified && <p className="fs-meta mt-2">Below the minimum games or minutes, so he isn&apos;t ranked.</p>}
      <p className="fs-meta mt-2">First is the best end of a stat. A dash means it isn&apos;t ranked.</p>
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer fs-meta hover:text-fs-text">What these stats mean</summary>
        <MetricList metrics={category.metrics} className="mt-3 sm:grid-cols-2" />
      </details>

      {category.weekly.length > 0 && (
        <div className="mt-6">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h3 className="fs-title text-lg">Week by week</h3>
            <SelectField label="Stat" className="w-56 max-w-full" value={trend.key} onChange={setTrendKey} options={category.metrics.map((m) => ({ value: m.key, label: m.label }))} />
          </div>
          {explains(trend) && <p className="fs-meta mt-2">{trend.description}</p>}
          <WeekTrend weekly={category.weekly} metric={trend} season={data.season} />
        </div>
      )}
      <SourceNote data={data} className="mt-5" />
    </section>
  )
}

const PAD = { top: 16, right: 16, bottom: 28, left: 44 }
const HEIGHT = 210

/** One metric by week. The line breaks over weeks he didn't play or qualify. */
function WeekTrend({ weekly, metric, season }: { weekly: NextGenPlayerCategory['weekly']; metric: MetricDef; season: number }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [activeWeek, setActiveWeek] = useState<number | null>(null)
  const points = weekly.flatMap((w) => (w.stats[metric.key] == null ? [] : [{ ...w, value: w.stats[metric.key]! }]))

  const values = points.map((p) => p.value)
  const isCount = metric.unit === 'count'
  const ticks = values.length ? niceTicks(isCount ? Math.min(0, ...values) : Math.min(...values), Math.max(...values), 3) : [0, 1]
  const [lo, hi] = [ticks[0], ticks[ticks.length - 1]]
  const first = weekly[0].week
  const last = Math.max(weekly[weekly.length - 1].week, first + 1)
  const x = (week: number) => PAD.left + ((week - first) / (last - first)) * (width - PAD.left - PAD.right)
  const y = (v: number) => HEIGHT - PAD.bottom - ((v - lo) / (hi - lo || 1)) * (HEIGHT - PAD.top - PAD.bottom)
  const path = points.map((p, i) => `${i > 0 && points[i - 1].week === p.week - 1 ? 'L' : 'M'}${x(p.week)} ${y(p.value)}`).join('')
  const every = (last - first) * 26 > width - PAD.left - PAD.right ? 2 : 1
  const active = points.find((p) => p.week === activeWeek)
  const text = { fill: 'var(--color-fs-muted-2)', fontSize: 12 }

  const pick = (e: React.PointerEvent<SVGSVGElement>) => {
    const at = e.clientX - e.currentTarget.getBoundingClientRect().left
    setActiveWeek(points.reduce((a, b) => (Math.abs(x(b.week) - at) < Math.abs(x(a.week) - at) ? b : a)).week)
  }

  if (points.length === 0) return <p className="text-sm text-fs-muted-2 mt-3">No weekly numbers for this stat.</p>
  return (
    <>
      <div ref={ref} className="relative mt-3" style={{ height: HEIGHT }}>
        {width > 0 && (
          <svg width={width} height={HEIGHT} role="img" aria-label={`${metric.label} by week. The numbers are listed below the chart.`}
            className="block touch-pan-y" onPointerMove={pick} onPointerDown={pick} onPointerLeave={() => setActiveWeek(null)}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} stroke={t === 0 && lo < 0 ? 'var(--color-fs-muted-2)' : 'var(--color-fs-line)'} />
                <text {...text} x={PAD.left - 8} y={y(t) + 4} textAnchor="end">{formatStat(t, { ...metric, decimals: ticks.every(Number.isInteger) ? 0 : Math.max(1, metric.decimals) })}</text>
              </g>
            ))}
            {Array.from({ length: last - first + 1 }, (_, i) => first + i).filter((w) => (w - first) % every === 0).map((w) => (
              <text key={w} {...text} x={x(w)} y={HEIGHT - 8} textAnchor="middle">{w}</text>
            ))}
            {active && <line x1={x(active.week)} x2={x(active.week)} y1={PAD.top} y2={HEIGHT - PAD.bottom} stroke="var(--color-fs-line-strong)" />}
            <path d={path} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {points.map((p) => (
              <circle key={p.week} cx={x(p.week)} cy={y(p.value)} r={p === active ? 6 : 4} fill="var(--accent)" stroke="var(--color-fs-panel)" strokeWidth={2} />
            ))}
          </svg>
        )}
        {active && (
          <div aria-hidden="true" className="absolute z-10 pointer-events-none fs-panel-2 shadow-xl px-3 py-1.5 text-sm whitespace-nowrap -translate-x-1/2"
            style={{ left: Math.min(Math.max(x(active.week), 70), width - 70), top: y(active.value) > 70 ? y(active.value) - 62 : y(active.value) + 14 }}>
            <b>{formatStat(active.value, metric, true)}</b>
            <span className="block fs-meta">{weekLabel(active.week, active.seasonType, season)}</span>
          </div>
        )}
      </div>
      <p className="fs-meta text-center">Week. Gaps are weeks he didn&apos;t play or had too few plays.</p>
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer fs-meta hover:text-fs-text">Show the weekly numbers</summary>
        <table className="w-full mt-2">
          <thead><tr><th scope="col" className="text-left fs-meta font-medium">Week</th><th scope="col" className="text-right fs-meta font-medium">{metric.label}</th></tr></thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.week}>
                <th scope="row" className="text-left font-normal border-t border-fs-line py-1">{weekLabel(p.week, p.seasonType, season)}</th>
                <td className="text-right tabular-nums border-t border-fs-line py-1">{formatStat(p.value, metric, true)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  )
}
