import type { Better, MetricDef, RankedValue, StatValues } from './types'

const EPSILON = 1e-9

export const round4 = (n: number | null): number | null => (n == null ? null : Math.round(n * 1e4) / 1e4)

/**
 * Standard competition ranking (1, 2, 2, 4) on unrounded values. Missing
 * values get no rank and do not count.
 */
export function rankValues(values: (number | null)[], better: Better): RankedValue[] {
  const out = values.map((value): RankedValue => ({ value: round4(value), rank: null, tied: false }))
  if (better == null) return out
  const order = values.flatMap((v, i) => (v == null ? [] : [{ v, i }]))
    .sort((a, b) => (better === 'high' ? b.v - a.v : a.v - b.v))
  for (let start = 0, end; start < order.length; start = end) {
    end = start + 1
    while (end < order.length && Math.abs(order[end].v - order[start].v) <= EPSILON) end++
    for (const { i } of order.slice(start, end)) Object.assign(out[i], { rank: start + 1, tied: end - start > 1 })
  }
  return out
}

/** Ranks per metric for rows of stats, considering qualified rows only. */
export function rankPlayers(
  rows: { stats: StatValues; qualified: boolean }[],
  metrics: MetricDef[],
): Record<string, number | null>[] {
  const out: Record<string, number | null>[] = rows.map(() => ({}))
  for (const m of metrics) {
    if (!m.better) continue
    const ranked = rankValues(rows.map((r) => (r.qualified ? r.stats[m.key] : null)), m.better)
    ranked.forEach((r, i) => { out[i][m.key] = r.rank })
  }
  return out
}
