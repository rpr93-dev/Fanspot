import { leadersSeasonYear } from '@/lib/leaders'
import { teams, type Team } from '@/data/teams'
import { NoDataError, NoWeekDataError, type DatasetRead } from './dataset'
import type { AdvancedMeta, AdvancedSport, DataSource } from './types'

/** First season each sport's tracking data covers. */
export const FIRST_SEASON: Record<AdvancedSport, number> = { NFL: 2016, NBA: 2014 }

export function currentSeason(sport: AdvancedSport, now?: Date): number {
  return leadersSeasonYear(sport, now)
}

export function seasonLabel(sport: AdvancedSport, season: number): string {
  return sport === 'NFL' ? String(season) : `${season - 1}-${String(season % 100).padStart(2, '0')}`
}

/**
 * Builds a response for the requested season. Without one: the current season,
 * or the one before it while the current season has no games yet.
 */
export async function withSeason<T>(
  sport: AdvancedSport,
  requested: number | null,
  build: (season: number) => Promise<T>,
  now?: Date,
): Promise<T> {
  if (requested != null) return build(requested)
  const season = currentSeason(sport, now)
  try {
    return await build(season)
  } catch (err) {
    if (err instanceof NoDataError && !(err instanceof NoWeekDataError)) return build(season - 1)
    throw err
  }
}

const ATTRIBUTION: Record<AdvancedSport, string> = {
  NFL: 'Data: nflverse (CC BY 4.0), incl. NFL Next Gen Stats',
  NBA: 'Data: NBA.com/stats',
}

/** `sources`: the one holding the stats themselves first, supporting ones after. */
export function buildMeta(
  sport: AdvancedSport,
  season: number,
  through: { week?: number | null; date?: string | null },
  sources: DataSource[],
): AdvancedMeta {
  return {
    sport,
    season,
    seasonLabel: seasonLabel(sport, season),
    isPreviousSeason: season < currentSeason(sport),
    throughWeek: through.week ?? null,
    throughDate: through.date ?? null,
    updatedAt: sources.find((s) => s.updatedAt)?.updatedAt ?? null,
    stale: sources.some((s) => s.stale),
    sources,
    attribution: ATTRIBUTION[sport],
  }
}

export function sourceOk(name: string, url: string, read: DatasetRead<unknown>): DataSource {
  return { name, url, status: 'ok', updatedAt: read.updatedAt, stale: read.stale }
}

export function sourceMissing(name: string, url: string, status: 'loading' | 'unavailable'): DataSource {
  return { name, url, status, updatedAt: null, stale: false }
}

/** Provider abbreviations that differ from `src/data/teams.ts`. */
const TEAM_ALIASES: Record<AdvancedSport, Record<string, string>> = {
  NFL: { LA: 'LAR' },
  NBA: { NOP: 'NO', WAS: 'WSH' },
}

export function siteTeam(sport: AdvancedSport, providerAbbr: string | null | undefined): Team | null {
  if (!providerAbbr) return null
  const abbr = TEAM_ALIASES[sport][providerAbbr] ?? providerAbbr
  return teams.find((t) => t.sport === sport && t.abbreviation === abbr) ?? null
}
