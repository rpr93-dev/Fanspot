import { scheduleTtlFor } from './cache/ttl'
import { getCached, setCached, isFresh } from './cache/cacheService'
import { espnFetch } from './espn-fetch'
import { isAllStarEvent, NFL_REGULAR_WEEKS, NFL_WEEKS, nflSeasonYear, nflWeekOf } from './season-types'

export { nflSeasonYear }

export const NFL_SCOREBOARD_URL =
  'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard'


async function fetchEspnWeek(season: number, seasonType: number, week: number): Promise<any[]> {
  // `dates` picks the season; ESPN ignores `season`.
  const res = await espnFetch(`${NFL_SCOREBOARD_URL}?dates=${season}&seasontype=${seasonType}&week=${week}`, {
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`ESPN scoreboard error ${res.status}`)
  const data = await res.json()
  return (data?.events ?? []) as any[]
}

/**
 * All games for one NFL week (completed or not); weeks 19-22 are the playoff rounds.
 * TTL follows the game clock (scheduleTtlFor): fast while any game is
 * live or inside the gameday window so the feed flips pre -> in -> post
 * promptly, slow for quiet weeks. Failed or empty fetches stay uncached.
 */
export async function fetchNflWeekEvents(week: number, season: number): Promise<any[]> {
  const key = `nfl:week_events:${season}:${week}`
  const peek = getCached<any[]>(key)
  if (peek && isFresh(peek.ts, scheduleTtlFor(peek.data))) return peek.data

  let events: any[]
  if (week <= NFL_REGULAR_WEEKS) {
    events = await fetchEspnWeek(season, 2, week)
  } else if (week < NFL_WEEKS) {
    events = await fetchEspnWeek(season, 3, week - NFL_REGULAR_WEEKS)
  } else {
    // The Super Bowl is ESPN's week 5 when the Pro Bowl takes week 4, else week 4.
    events = await fetchEspnWeek(season, 3, 5)
    if (events.length === 0) events = await fetchEspnWeek(season, 3, 4)
    events = events.filter((e) => !isAllStarEvent(e))
  }
  if (events.length > 0) setCached(key, events)
  return events
}

export interface CurrentNflWeek {
  season: number
  /** 1-18, then 19-22 for the playoff rounds. */
  week: number
  /** False before Week 1 and after the Super Bowl, when no week is "this week". */
  active: boolean
}

/**
 * The league's current week from the default scoreboard window. Before the season that is
 * Week 1; after it, the Super Bowl. Hourly cache: the week only advances once a
 * week; game-level freshness is handled per-week by fetchNflWeekEvents.
 */
export async function fetchCurrentNflWeek(): Promise<CurrentNflWeek> {
  const key = 'nfl:current-week'
  const peek = getCached<CurrentNflWeek>(key)
  if (peek && isFresh(peek.ts, 3_600_000)) return peek.data
  const fallback = { season: nflSeasonYear(), week: 1, active: false }
  try {
    const res = await espnFetch(NFL_SCOREBOARD_URL, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) return fallback
    const current = currentNflWeek(await res.json())
    setCached(key, current)
    return current
  } catch {
    return fallback
  }
}

/** Exported for tests. Outside the season ESPN sends no week, or its "Off Season" type 4. */
export function currentNflWeek(scoreboard: any, now: Date = new Date()): CurrentNflWeek {
  const league = scoreboard?.leagues?.[0]?.season
  const phase = scoreboard?.season ?? scoreboard?.events?.[0]?.season
  const season = phase?.year ?? league?.year ?? nflSeasonYear(now)
  const type = phase?.type ?? null
  const week = scoreboard?.week?.number
  if ((type === 2 || type === 3) && typeof week === 'number' && week >= 1) {
    return { season, week: nflWeekOf(type, week), active: true }
  }
  // ESPN stays on the finished season until the next one's August start.
  const over = league?.endDate != null && now.getTime() > new Date(league.endDate).getTime()
  return { season, week: over ? NFL_WEEKS : 1, active: false }
}

export const gameStatus = (event: any) => event?.competitions?.[0]?.status?.type
export const isLiveGame = (event: any) => gameStatus(event)?.state === 'in'
export const isFinalGame = (event: any) =>
  gameStatus(event)?.completed === true || gameStatus(event)?.state === 'post'

/** Score shape varies across feeds: plain string vs { displayValue }. */
export function dispScore(score: unknown): string {
  if (score == null) return ''
  if (typeof score === 'object') return String((score as any).displayValue ?? '')
  return String(score)
}

/** Primetime slot detection (Thu/Sun/Mon evenings Eastern) from the UTC date. */
export function isPrimetime(dateStr: string): boolean {
  const d = new Date(dateStr)
  if (isNaN(d.getTime())) return false
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: 'numeric',
    hour12: false,
  }).formatToParts(d)
  const day = parts.find((p) => p.type === 'weekday')?.value
  const hour = parseInt(parts.find((p) => p.type === 'hour')?.value ?? '25', 10) % 24
  return (day === 'Thu' || day === 'Sun' || day === 'Mon') && hour >= 20
}

/**
 * Head-to-head live team stats from an ESPN summary boxscore: label rows with
 * away/home display strings, only keeping rows where at least one side has a
 * value.
 */
export const LIVE_STAT_ROWS = [
  { key: 'totalYards', label: 'Total Yds' },
  { key: 'netPassingYards', label: 'Pass Yds' },
  { key: 'rushingYards', label: 'Rush Yds' },
  { key: 'thirdDownEff', label: '3rd Down' },
  { key: 'possessionTime', label: 'Time of Poss' },
] as const

export function liveSideStats(boxScore: any): {
  away: Record<string, string>
  home: Record<string, string>
} | null {
  const teams = Array.isArray(boxScore?.teams) ? boxScore.teams : []
  const away = teams.find((t: any) => t?.homeAway === 'away')
  const home = teams.find((t: any) => t?.homeAway === 'home')
  if (!away || !home) return null
  const toMap = (t: any): Record<string, string> => {
    const m: Record<string, string> = {}
    for (const s of (t?.statistics ?? []) as any[]) {
      if (s?.name) m[s.name] = String(s.displayValue ?? '')
    }
    return m
  }
  return { away: toMap(away), home: toMap(home) }
}
