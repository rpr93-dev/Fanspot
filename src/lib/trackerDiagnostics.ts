/**
 * Tracker diagnostics — the "Diagnostics" block of the simulated tracker panel.
 *
 * SIMULATION ONLY and read-only: computed from the same tracker store the
 * route already serves (tracker.json / tracker-nba.json.gz), never Postgres
 * and never the ledger. Client-safe (no Node imports).
 *
 * Per version, split into groups, one row per stat plus an "All" row:
 *  - Bets / eligible: settled PLAYABLE picks vs every priced pick the version
 *    recorded for a settled prop (playable or not; voids/unsettled out).
 *  - W-L-P, win % (pushes excluded), ROI per $1 (pushes in the denominator).
 *  - Game-clustered 95 % CI on ROI: cluster-robust (CR1) standard error of the
 *    ratio Σprofit/Σbets with one cluster per game (props in one game are
 *    correlated); suppressed below MIN_CI_GAMES games.
 *  - vs the no-model unders baseline (NFL `unders`, NBA `nba-unders`): the
 *    version's bet against the baseline record on the IDENTICAL prop (same
 *    game + player + stat + line, both playable and settled), ROI difference
 *    with a paired clustered CI. In the prospective group a bet is only
 *    matched to a baseline record that is itself prospective (verified, live,
 *    locked before kickoff) — a replayed historical-simulation record never
 *    enters a prospective comparison.
 *
 * Groups (never merged, never relabelled):
 *  - prospective: verified, kickoff after PROSPECTIVE_START, locked live
 *    before kickoff — the same rule as fanspot-postgres
 *    `tracker.prospective_picks` (period `prospective_2026_12_15`).
 *  - development: every other verified pick. 2026 to date was used to design
 *    and diagnose these models, so it is development-informed, not unseen.
 *  - one group per non-verified integrity (in-sample calibration/discovery
 *    window, pre-fix): shown for audit, excluded from verified totals.
 */

import { winProfit, type TrackerPick, type TrackerSport } from './propTracker'

/** Start of the prospective evaluation period (deploy a4a249a). Mirrors
 *  fanspot-postgres `tracker.eval_periods` row `prospective_2026_12_15`. */
export const PROSPECTIVE_START = '2026-12-14T23:41:35Z'
const PROSPECTIVE_START_MS = Date.parse(PROSPECTIVE_START)
/** Below this many games the clustered interval is not meaningful. */
export const MIN_CI_GAMES = 10
const Z95 = 1.959964

/** Matched no-model baseline per sport (the under at the locked price on
 *  every priced prop). NBA's `nba-unders` stores both prices; games locked
 *  before it existed carry a historical-simulation replay (excluded group). */
export const DIAG_BASELINE: Record<TrackerSport, string | null> = { nfl: 'unders', nba: 'nba-unders' }

export const INTEGRITY_LABELS: Record<string, { label: string; title: string }> = {
  in_sample_calibration: {
    label: 'In-sample (calibration window)',
    title: "Games inside the window V7's calibration was fitted on (2026 weeks 6-13). Kept for audit, excluded from verified totals.",
  },
  in_sample_discovery: {
    label: 'In-sample (discovery window)',
    title: 'Games from the sample the rule was found on. Kept for audit, excluded from verified totals.',
  },
  historical_simulation: {
    label: 'Historical simulation (replayed)',
    title: 'Replayed after the fact from the identical props and DraftKings captures the models had already locked (the baseline did not exist yet). Mechanical and leakage-free, but not locked live: kept for audit and for development comparisons, excluded from verified totals and never prospective.',
  },
  unverified_pre_cutoff_fix: {
    label: 'Unverified (pre-fix)',
    title: "Locked from a pre-game snapshot produced before the 2026-12 data-cutoff fix: the projection may have included the target week's own stats. Kept for audit, excluded from verified totals.",
  },
}
export const integrityLabel = (k: string) => INTEGRITY_LABELS[k]?.label ?? `Not verified (${k})`

export type EvalPeriod = 'prospective' | 'development'

/** Prospective iff verified, kickoff after the boundary, live (not backfill)
 *  and locked before kickoff — otherwise development-informed. */
export function evalPeriod(p: Pick<TrackerPick, 'kickoff' | 'lockedAt' | 'origin' | 'integrity'>): EvalPeriod {
  const k = Date.parse(p.kickoff)
  const l = Date.parse(p.lockedAt)
  const verified = (p.integrity ?? 'verified') === 'verified'
  return verified && k > PROSPECTIVE_START_MS && p.origin !== 'backfill' && Number.isFinite(l) && l < k
    ? 'prospective' : 'development'
}

const SETTLED = new Set(['won', 'lost', 'push'])

function priced(p: TrackerPick): boolean {
  return !p.excluded && (p.side === 'over' || p.side === 'under') && p.line != null && winProfit(p.odds, 1) != null
}
const settled = (p: TrackerPick) => SETTLED.has(p.status) && priced(p)

/** Profit per $1 on a settled pick. */
export function unitProfit(p: Pick<TrackerPick, 'status' | 'odds'>): number {
  if (p.status === 'won') return winProfit(p.odds, 1) ?? 0
  if (p.status === 'lost') return -1
  return 0
}

export interface ClusteredRatio { value: number | null; lo: number | null; hi: number | null; games: number; n: number }

/** Σy / n over (game, y) rows with a CR1 cluster-robust 95 % interval. */
export function clusteredRatio(rows: { game: string; y: number }[]): ClusteredRatio {
  const sum = new Map<string, number>()
  const cnt = new Map<string, number>()
  for (const r of rows) {
    sum.set(r.game, (sum.get(r.game) ?? 0) + r.y)
    cnt.set(r.game, (cnt.get(r.game) ?? 0) + 1)
  }
  const n = rows.length
  const G = cnt.size
  if (!n) return { value: null, lo: null, hi: null, games: 0, n: 0 }
  let total = 0
  for (const v of sum.values()) total += v
  const value = total / n
  if (G < MIN_CI_GAMES) return { value, lo: null, hi: null, games: G, n }
  let ss = 0
  for (const [g, s] of sum) { const e = s - value * cnt.get(g)!; ss += e * e }
  const se = Math.sqrt((G / (G - 1)) * ss) / n
  return { value, lo: value - Z95 * se, hi: value + Z95 * se, games: G, n }
}

export interface DiagBaseline {
  /** Bets matched to a baseline record on the identical prop. */
  n: number
  /** Bets with no settled playable baseline record at the same line. */
  unmatched: number
  games: number
  modelRoi: number | null
  baselineRoi: number | null
  /** modelRoi − baselineRoi on the matched props, with its clustered CI. */
  diff: number | null
  diffLo: number | null
  diffHi: number | null
  sameSide: number
}

export interface DiagRow {
  stat: string // 'all' for the total row
  eligible: number
  bets: number
  wins: number
  losses: number
  pushes: number
  winPct: number | null
  roi: number | null
  roiLo: number | null
  roiHi: number | null
  games: number
  baseline: DiagBaseline | null
}

export interface DiagGroup {
  key: string // 'prospective' | 'development' | `excluded:${integrity}`
  label: string
  title: string
  inVerifiedTotals: boolean
  /** Playable picks in this group still pending / awaiting verification. */
  open: number
  rows: DiagRow[]
}

export interface TrackerDiagnostics {
  sport: TrackerSport
  version: string
  scope: 'week' | 'season' | 'all'
  weekStart: string | null
  season: number | null
  prospectiveStart: string
  baselineVersion: string | null
  baselineNote: string | null
  minCiGames: number
  groups: DiagGroup[]
}

const propKey = (p: TrackerPick) => `${p.gameKey}|${p.player}|${p.stat}`

function baselineBlock(bets: TrackerPick[], index: Map<string, TrackerPick>, prospectiveOnly = false): DiagBaseline {
  const a: { game: string; y: number }[] = []
  const b: { game: string; y: number }[] = []
  const d: { game: string; y: number }[] = []
  let same = 0
  for (const p of bets) {
    const q = index.get(propKey(p))
    if (!q || q.line !== p.line) continue
    if (prospectiveOnly && ((q.integrity ?? 'verified') !== 'verified' || evalPeriod(q) !== 'prospective')) continue
    const pa = unitProfit(p)
    const pb = unitProfit(q)
    a.push({ game: p.gameKey, y: pa })
    b.push({ game: p.gameKey, y: pb })
    d.push({ game: p.gameKey, y: pa - pb })
    if (p.side === q.side) same++
  }
  const diff = clusteredRatio(d)
  return {
    n: a.length, unmatched: bets.length - a.length, games: diff.games,
    modelRoi: clusteredRatio(a).value, baselineRoi: clusteredRatio(b).value,
    diff: diff.value, diffLo: diff.lo, diffHi: diff.hi, sameSide: same,
  }
}

function row(stat: string, recs: TrackerPick[], index: Map<string, TrackerPick> | null, prospectiveOnly = false): DiagRow {
  const bets = recs.filter((p) => p.playable)
  const wins = bets.filter((p) => p.status === 'won').length
  const losses = bets.filter((p) => p.status === 'lost').length
  const roi = clusteredRatio(bets.map((p) => ({ game: p.gameKey, y: unitProfit(p) })))
  return {
    stat, eligible: recs.length, bets: bets.length, wins, losses, pushes: bets.length - wins - losses,
    winPct: wins + losses ? wins / (wins + losses) : null,
    roi: roi.value, roiLo: roi.lo, roiHi: roi.hi, games: roi.games,
    baseline: index ? baselineBlock(bets, index, prospectiveOnly) : null,
  }
}

/**
 * Diagnostics for one version. `picks` = every pick of the sport (the
 * baseline's records are taken from it); scope keys as in `filterPicks`.
 * Ignores the panel's stat / side / pool / verified chips by design.
 */
export function computeDiagnostics(picks: TrackerPick[], opts: {
  sport: TrackerSport
  version: string
  stats: string[]
  scope: 'week' | 'season' | 'all'
  weekStart?: string
  season?: number
}): TrackerDiagnostics {
  const { sport, version, stats, scope } = opts
  const inScope = (p: TrackerPick) =>
    !(scope === 'week' && opts.weekStart && p.weekStart !== opts.weekStart) &&
    !(scope === 'season' && opts.season != null && p.season !== opts.season)
  const mine = picks.filter((p) => p.modelVersion === version && inScope(p))
  const baseVersion = DIAG_BASELINE[sport]
  const useBaseline = baseVersion != null && baseVersion !== version
  let index: Map<string, TrackerPick> | null = null
  if (useBaseline) {
    index = new Map()
    for (const q of picks) if (q.modelVersion === baseVersion && q.playable && settled(q)) index.set(propKey(q), q)
  }

  const integrityOf = (p: TrackerPick) => p.integrity ?? 'verified'
  const buckets = new Map<string, TrackerPick[]>([['prospective', []], ['development', []]])
  for (const p of mine) {
    const ig = integrityOf(p)
    const k = ig !== 'verified' ? `excluded:${ig}` : evalPeriod(p)
    if (!buckets.has(k)) buckets.set(k, [])
    buckets.get(k)!.push(p)
  }

  const groups: DiagGroup[] = []
  for (const [key, all] of buckets) {
    const recs = all.filter(settled)
    const ig = key.startsWith('excluded:') ? key.slice('excluded:'.length) : null
    const pros = key === 'prospective'
    const rows = stats.map((st) => row(st, recs.filter((p) => p.stat === st), index, pros)).filter((r) => r.eligible > 0)
    rows.push(row('all', recs, index, pros))
    groups.push({
      key,
      label: ig ? integrityLabel(ig) : key === 'prospective' ? 'Prospective' : '2026 development-informed',
      title: ig
        ? INTEGRITY_LABELS[ig]?.title ?? 'Not a verified record; excluded from verified totals.'
        : key === 'prospective'
          ? `Verified picks locked live before kickoff for games after ${PROSPECTIVE_START} (deploy a4a249a). The only period the models were not designed or diagnosed on.`
          : `Verified picks from before ${PROSPECTIVE_START} (or replayed from banked captures). 2026 to date was used to design and diagnose these models, so these results are development-informed — not an unseen test.`,
      inVerifiedTotals: !ig,
      open: all.filter((p) => p.playable && (p.status === 'pending' || p.status === 'awaiting_verification')).length,
      rows,
    })
  }

  return {
    sport, version, scope,
    weekStart: scope === 'week' ? opts.weekStart ?? null : null,
    season: scope === 'season' ? opts.season ?? null : null,
    prospectiveStart: PROSPECTIVE_START,
    baselineVersion: useBaseline ? baseVersion : null,
    baselineNote: useBaseline
      ? null
      : baseVersion === version
        ? 'This is the no-model baseline itself.'
        : 'No no-model unders baseline is tracked for this sport.',
    minCiGames: MIN_CI_GAMES,
    groups,
  }
}
