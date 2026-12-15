/**
 * Simulated betting tracker — client-safe aggregation (no Node imports).
 *
 * SIMULATION ONLY. Records are written server-side by
 * prop-model/propmodel/tracker.py (locked before kickoff, settled after); this
 * module only filters and sums them. Every number is derived from the
 * immutable recorded line/odds + settlement status, scaled to a hypothetical
 * flat stake chosen on screen — changing the stake never touches a record.
 *
 * Conventions
 *  - Win profit at American odds A for stake S: A<0 → S·100/|A|, A>0 → S·A/100.
 *    Loss = −S. Push / void = 0. Rounded to cents per pick, then summed.
 *  - ROI = net profit / total staked on SETTLED, NON-VOID picks
 *    (wins + losses + pushes; pushes count in the denominator).
 *  - Win % = wins / (wins + losses) (pushes excluded).
 *  - Pending exposure = stake × (pending + awaiting-verification picks).
 *  - Picks recorded without odds (`excluded`) never enter these totals.
 */

export type TrackerStatus = 'pending' | 'won' | 'lost' | 'push' | 'void' | 'awaiting_verification'

export interface TrackerPick {
  id: string
  modelVersion: 'v3' | 'v4' | string
  season: number
  week: number | null
  weekStart: string
  gameKey: string
  teams?: string[]
  kickoff: string
  player: string
  team?: string | null
  stat: string
  projection: number
  side: 'over' | 'under' | null
  line: number | null
  odds: number | null
  overOdds?: number | null
  underOdds?: number | null
  book?: string | null
  predictionAt: string
  oddsAt: string | null
  lockedAt: string
  stake: number
  confidence?: Record<string, unknown> | null
  playable: boolean
  invalidReasons: string[]
  headline: boolean
  origin: 'live' | 'backfill' | string
  excluded: string | null
  status: TrackerStatus
  actual: number | null
  settledAt: string | null
  settlement?: { source?: string | null; note?: string | null } | null
  corrections?: unknown[]
  /** 'verified' | 'unverified_pre_cutoff_fix' | 'in_sample_*' | 'historical_simulation' — annotation, never a deletion (tracker.py CUTOFF_POLICY). */
  integrity?: string
  annotations?: { at: string; field: string; to: string; reason: string }[]
}

export interface TrackerFilter {
  version: string
  scope: 'week' | 'season' | 'all'
  /** Reference week (Tuesday key) / season for the scoped views. */
  weekStart?: string
  season?: number
  pool: 'playable' | 'headline' | 'all'
  stat?: string | 'all'
  side?: 'over' | 'under' | 'all'
  /** Exclude picks whose pre-game snapshot predates the leakage fix (default true). */
  verifiedOnly?: boolean
}

export function winProfit(odds: number | null | undefined, stake: number): number | null {
  if (odds == null || !Number.isFinite(odds)) return null
  if (odds >= 100) return (stake * odds) / 100
  if (odds <= -100) return (stake * 100) / Math.abs(odds)
  return null
}

const round2 = (v: number) => Math.round(v * 100) / 100

/** Settled profit at `stake` (null while unsettled or unpriced). */
export function pickProfit(p: Pick<TrackerPick, 'status' | 'odds'>, stake: number): number | null {
  if (p.status === 'won') {
    const w = winProfit(p.odds, stake)
    return w == null ? null : round2(w)
  }
  if (p.status === 'lost') return round2(-stake)
  if (p.status === 'push' || p.status === 'void') return 0
  return null
}

export function filterPicks(picks: TrackerPick[], f: TrackerFilter): TrackerPick[] {
  return picks.filter((p) => {
    if (p.modelVersion !== f.version) return false
    if (p.excluded) return false
    if (f.verifiedOnly !== false && p.integrity !== 'verified') return false
    if (f.pool === 'playable' && !p.playable) return false
    if (f.pool === 'headline' && !(p.headline && p.playable)) return false
    if (f.stat && f.stat !== 'all' && p.stat !== f.stat) return false
    if (f.side && f.side !== 'all' && p.side !== f.side) return false
    if (f.scope === 'week' && f.weekStart && p.weekStart !== f.weekStart) return false
    if (f.scope === 'season' && f.season != null && p.season !== f.season) return false
    return true
  })
}

export interface TrackerSummary {
  net: number
  staked: number
  roi: number | null
  wins: number
  losses: number
  pushes: number
  voids: number
  settled: number
  pending: number
  awaiting: number
  pendingExposure: number
  winPct: number | null
  /** Same settled picks re-priced at a flat −110 (labelled estimate). */
  netAtMinus110: number
  roiAtMinus110: number | null
  firstPredictionAt: string | null
  series: { at: string; cumulative: number; id: string }[]
}

export function summarize(picks: TrackerPick[], stake: number): TrackerSummary {
  let net = 0, staked = 0, wins = 0, losses = 0, pushes = 0, voids = 0, pending = 0, awaiting = 0
  let net110 = 0
  let first: string | null = null
  const settledRows: { at: string; profit: number; id: string }[] = []
  for (const p of picks) {
    if (!first || p.predictionAt < first) first = p.predictionAt
    if (p.status === 'pending') { pending++; continue }
    if (p.status === 'awaiting_verification') { awaiting++; continue }
    if (p.status === 'void') { voids++; continue }
    const prof = pickProfit(p, stake)
    if (prof == null) continue
    if (p.status === 'won') { wins++; net110 += round2(winProfit(-110, stake)!) }
    if (p.status === 'lost') { losses++; net110 -= stake }
    if (p.status === 'push') pushes++
    net += prof
    staked += stake
    settledRows.push({ at: p.kickoff, profit: prof, id: p.id })
  }
  settledRows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1))
  let cum = 0
  const series = settledRows.map((r) => { cum = round2(cum + r.profit); return { at: r.at, cumulative: cum, id: r.id } })
  const decided = wins + losses
  return {
    net: round2(net),
    staked: round2(staked),
    roi: staked > 0 ? net / staked : null,
    wins, losses, pushes, voids,
    settled: wins + losses + pushes,
    pending, awaiting,
    pendingExposure: round2((pending + awaiting) * stake),
    winPct: decided > 0 ? wins / decided : null,
    netAtMinus110: round2(net110),
    roiAtMinus110: staked > 0 ? net110 / staked : null,
    firstPredictionAt: first,
    series,
  }
}

/** Latest week key present (used as "current week" default). */
export function latestWeek(picks: TrackerPick[]): { weekStart: string | null; season: number | null } {
  let ws: string | null = null
  let season: number | null = null
  for (const p of picks) {
    if (!ws || p.weekStart > ws) { ws = p.weekStart; season = p.season }
  }
  return { weekStart: ws, season }
}

export const TRACKED_STAT_LABELS: Record<string, string> = {
  passing_yards: 'Pass Yds', rushing_yards: 'Rush Yds', receiving_yards: 'Rec Yds', receptions: 'Receptions',
  points: 'Points', rebounds: 'Rebounds', assists: 'Assists', threes: '3-Pointers',
}

/** Per-sport tracker config: the NFL and NBA models are separate, but the
 *  simulated-performance panel renders both identically from this table.
 *  `versions` is also the set /api/prop-tracker serves. NFL `v6` and NBA
 *  `nba-v1` are deliberately absent: the Python tracker still locks them (V7,
 *  nba-ast and the nba-unders baseline's props are built on them; their frozen
 *  history is kept as research baselines in the store) but they are no longer
 *  displayed. */
export type TrackerSport = 'nfl' | 'nba'
export const TRACKER_SPORTS: Record<TrackerSport, {
  versions: { v: string; label: string; title: string }[]
  defaultVersion: string
  stats: string[]
  start: string
}> = {
  nfl: {
    versions: [
      { v: 'v7', label: 'V7 (standard)', title: 'Market-calibrated V6 projections: corrects V6\'s over-lean, so in practice it mostly bets unders. Games inside its calibration window (2026 weeks 6-13) are in-sample and excluded from verified totals; all 2026 results are development-informed, and only games after Dec 14 2026 23:41 UTC are prospective.' },
      { v: 'unders', label: 'All unders (baseline)', title: 'No model: every priced under at the locked price. V7 has to beat this on the identical props to count as better.' },
      { v: 'jump', label: 'Line jump (test)', title: 'Unproven hypothesis under test, not a model: under when DraftKings posts a line at least 25% above the player\'s previous closing line (rec yds / rush yds / receptions, one bet per player-game). Games through Dec 14 2026 are the sample it was found on and are excluded from verified totals.' },
      { v: 'v3', label: 'V3 (TD)', title: 'Legacy engine (touchdown markets)' },
    ],
    defaultVersion: 'v7',
    stats: ['passing_yards', 'rushing_yards', 'receiving_yards', 'receptions'],
    start: 'kickoff',
  },
  nba: {
    versions: [
      { v: 'nba-v2', label: 'V2 (standard)', title: 'Player-specific priors + longer rate memory, market-anchored selection with an EV gate' },
      { v: 'nba-unders', label: 'All unders (baseline)', title: 'No model: the under at the locked price on every prop the models priced, from the same DraftKings capture. V2 has to beat this on the identical props to count as better. Picks replayed for games locked before this baseline existed are a historical simulation and are excluded from verified totals.' },
      { v: 'nba-ast', label: 'Assists (test)', title: 'Unproven hypothesis under test: assists only, the original (V1) model\'s probability blended with the DraftKings price by a frozen formula, played at EV >= 4%. Only games after Dec 14 2026 count as verified.' },
      { v: 'nba-v3', label: 'V3 minutes (test)', title: 'V2 plus a minutes forecast that reads the official NBA injury report (teammates ruled out) and the pregame spread. In research it forecast minutes better than V2 (about 0.24 min less error on 2026-27 games) and was closer to the DraftKings closing price, but still less accurate than the price and with no measurable ROI gain. Same prices and pick rule as V2. Live locks only: only games after Dec 14 2026 count.' },
      { v: 'nba-starter', label: 'New starters (test)', title: 'Unproven hypothesis under test: over on points / threes for a player confirmed in tonight\'s starting five whom the model still treats as a bench player, at a price captured after lineups post (within 60 min of tip). Empty until lineups are available that early.' },
    ],
    defaultVersion: 'nba-v2',
    stats: ['points', 'rebounds', 'assists', 'threes'],
    start: 'tip-off',
  },
}
