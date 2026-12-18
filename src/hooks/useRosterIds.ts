'use client'
import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api-base'
import { athleteIdFor, rosterAthletes, type RosterAthlete } from '@/lib/rosterIds'

/**
 * Loads both teams' ESPN rosters and returns `idFor(name)` → ESPN athlete id
 * (or null) for headshots on tables that only carry player names. A failed
 * roster just means initials instead of photos.
 */
export function useRosterIds(sport: string, abbrs: (string | null | undefined)[]) {
  const [athletes, setAthletes] = useState<RosterAthlete[]>([])
  const key = abbrs.filter(Boolean).join(',')
  useEffect(() => {
    if (!sport || !key) return
    let cancelled = false
    Promise.all(
      key.split(',').map((abbr) =>
        apiFetch(`/api/roster?sport=${encodeURIComponent(sport.toUpperCase())}&team=${encodeURIComponent(abbr)}`)
          .then((r) => (r.ok ? r.json() : null))
          .then(rosterAthletes)
          .catch(() => [] as RosterAthlete[]),
      ),
    ).then((lists) => {
      if (!cancelled) setAthletes(lists.flat())
    })
    return () => { cancelled = true }
  }, [sport, key])
  return useCallback((name: string) => athleteIdFor(athletes, name), [athletes])
}
