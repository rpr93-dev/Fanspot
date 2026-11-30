/**
 * The home "Upcoming" rail is one chronological list across every sport: team
 * games and F1 sessions interleave by their local start time and are grouped
 * under date labels that match the day they actually start on — a Saturday
 * race must not sit under "later today", and a 10 PM tipoff comes before an
 * 11 PM qualifying session.
 */

import { dayLabel, toDateKey, type NormalizedGame } from './models'

export interface UpcomingSessionLike {
  id: string
  dateStart: string
  state: 'upcoming' | 'live' | 'final'
}

export type UpcomingItem<G, S> =
  | { kind: 'game'; start: number; game: G }
  | { kind: 'f1'; start: number; session: S }

export interface UpcomingDay<G, S> {
  /** Local YYYYMMDD key for the group. */
  key: string
  /** Today / Tomorrow / "Sat, Nov 22" — matches the local start date. */
  label: string
  items: UpcomingItem<G, S>[]
}

export const MAX_UPCOMING_ITEMS = 8

export function groupUpcomingByDay<G extends NormalizedGame, S extends UpcomingSessionLike>(
  games: G[],
  sessions: S[],
  limit = MAX_UPCOMING_ITEMS,
): UpcomingDay<G, S>[] {
  const merged: UpcomingItem<G, S>[] = [
    ...sessions
      .filter((session) => session.state === 'upcoming')
      .map((session) => ({
        kind: 'f1' as const,
        start: Date.parse(session.dateStart),
        session,
      })),
    ...games.map((game) => ({ kind: 'game' as const, start: Date.parse(game.date), game })),
  ]
    .filter((item) => Number.isFinite(item.start))
    .sort((a, b) => a.start - b.start)
    .slice(0, limit)

  const days: UpcomingDay<G, S>[] = []
  for (const item of merged) {
    const key = toDateKey(new Date(item.start))
    const day = days.find((d) => d.key === key)
    if (day) day.items.push(item)
    else days.push({ key, label: dayLabel(key), items: [item] })
  }
  return days
}
