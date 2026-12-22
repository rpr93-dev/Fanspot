/**
 * League standings normalization. ESPN v2 standings shapes vary per sport;
 * this module translates entries into StandingRow (see models.ts) and groups
 * them by conference/division using the static teams table.
 */

import { teams } from '@/data/teams'
import { getEspnAbbr } from '@/lib/providers/espn'
import type { SportKey, StandingRow } from '@/lib/models'

/** ESPN abbreviation (+sport) -> static team record. */
function teamLookup(): Map<string, (typeof teams)[number]> {
  const m = new Map<string, (typeof teams)[number]>()
  for (const t of teams) {
    m.set(`${t.sport}:${getEspnAbbr(t.id, t.abbreviation).toUpperCase()}`, t)
  }
  return m
}

let lookupCache: Map<string, (typeof teams)[number]> | null = null
function lookup(): Map<string, (typeof teams)[number]> {
  if (!lookupCache) lookupCache = teamLookup()
  return lookupCache
}

export function statMapOf(stats: any[]): Record<string, string> {
  const m: Record<string, string> = {}
  if (!Array.isArray(stats)) return m
  for (const s of stats) {
    if (s?.name != null && s?.displayValue != null) m[String(s.name)] = String(s.displayValue)
  }
  return m
}

function numOrNull(v: string | undefined): number | null {
  if (v == null || v === '' || v === '-') return null
  const n = parseFloat(v)
  return Number.isFinite(n) ? n : null
}

function recordOf(sport: SportKey, stats: Record<string, string>): string {
  const w = stats.wins ?? ''
  const l = stats.losses ?? ''
  if (sport === 'NFL') {
    const t = stats.ties ?? '0'
    return `${w}-${l}${t !== '0' ? `-${t}` : ''}`
  }
  if (sport === 'NHL') {
    const otl = stats.overtimeLosses ?? stats.otLosses ?? '0'
    return `${w}-${l}-${otl}`
  }
  return `${w}-${l}`
}

/**
 * Translate ESPN v2 `children` (conference groups with entries) into flat
 * normalized rows. Unknown abbreviations still produce a row (graceful) but
 * without conference/division grouping keys.
 */
export function normalizeStandingsChildren(children: any[], sport: SportKey): StandingRow[] {
  const rows: StandingRow[] = []
  const lk = lookup()
  for (const child of Array.isArray(children) ? children : []) {
    const entries: any[] = child?.standings?.entries ?? []
    for (const entry of entries) {
      const team = entry?.team ?? {}
      const abbr = String(team.abbreviation ?? '').toUpperCase()
      if (!abbr) continue
      const stats = statMapOf(entry?.stats)
      const match = lk.get(`${sport}:${abbr}`)
      const wins = numOrNull(stats.wins) != null ? parseInt(stats.wins, 10) : null
      const losses = numOrNull(stats.losses) != null ? parseInt(stats.losses, 10) : null
      const ties = stats.ties != null && stats.ties !== '' ? parseInt(stats.ties, 10) : null
      const goalsFor = numOrNull(stats.pointsFor)
      const goalsAgainst = numOrNull(stats.pointsAgainst)
      const goalDiff = goalsFor != null && goalsAgainst != null ? goalsFor - goalsAgainst : null
      rows.push({
        abbr,
        name: String(team.displayName ?? abbr),
        logo: String(team.logos?.[0]?.href ?? ''),
        teamId: match?.id ?? '',
        conference: match?.conference ?? '',
        division: match?.division ?? '',
        wins: Number.isFinite(wins) ? wins : null,
        losses: Number.isFinite(losses) ? losses : null,
        ties: ties != null && Number.isFinite(ties) ? ties : null,
        pct: numOrNull(stats.winPercent),
        extra: {
          ...stats,
          record: recordOf(sport, stats),
          // ESPN ships goals for/against, not the differential the NHL hub's
          // description promises — derive it here so the column has a source.
          ...(goalDiff != null ? { goalDifferential: `${goalDiff > 0 ? '+' : ''}${goalDiff}` } : {}),
        },
      })
    }
  }
  return rows
}

export interface StandingGroup {
  name: string
  divisions: { name: string; teams: StandingRow[] }[]
}

function pctOf(r: StandingRow): number {
  if (r.pct != null) return r.pct
  const ties = r.ties ?? 0
  const games = (r.wins ?? 0) + (r.losses ?? 0) + ties
  return games > 0 ? ((r.wins ?? 0) + ties / 2) / games : 0
}

/**
 * ESPN's conference seed already applies the league's tiebreakers, so it decides. Without
 * one (the scoreboard fallback) use points where there is no win percentage (NHL), else pct.
 */
export function compareStandings(a: StandingRow, b: StandingRow): number {
  const seedA = numOrNull(a.extra.playoffSeed)
  const seedB = numOrNull(b.extra.playoffSeed)
  if (seedA != null && seedB != null && seedA !== seedB) return seedA - seedB
  const ptsA = a.pct == null ? numOrNull(a.extra.points) : null
  const ptsB = b.pct == null ? numOrNull(b.extra.points) : null
  if (ptsA != null && ptsB != null && ptsA !== ptsB) return ptsB - ptsA
  return pctOf(b) - pctOf(a)
}

export type PlayoffSpot = 'in' | 'play-in'

/**
 * Who would be in if the season ended today, by abbreviation. This is a position, not a
 * clinch. NFL: 7 per conference. NBA: 6, then 7-10 in the play-in. MLB: 6 per league.
 * NHL: top 3 of each division, then the next 2 in the conference.
 */
export function playoffSpots(sport: SportKey, rows: StandingRow[]): Map<string, PlayoffSpot> {
  const spots = new Map<string, PlayoffSpot>()
  const started = rows.some((r) => (r.wins ?? 0) + (r.losses ?? 0) > 0)
  const seeded = rows.filter((r) => numOrNull(r.extra.playoffSeed) != null).sort(compareStandings)
  if (!started) return spots
  if (sport === 'NHL') {
    for (const conf of new Set(seeded.map((r) => r.conference))) {
      const inDivision: Record<string, number> = {}
      let wildCards = 0
      for (const r of seeded.filter((x) => x.conference === conf)) {
        inDivision[r.division] = (inDivision[r.division] ?? 0) + 1
        if (inDivision[r.division] <= 3 || wildCards++ < 2) spots.set(r.abbr, 'in')
      }
    }
    return spots
  }
  const direct = sport === 'NFL' ? 7 : 6
  for (const r of seeded) {
    const seed = Number(r.extra.playoffSeed)
    if (seed <= direct) spots.set(r.abbr, 'in')
    else if (sport === 'NBA' && seed <= 10) spots.set(r.abbr, 'play-in')
  }
  return spots
}

/** Group rows by conference/division, in standings order. */
export function groupStandingsRows(rows: StandingRow[]): StandingGroup[] {
  const sorted = [...rows].sort(compareStandings)
  const conferences = [...new Set(sorted.map((r) => r.conference).filter(Boolean))].sort()
  const groups = conferences.map((conf) => {
    const confTeams = sorted.filter((r) => r.conference === conf)
    const divisions = [...new Set(confTeams.map((r) => r.division).filter(Boolean))].sort()
    return {
      name: conf,
      divisions: divisions.map((div) => ({
        name: div,
        teams: confTeams.filter((r) => r.division === div),
      })),
    }
  })
  // Rows without grouping keys (unknown teams) still surface, ungrouped.
  const orphans = sorted.filter((r) => !r.conference)
  if (orphans.length > 0) groups.push({ name: '', divisions: [{ name: '', teams: orphans }] })
  return groups
}

export interface StandingColumn {
  key: string
  label: string
}

/**
 * Per-sport table columns. Keys resolve against StandingRow.extra
 * ('record' is the computed W-L[-T]); missing values render as '–'.
 */
export const STANDINGS_COLUMNS: Record<SportKey, StandingColumn[]> = {
  NFL: [
    { key: 'record', label: 'W-L-T' },
    { key: 'winPercent', label: 'PCT' },
    { key: 'pointsFor', label: 'PF' },
    { key: 'pointsAgainst', label: 'PA' },
    { key: 'streak', label: 'STRK' },
  ],
  NBA: [
    { key: 'record', label: 'W-L' },
    { key: 'winPercent', label: 'PCT' },
    { key: 'gamesBehind', label: 'GB' },
    { key: 'streak', label: 'STRK' },
  ],
  NHL: [
    { key: 'record', label: 'W-L-OTL' },
    { key: 'points', label: 'PTS' },
    { key: 'gamesPlayed', label: 'GP' },
    { key: 'pointsFor', label: 'GF' },
    { key: 'pointsAgainst', label: 'GA' },
    { key: 'goalDifferential', label: 'GD' },
    { key: 'streak', label: 'STRK' },
  ],
  MLB: [
    { key: 'record', label: 'W-L' },
    { key: 'winPercent', label: 'PCT' },
    { key: 'gamesBehind', label: 'GB' },
    { key: 'streak', label: 'STRK' },
    { key: 'Last Ten Games', label: 'L10' },
  ],
  // F1 uses its own standings feed; keys here only satisfy the shared shape.
  F1: [
    { key: 'points', label: 'PTS' },
    { key: 'wins', label: 'W' },
    { key: 'record', label: 'W-P' },
  ],
}
