/**
 * V4 predictive distributions + pick selection (client-safe, no Node imports).
 *
 * Exact mirror of prop-model/propmodel/v4/distributions.py and
 * v4/selection.py::select_pick — the Python side is authoritative for the
 * tracker; this copy only renders the same numbers on the page. Outcomes are
 * integer-valued, so for a line L: over = P(Y > L), under = P(Y < L),
 * push = P(Y = L) (whole-number lines only).
 */

export type V4Dist =
  | { kind: 'gamma'; shape: number; scale: number }
  | { kind: 'mix'; w: number; mean: number; sd: number; shape: number; scale: number }
  | { kind: 'pmf'; pmf: number[]; tail?: number }

const EPS = 1e-14
const MAX_ITER = 500

function lgamma(x: number): number {
  // Lanczos approximation (g=7, n=9); |error| < 1e-13 for x > 0.
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7]
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x)
  x -= 1
  let a = c[0]
  const t = x + 7.5
  for (let i = 1; i < 9; i++) a += c[i] / (x + i)
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a)
}

function gammaSeries(a: number, x: number): number {
  let ap = a
  let del = 1 / a
  let sum = del
  for (let i = 0; i < MAX_ITER; i++) {
    ap += 1
    del *= x / ap
    sum += del
    if (Math.abs(del) < Math.abs(sum) * EPS) break
  }
  return sum * Math.exp(-x + a * Math.log(x) - lgamma(a))
}

function gammaCf(a: number, x: number): number {
  const tiny = 1e-300
  let b = x + 1 - a
  let c = 1 / tiny
  let d = 1 / b
  let h = d
  for (let i = 1; i < MAX_ITER; i++) {
    const an = -i * (i - a)
    b += 2
    d = an * d + b
    if (Math.abs(d) < tiny) d = tiny
    c = b + an / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < EPS) break
  }
  return Math.exp(-x + a * Math.log(x) - lgamma(a)) * h
}

export function gammaCdf(x: number, shape: number, scale: number): number {
  if (x <= 0 || shape <= 0 || scale <= 0) return 0
  const z = x / scale
  const v = z < shape + 1 ? gammaSeries(shape, z) : 1 - gammaCf(shape, z)
  return Math.min(1, Math.max(0, v))
}

/** erf with |error| < 1.2e-7 (Numerical Recipes erfc Chebyshev fit). */
function erf(x: number): number {
  const z = Math.abs(x)
  const t = 1 / (1 + 0.5 * z)
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
  return x >= 0 ? 1 - r : r - 1
}

export function normalCdfAt(x: number, mean: number, sd: number): number {
  if (sd <= 0) return x >= mean ? 1 : 0
  return 0.5 * (1 + erf((x - mean) / (sd * Math.SQRT2)))
}

/** P(Y <= n) for integer n. */
export function cdfInt(dist: V4Dist, n: number): number {
  if (n < 0) return 0
  if (dist.kind === 'gamma') return gammaCdf(n + 0.5, dist.shape, dist.scale)
  if (dist.kind === 'mix') {
    return dist.w * gammaCdf(n + 0.5, dist.shape, dist.scale) + (1 - dist.w) * normalCdfAt(n + 0.5, dist.mean, dist.sd)
  }
  if (n > dist.pmf.length - 1) return 1
  let s = 0
  for (let i = 0; i <= n; i++) s += dist.pmf[i]
  return Math.min(1, s)
}

export function distMean(dist: V4Dist): number {
  if (dist.kind === 'gamma') return dist.shape * dist.scale
  if (dist.kind === 'mix') return dist.mean
  let m = 0
  dist.pmf.forEach((p, i) => { m += i * p })
  return m + (dist.tail ?? 0) * dist.pmf.length
}

export function distSd(dist: V4Dist): number {
  if (dist.kind === 'gamma') return Math.sqrt(dist.shape) * dist.scale
  if (dist.kind === 'mix') return dist.sd
  const m = distMean(dist)
  let v = 0
  dist.pmf.forEach((p, i) => { v += (i - m) ** 2 * p })
  return Math.sqrt(Math.max(v, 0))
}

export function lineProbabilities(dist: V4Dist, line: number): { over: number; under: number; push: number } {
  if (Math.abs(line - Math.round(line)) < 1e-9) {
    const L = Math.round(line)
    const under = cdfInt(dist, L - 1)
    const atOrBelow = cdfInt(dist, L)
    return { over: Math.max(0, 1 - atOrBelow), under, push: Math.max(0, atOrBelow - under) }
  }
  const under = cdfInt(dist, Math.floor(line))
  return { over: Math.max(0, 1 - under), under, push: 0 }
}

// ── market math ─────────────────────────────────────────────────────────────

/** Profit per 1 unit staked on a win at American odds (null when invalid). */
export function americanPayout(odds: number | null | undefined): number | null {
  if (odds == null || !Number.isFinite(odds)) return null
  if (odds >= 100) return odds / 100
  if (odds <= -100) return 100 / Math.abs(odds)
  return null
}

export function noVig(over: number | null | undefined, under: number | null | undefined): [number, number] | null {
  const po = americanPayout(over)
  const pu = americanPayout(under)
  if (po == null || pu == null) return null
  const io = 1 / (1 + po)
  const iu = 1 / (1 + pu)
  return [io / (io + iu), iu / (io + iu)]
}

export function expectedValue(pWin: number, pPush: number, odds: number | null | undefined): number | null {
  const pay = americanPayout(odds)
  if (pay == null) return null
  return pWin * pay - Math.max(0, 1 - pWin - pPush)
}

export interface V4SelectionConfig {
  min_ev: number
  max_prob_edge: number
  market_blend_weight: number
  confidence_high: number
  confidence_medium: number
  rules: Record<string, boolean>
}

export const DEFAULT_V4_SELECTION: V4SelectionConfig = {
  min_ev: 0.03,
  max_prob_edge: 0.15,
  market_blend_weight: 0,
  confidence_high: 0.6,
  confidence_medium: 0.55,
  rules: {
    missing_odds: true, thin_history: true, stale_data: true, role_uncertain: true,
    availability_doubtful: true, extreme_market_disagreement: true, market_stat_mismatch: true,
    below_ev_threshold: true,
  },
}

export interface V4Pick {
  side: 'over' | 'under'
  pOver: number
  pUnder: number
  pPush: number
  pWin: number
  ev: number | null
  edge: number
  edgeZ: number
  probEdge: number | null
  pMarketSide: number | null
  confidence: 'high' | 'medium' | 'low'
  reasons: string[]
  playable: boolean
  priceAssumed: boolean
}

/** Mirror of select_pick (identity calibration). */
export function selectPickV4(
  dist: V4Dist,
  line: number,
  overOdds: number | null | undefined,
  underOdds: number | null | undefined,
  rowFlags: string[] = [],
  cfg: V4SelectionConfig = DEFAULT_V4_SELECTION,
): V4Pick {
  const pr = lineProbabilities(dist, line)
  const market = noVig(overOdds, underOdds)
  let pOver = pr.over
  let pUnder = pr.under
  const w = cfg.market_blend_weight || 0
  if (w > 0 && market) {
    const live = 1 - pr.push
    pOver = (1 - w) * pr.over + w * market[0] * live
    pUnder = (1 - w) * pr.under + w * market[1] * live
  }
  const priceAssumed = overOdds == null || underOdds == null
  const oO = overOdds ?? -110
  const uO = underOdds ?? -110
  const evO = expectedValue(pOver, pr.push, oO)
  const evU = expectedValue(pUnder, pr.push, uO)
  const side: 'over' | 'under' = (evO ?? -9) >= (evU ?? -9) ? 'over' : 'under'
  const pSide = side === 'over' ? pOver : pUnder
  const pOther = side === 'over' ? pUnder : pOver
  const pWin = pSide + pOther > 0 ? pSide / (pSide + pOther) : 0.5
  const ev = expectedValue(pWin * (1 - pr.push), pr.push, side === 'over' ? oO : uO)
  const mu = distMean(dist)
  const sd = Math.max(distSd(dist), 1e-9)
  const pMarketSide = market ? (side === 'over' ? market[0] : market[1]) : null
  const probEdge = pMarketSide == null ? null : pWin - pMarketSide
  const reasons: string[] = []
  const on = (r: string) => !!cfg.rules[r]
  const recorded = side === 'over' ? overOdds : underOdds
  if (on('missing_odds') && recorded == null) reasons.push('missing_odds')
  for (const f of rowFlags) if (on(f) && !reasons.includes(f)) reasons.push(f)
  if (on('extreme_market_disagreement') && probEdge != null && Math.abs(probEdge) > cfg.max_prob_edge) reasons.push('extreme_market_disagreement')
  if (on('below_ev_threshold') && (ev == null || ev < cfg.min_ev)) reasons.push('below_ev_threshold')
  const playable = reasons.length === 0
  const confidence = playable && pWin >= cfg.confidence_high ? 'high' : playable && pWin >= cfg.confidence_medium ? 'medium' : 'low'
  return { side, pOver, pUnder, pPush: pr.push, pWin, ev, edge: mu - line, edgeZ: (mu - line) / sd, probEdge, pMarketSide, confidence, reasons, playable, priceAssumed }
}

/** Human labels for V4 rule reasons (tooltips / history table). */
export const V4_REASON_LABEL: Record<string, string> = {
  missing_odds: 'No recorded DraftKings price for this side',
  thin_history: 'Too few recent games',
  stale_data: 'Stats data is older than the game window',
  role_uncertain: 'Role/workload uncertain (relief duty or conflicting depth chart)',
  availability_doubtful: 'Questionable/doubtful pregame status',
  extreme_market_disagreement: 'Model and market disagree by more than 15 percentage points — treated as a likely model/data error',
  market_stat_mismatch: 'Book market is a different stat than the model',
  below_ev_threshold: 'Expected value below the playable threshold',
  missing_recorded_odds: 'Prediction existed but no DraftKings odds were recorded before kickoff',
}
