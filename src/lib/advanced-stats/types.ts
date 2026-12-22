/**
 * Client-safe contract of the Next Gen Stats and team rankings routes.
 *
 *   GET /api/next-gen-stats?sport=nfl|nba&category=…&season=…&week=…  → NextGenLeagueResponse
 *   GET /api/next-gen-stats/player?sport=nfl|nba&playerId=…&season=…  → NextGenPlayerResponse
 *   GET /api/team-rankings?sport=nfl|nba&season=…                     → TeamRankingsResponse
 *
 * A missing value is always null, never 0. Percentages are 0–100, not 0–1.
 */

export type AdvancedSport = 'NFL' | 'NBA'

export type StatUnit = 'pct' | 'yards' | 'seconds' | 'minutes' | 'mph' | 'miles' | 'epa' | 'rating' | 'count' | 'number'

/** Which end of a metric ranks 1st. null = descriptive only, so it is never ranked. */
export type Better = 'high' | 'low' | null

export interface MetricDef {
  key: string
  label: string
  /** Column-header label. */
  short: string
  unit: StatUnit
  /** Decimals to show. */
  decimals: number
  better: Better
  description: string
}

export interface DataSource {
  name: string
  url: string
  /** `loading`: first build is running in the background, ask again in a few seconds. */
  status: 'ok' | 'loading' | 'unavailable'
  /** When the publisher last changed the data (nflverse), or when it was fetched (NBA). */
  updatedAt: string | null
  /** True when the latest refresh failed and older data is being served. */
  stale: boolean
}

export interface AdvancedMeta {
  sport: AdvancedSport
  /** NFL: year the season starts. NBA: year it ends (2027 = 2026-27), as in the other routes. */
  season: number
  seasonLabel: string
  /** True when this is not the current season: asked for, or served because the current one has no data yet. */
  isPreviousSeason: boolean
  /** NFL: last week with data (that week may still have games to play). null for NBA. */
  throughWeek: number | null
  /** NBA: date of the last finished game included (YYYY-MM-DD, US Eastern). null for NFL. */
  throughDate: string | null
  /** `updatedAt` of the main source (the first in `sources`), not of helpers like scores or ids. */
  updatedAt: string | null
  /** True when any source is stale. */
  stale: boolean
  sources: DataSource[]
  /** Credit line to show with the data. */
  attribution: string
}

export type NflNgsCategory = 'passing' | 'rushing' | 'receiving'
export type NbaTrackingCategory =
  | 'advanced' | 'speed' | 'drives' | 'catchShoot' | 'pullUp' | 'passing' | 'touches' | 'rimDefense'
export type NextGenCategory = NflNgsCategory | NbaTrackingCategory

export type StatValues = Record<string, number | null>

export interface NextGenPlayer {
  /** ESPN athlete id for `/{sport}/player/{id}`. null = no verified match: render without a link. */
  espnId: string | null
  /** The provider's own id (NFL GSIS id, NBA person id): the stable list key. */
  sourceId: string
  name: string
  position: string | null
  /** Site team id (`src/data/teams.ts`), null when the provider gives no known team. */
  teamId: string | null
  teamAbbr: string | null
  /** NFL: always true (the NFL only lists qualified players). NBA: meets the minimum in `qualification`. */
  qualified: boolean
  stats: StatValues
  /** Rank among qualified players, only for metrics with a `better` direction. Ties share a rank. */
  ranks: Record<string, number | null>
}

export interface NextGenLeagueResponse extends AdvancedMeta {
  category: NextGenCategory
  categories: { key: NextGenCategory; label: string }[]
  /** null = season to date. */
  week: number | null
  /** Weeks with data for this category; empty for NBA. */
  weeks: { week: number; seasonType: 'REG' | 'POST' }[]
  qualification: string
  metrics: MetricDef[]
  players: NextGenPlayer[]
}

export interface NextGenPlayerCategory {
  category: NextGenCategory
  label: string
  metrics: MetricDef[]
  /** Season to date; null when he only qualified in single weeks. */
  season: Pick<NextGenPlayer, 'stats' | 'ranks' | 'qualified'> | null
  /** Players ranked, i.e. the "of N" for `season.ranks`. */
  rankedPlayers: number
  /** NFL single weeks he qualified in, oldest first. Empty for NBA. */
  weekly: { week: number; seasonType: 'REG' | 'POST'; stats: StatValues }[]
}

export interface NextGenPlayerResponse extends AdvancedMeta {
  /** null = no tracking data for him this season (common: linemen, defenders, small samples). */
  player: Pick<NextGenPlayer, 'espnId' | 'sourceId' | 'name' | 'position' | 'teamId' | 'teamAbbr'> | null
  /** Only categories he appears in. */
  categories: NextGenPlayerCategory[]
}

export interface RankedValue {
  /** Per game for counting stats; a rate otherwise. */
  value: number | null
  /** 1 = best at what the metric measures, for offence and defence alike. */
  rank: number | null
  tied: boolean
}

export type TeamUnit = 'offense' | 'defense' | 'overall'

export interface TeamRankingRow {
  teamId: string
  abbreviation: string
  name: string
  games: number
  offense: Record<string, RankedValue>
  defense: Record<string, RankedValue>
  overall: Record<string, RankedValue>
}

export interface TeamRankingsResponse extends AdvancedMeta {
  /** Always regular season. */
  seasonType: 'REG'
  /** Columns per unit, in display order. NFL has no `overall` metrics. */
  metrics: Record<TeamUnit, MetricDef[]>
  /**
   * False while a slower source is loading or unavailable: the metrics that
   * need it are null. Poll every ~5 s while a source's status is `loading`.
   */
  complete: boolean
  /** Alphabetical by name; sort by any metric's rank. */
  teams: TeamRankingRow[]
}

export interface AdvancedStatsError {
  error: 'INVALID_PARAM' | 'NOT_ENABLED' | 'NO_DATA' | 'ADVANCED_STATS_UNAVAILABLE'
  message: string
}
