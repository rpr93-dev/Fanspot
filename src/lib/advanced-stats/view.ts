import { getEspnAbbr } from '@/lib/providers/espn'
import type { AdvancedMeta, Better, MetricDef, RankedValue, StatUnit, TeamRankingRow, TeamUnit } from './types'

/** Client-safe display rules shared by the Next Gen Stats and rankings views. */

export type SortDir = 'asc' | 'desc'

/** Metrics that read as a difference, so a gain gets its plus sign. */
const SIGNED = new Set(['cpoe', 'ryoe', 'ryoePerAttempt', 'yacOverExpected', 'airYardsToSticks', 'netRating', 'epaPerPlay'])
const SUFFIX: Partial<Record<StatUnit, string>> = { pct: '%', yards: ' yd', seconds: ' s', minutes: ' min', mph: ' mph', miles: ' mi' }

export function formatStat(value: number | null | undefined, m: Pick<MetricDef, 'key' | 'unit' | 'decimals'>, withUnit = false): string {
  if (value == null) return '–'
  const size = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: m.decimals, maximumFractionDigits: m.decimals })
  const isZero = !/[1-9]/.test(size)
  const sign = isZero ? '' : value < 0 ? '−' : SIGNED.has(m.key) ? '+' : ''
  const unit = !withUnit ? '' : m.key === 'cpoe' ? ' pts' : SUFFIX[m.unit] ?? ''
  return `${sign}${size}${unit}`
}

/** "T-3" for a shared rank; null when there is none. */
export function rankText(r: Pick<RankedValue, 'rank' | 'tied'> | null | undefined): string | null {
  return r?.rank == null ? null : r.tied ? `T-${r.rank}` : String(r.rank)
}

/** Best first; largest first for metrics without a best end. */
export const defaultDir = (better: Better): SortDir => (better === 'low' ? 'asc' : 'desc')

/** Sorts by value, missing values last in both directions, then by name. */
export function sortByValue<T extends { name: string }>(rows: T[], value: (row: T) => number | null | undefined, dir: SortDir): T[] {
  return [...rows].sort((a, b) => {
    const x = value(a)
    const y = value(b)
    if (x == null || y == null) return Number(x == null) - Number(y == null) || a.name.localeCompare(b.name)
    return (dir === 'asc' ? x - y : y - x) || a.name.localeCompare(b.name)
  })
}

/** Pace ranks 1st for fastest, which is neither good nor bad. */
export const isJudged = (m: Pick<MetricDef, 'key' | 'better'>) => m.better != null && m.key !== 'pace'

/** 1 = top of the league, -1 = bottom, 0 = middle or not a judgement. */
export function rankTone(rank: number | null | undefined, of: number, m: Pick<MetricDef, 'key' | 'better'>): number {
  if (rank == null || of < 2 || !isJudged(m)) return 0
  return 1 - (2 * (rank - 1)) / (of - 1)
}

const POST_ROUNDS = ['wild card', 'divisional round', 'conference championship', 'Super Bowl']

export function weekLabel(week: number, seasonType: 'REG' | 'POST', season: number): string {
  const lastRegular = season >= 2021 ? 18 : 17
  const round = seasonType === 'POST' ? POST_ROUNDS[week - lastRegular - 1] : null
  return `Week ${week}${seasonType === 'POST' ? ` (${round ?? 'playoffs'})` : ''}`
}

/** "2026 season, through week 15" / "2026-27 season, games through Dec 21, 2026". */
export function throughText(d: Pick<AdvancedMeta, 'seasonLabel' | 'throughWeek' | 'throughDate'>, what = 'season'): string {
  const season = `${d.seasonLabel} ${what}`
  if (d.throughWeek != null) return `${season}, through week ${d.throughWeek}`
  if (!d.throughDate) return season
  const day = new Date(`${d.throughDate}T00:00:00Z`)
    .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  return `${season}, games through ${day}`
}

/** Rankings row for a team named by its ESPN abbreviation, as scoreboards do. */
export function rowByEspnAbbr(teams: TeamRankingRow[], abbr: string): TeamRankingRow | undefined {
  return teams.find((t) => getEspnAbbr(t.teamId, t.abbreviation) === abbr) ?? teams.find((t) => t.abbreviation === abbr)
}

/** Labels of the metrics no team has a value for (their source is loading or down). */
export function missingLabels(teams: TeamRankingRow[], columns: { unit: TeamUnit; metric: MetricDef }[]): string[] {
  return columns
    .filter(({ unit, metric }) => teams.every((t) => t[unit][metric.key]?.value == null))
    .map(({ metric }) => metric.label)
}
