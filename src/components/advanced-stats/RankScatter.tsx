'use client'

import { useState } from 'react'
import type { AdvancedSport, MetricDef, TeamRankingRow } from '@/lib/advanced-stats/types'
import { formatStat, rankText } from '@/lib/advanced-stats/view'
import { teamLogoCrest } from '@/lib/teamLogo'
import { niceTicks, useWidth } from './shared'

const PAD = { top: 12, right: 14, bottom: 46, left: 50 }
const MARK = 24

/**
 * One stat on both sides of the ball. Axes are turned so better is always
 * right (offense) and up (defense). The table beside it holds the same numbers.
 */
export function RankScatter({ sport, teams, offense, defense }: {
  sport: AdvancedSport
  teams: TeamRankingRow[]
  offense: MetricDef
  defense: MetricDef
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [activeId, setActiveId] = useState<string | null>(null)
  const height = Math.round(Math.min(Math.max(width * 0.9, 300), 520))

  const points = teams.flatMap((team) => {
    const x = team.offense[offense.key]
    const y = team.defense[defense.key]
    return x?.value == null || y?.value == null ? [] : [{ team, x, y, xv: x.value, yv: y.value }]
  })
  const axis = (values: number[], m: MetricDef, from: number, to: number) => {
    const [min, max] = [Math.min(...values), Math.max(...values)]
    const pad = (max - min || 1) * 0.04
    const [lo, hi] = [min - pad, max + pad]
    const ticks = niceTicks(lo, hi).filter((t) => t >= lo && t <= hi)
    const [start, end] = m.better === 'low' ? [hi, lo] : [lo, hi]
    return { ticks, mean: values.reduce((a, b) => a + b, 0) / values.length, at: (v: number) => from + ((v - start) / (end - start)) * (to - from) }
  }
  const ready = width > 0 && points.length > 1
  const x = ready ? axis(points.map((p) => p.xv), offense, PAD.left + MARK / 2, width - PAD.right - MARK / 2) : null
  const y = ready ? axis(points.map((p) => p.yv), defense, height - PAD.bottom - MARK / 2, PAD.top + MARK / 2) : null
  const active = points.find((p) => p.team.teamId === activeId)

  const pick = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!x || !y) return
    const box = e.currentTarget.getBoundingClientRect()
    const dist = (p: (typeof points)[number]) => Math.hypot(x.at(p.xv) - (e.clientX - box.left), y.at(p.yv) - (e.clientY - box.top))
    const nearest = points.reduce((a, b) => (dist(b) < dist(a) ? b : a))
    setActiveId(dist(nearest) < 40 ? nearest.team.teamId : null)
  }

  const text = { fill: 'var(--color-fs-muted-2)', fontSize: 12 }
  return (
    <figure className="fs-panel p-4 sm:p-5 min-w-0">
      <figcaption>
        <h2 className="fs-title text-lg">Offense against defense</h2>
        <p className="fs-meta mt-1">Further right is a better offense, higher up a better defense. Dashed lines mark the league average.</p>
      </figcaption>
      <div ref={ref} className="relative mt-3" style={{ minHeight: height }}>
        {x && y && (
          <svg width={width} height={height} role="img" aria-label={`Every team by ${offense.label} and ${defense.label}. The rankings table lists the same numbers.`}
            className="block touch-pan-y" onPointerMove={pick} onPointerDown={pick} onPointerLeave={() => setActiveId(null)}>
            {x.ticks.map((t) => (
              <g key={t}>
                <line x1={x.at(t)} x2={x.at(t)} y1={PAD.top} y2={height - PAD.bottom} stroke="var(--color-fs-line)" />
                <text {...text} x={x.at(t)} y={height - PAD.bottom + 17} textAnchor="middle">{formatTick(t, offense, x.ticks)}</text>
              </g>
            ))}
            {y.ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={width - PAD.right} y1={y.at(t)} y2={y.at(t)} stroke="var(--color-fs-line)" />
                <text {...text} x={PAD.left - 7} y={y.at(t) + 4} textAnchor="end">{formatTick(t, defense, y.ticks)}</text>
              </g>
            ))}
            <g stroke="var(--color-fs-muted-2)" strokeWidth={1.5} strokeDasharray="6 4">
              <line x1={x.at(x.mean)} x2={x.at(x.mean)} y1={PAD.top} y2={height - PAD.bottom} />
              <line x1={PAD.left} x2={width - PAD.right} y1={y.at(y.mean)} y2={y.at(y.mean)} />
            </g>
            <text {...text} x={(PAD.left + width - PAD.right) / 2} y={height - 8} textAnchor="middle">{offense.label}</text>
            <text {...text} textAnchor="middle" transform={`translate(12 ${(PAD.top + height - PAD.bottom) / 2}) rotate(-90)`}>{defense.label}</text>
            {[...points].sort((a, b) => Number(a.team.teamId === activeId) - Number(b.team.teamId === activeId)).map((p) => {
              const on = p.team.teamId === activeId
              const size = on ? MARK + 10 : MARK
              return (
                <image key={p.team.teamId} href={teamLogoCrest(sport, p.team.teamId, p.team.abbreviation).replace('/500/', '/500-dark/')}
                  x={x.at(p.xv) - size / 2} y={y.at(p.yv) - size / 2} width={size} height={size} opacity={active && !on ? 0.35 : 1} />
              )
            })}
          </svg>
        )}
        {active && x && y && (
          <div aria-hidden="true" className="absolute z-10 pointer-events-none fs-panel-2 shadow-xl px-3 py-2 text-sm w-64"
            style={{ left: Math.min(Math.max(x.at(active.xv) - 128, 0), width - 256), ...(y.at(active.yv) > height / 2 ? { bottom: height - y.at(active.yv) + 24 } : { top: y.at(active.yv) + 24 }) }}>
            <p className="font-bold">{active.team.name}</p>
            {([[offense, active.x], [defense, active.y]] as const).map(([m, v]) => (
              <p key={m.label} className="fs-meta mt-1"><b className="text-fs-text">{formatStat(v.value, m, true)}</b> {m.label.toLowerCase().replace(/^epa/, 'EPA')}, <span className="whitespace-nowrap">rank {rankText(v)}</span></p>
            ))}
          </div>
        )}
      </div>
    </figure>
  )
}

/** Axis numbers need only the decimals that tell neighbours apart. */
function formatTick(t: number, m: MetricDef, ticks: number[]): string {
  const step = ticks[1] - ticks[0]
  const decimals = step >= 1 ? (Number.isInteger(step) ? 0 : 1) : Math.min(3, Math.ceil(-Math.log10(step) + 0.31))
  return formatStat(t, { ...m, decimals: Number.isInteger(t * 10 ** decimals) ? decimals : decimals + 1 })
}
