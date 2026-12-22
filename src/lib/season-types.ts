import type { SportKey } from '@/lib/models'

/**
 * ESPN scoreboard events carry the season phase in `season.type` with
 * `seasonType` null (verified across NFL / NBA / NHL / MLB); provider-built
 * events (NHL API, MLB Stats API, NBA summer league) set `seasonType`
 * instead. Read both, with slug / name text as a last resort.
 *
 * Phase codes: 1 = preseason (Spring Training for MLB), 2 = regular,
 * 3 = postseason, 4 = NBA Summer League.
 */
export function eventSeasonType(event: any): number | null {
  const seasonType = event?.seasonType?.type
  if (typeof seasonType === 'number' && seasonType > 0) return seasonType
  const season = event?.season?.type
  if (typeof season === 'number' && season > 0) return season
  const text = String(event?.season?.slug ?? event?.seasonType?.name ?? '').toLowerCase()
  if (text.includes('pre') || text.includes('spring')) return 1
  if (text.includes('summer')) return 4
  if (text.includes('post') || text.includes('playoff')) return 3
  if (text.includes('regular')) return 2
  return null
}

/** True for preseason games (NBA / NHL / NFL) and Spring Training (MLB). */
export function isPreseasonEvent(event: any): boolean {
  return eventSeasonType(event) === 1
}

/** Display label for a season phase with per-league wording (regular → none, it is the default). */
export function seasonTypeLabel(sport: string, type: number | null): string | undefined {
  if (type == null) return undefined
  const key = String(sport).toUpperCase() as SportKey
  if (type === 1) return key === 'MLB' ? 'Spring Training' : 'Preseason'
  if (type === 3) return key === 'MLB' ? 'Postseason' : 'Playoffs'
  if (type === 4) return 'Summer League'
  return undefined
}

/** Regular-season week number of an event; null in preseason and the playoffs, whose weeks restart at 1. */
export function regularSeasonWeek(event: any): number | null {
  const week = event?.week?.number
  return eventSeasonType(event) === 2 && typeof week === 'number' ? week : null
}

/** The Pro Bowl. ESPN's summary feed has no game type, so the AFC side gives it away there. */
export function isAllStarEvent(event: any): boolean {
  const comp = event?.competitions?.[0]
  return comp?.type?.abbreviation === 'ALLSTAR'
    || (comp?.competitors ?? []).some((c: any) => c?.team?.abbreviation === 'AFC')
}

/** The last regular-season week. Playoff rounds follow as weeks 19-22, as nflverse numbers them. */
export const NFL_REGULAR_WEEKS = 18
const NFL_ROUNDS = ['Wild Card', 'Divisional Round', 'Conference Championships', 'Super Bowl']
export const NFL_WEEKS = NFL_REGULAR_WEEKS + NFL_ROUNDS.length

export function nflWeekLabel(week: number): string {
  return NFL_ROUNDS[week - NFL_REGULAR_WEEKS - 1] ?? `Week ${week}`
}

/**
 * Fanspot week (1-22) for ESPN's season type and week. ESPN restarts at 1 in the playoffs,
 * and the Super Bowl is week 4 or 5 depending on whether the Pro Bowl has a week of its own.
 */
export function nflWeekOf(seasonType: number | null, espnWeek: number): number {
  return seasonType === 3 ? NFL_REGULAR_WEEKS + Math.min(espnWeek, NFL_ROUNDS.length) : espnWeek
}

/** NFL season Y spans Aug(Y)-Feb(Y+1); Jan/Feb games belong to season Y-1. */
export function nflSeasonYear(now: Date = new Date()): number {
  return now.getMonth() + 1 <= 2 ? now.getFullYear() - 1 : now.getFullYear()
}

/**
 * True from the day after Labor Day (the regular season opens that week) through
 * mid-February (the Super Bowl), when fantasy drafts are over.
 */
export function nflSeasonUnderway(now: Date = new Date()): boolean {
  const month = now.getMonth()
  if (month < 8) return month === 0 || (month === 1 && now.getDate() <= 15)
  const laborDay = 1 + ((8 - new Date(now.getFullYear(), 8, 1).getDay()) % 7)
  return month > 8 || now.getDate() > laborDay
}
