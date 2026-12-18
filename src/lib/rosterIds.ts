import { findAthleteByName } from '@/lib/propLedger'

export interface RosterAthlete {
  id: string
  displayName: string
}

/**
 * ESPN roster athletes from an /api/roster payload. ESPN returns either a flat
 * `athletes` list or position groups (`athletes: [{ items: [...] }]`).
 */
export function rosterAthletes(payload: any): RosterAthlete[] {
  const raw: any[] = Array.isArray(payload?.athletes) ? payload.athletes : []
  const flat = raw.flatMap((a) => (Array.isArray(a?.items) ? a.items : [a]))
  return flat
    .filter((a) => a && /^\d+$/.test(String(a.id ?? '')) && typeof a.displayName === 'string')
    .map((a) => ({ id: String(a.id), displayName: a.displayName as string }))
}

/**
 * ESPN athlete id for a player name, or null. Uses the strict prop-ledger
 * matcher: exact normalized name, else a single unambiguous loose match —
 * never a guess, so a same-name collision yields no photo rather than the
 * wrong one.
 */
export function athleteIdFor(athletes: RosterAthlete[], name: string): string | null {
  if (!name) return null
  return findAthleteByName(athletes, name)?.id ?? null
}
