import type { KeyboardEvent } from 'react'

/**
 * Pure schedule/result helpers shared by the team dashboard and its tests.
 */

/**
 * Compact YYYYMMDD form of an ESPN event ISO date (as used by the prop
 * ledger and scraper APIs), or undefined when the event carries no date —
 * schedule payloads occasionally omit it, and dereferencing it crashed the
 * whole page.
 */
export function normalizeEventDate(date: string | null | undefined): string | undefined {
  if (!date) return undefined
  return date.slice(0, 10).replace(/-/g, '')
}

/**
 * Win/lose from ESPN's `winner` flag. ESPN leaves `winner` absent for ties
 * and unplayed games, so never invent a loss: absent → 'T'.
 */
export function gameOutcome(winner: unknown): 'W' | 'L' | 'T' {
  if (winner === true) return 'W'
  if (winner === false) return 'L'
  return 'T'
}

/**
 * Locale "Mon D" label for `now` shifted by whole days. Real date
 * arithmetic — naive `getDate() + n` produced impossible dates like
 * "Sep 0" / "Sep 35" across month boundaries.
 */
export function relativeDateLabel(now: Date, daysOffset: number): string {
  return new Date(now.getTime() + daysOffset * 86400000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })
}

/**
 * Probability 0-100 for a CSS width: clamps to [0, 100] and returns 0 for
 * NaN/undefined so a bad feed value can never render "width: NaN%".
 */
export function clampPercent(value: number | null | undefined): number {
  if (value == null || Number.isNaN(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/**
 * Paint for a W/L/T badge: ties get a neutral gray, never red.
 */
export function resultBadgeClasses(result: 'W' | 'L' | 'T'): { text: string; background: string } {
  if (result === 'W') return { text: 'text-fs-turf', background: 'rgba(139,197,63,0.15)' }
  if (result === 'L') return { text: 'text-fs-red', background: 'rgba(232,93,76,0.15)' }
  return { text: 'text-fs-muted-2', background: 'rgba(255,255,255,0.08)' }
}

/**
 * Keyboard activation for div-as-button cards: Enter and Space behave like
 * a click (Space must not scroll the page).
 */
export function cardKeyActivate(onActivate: () => void) {
  return (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onActivate()
    }
  }
}
