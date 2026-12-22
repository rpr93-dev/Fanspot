import { currentSeason, FIRST_SEASON, seasonLabel } from './meta'
import type { AdvancedSport } from './types'

/**
 * Server-side switch for everything that comes from stats.nba.com (off unless
 * NBA_STATS_ENABLED=true). Read per request, so pages using it must render
 * dynamically; flipping it needs a restart, not a rebuild.
 */
export function advancedSport(sport: string | null | undefined): AdvancedSport | null {
  const key = sport?.toUpperCase()
  if (key === 'NFL') return 'NFL'
  if (key === 'NBA' && process.env.NBA_STATS_ENABLED === 'true') return 'NBA'
  return null
}

/** Seasons on offer, newest first. */
export function seasonOptions(sport: AdvancedSport): { value: string; label: string }[] {
  const newest = currentSeason(sport)
  return Array.from({ length: newest - FIRST_SEASON[sport] + 1 }, (_, i) => newest - i)
    .map((s) => ({ value: String(s), label: seasonLabel(sport, s) }))
}
