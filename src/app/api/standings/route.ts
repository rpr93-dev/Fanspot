import { NextResponse } from 'next/server'
import { teams } from '@/data/teams'
import { getEspnAbbr, espnSportMap } from '@/lib/providers/espn'
import { fetchOrCache } from '@/lib/cache/cacheService'
import { invalidParam, isAllowedSport, isValidTeam } from '@/lib/api-validation'
import { TTL } from '@/lib/cache/ttl'
import { espnFetch } from '@/lib/espn-fetch'
import { groupStandingsRows, normalizeStandingsChildren, playoffSpots, type PlayoffSpot } from '@/lib/standings'
import type { SportKey, StandingRow } from '@/lib/models'

interface SlimRow {
  abbr: string
  name: string
  logo: string
  record: string
  conference: string
  division: string
  teamId: string
  /** NHL only: what its table is ranked on. */
  points?: string
  playoff?: PlayoffSpot
}

interface ConferenceGroup {
  name: string
  divisions: { name: string; teams: SlimRow[] }[]
}

function cleanRecord(raw: string | undefined | any[]): string {
  if (typeof raw === 'string' && raw) {
    const parts = raw.split(',')
    const clean = parts[0].trim()
    if (/^\d+-\d+(-\d+)?$/.test(clean)) return clean
    return clean
  }
  return ''
}

/** A row from a bare scoreboard record, for when the standings feed is down. */
function rowFromRecord(sport: string, abbr: string, name: string, record: string, match?: (typeof teams)[number]): StandingRow {
  const [w, l, t] = record.split('-').map((n) => parseInt(n, 10))
  const wins = Number.isFinite(w) ? w : null
  return {
    abbr,
    name,
    logo: `https://a.espncdn.com/i/teamlogos/${sport.toLowerCase()}/500/${abbr.toLowerCase()}.png`,
    teamId: match?.id ?? '',
    conference: match?.conference ?? '',
    division: match?.division ?? '',
    wins,
    losses: Number.isFinite(l) ? l : null,
    ties: Number.isFinite(t) ? t : null,
    pct: null,
    extra: { record, ...(sport.toUpperCase() === 'NHL' && wins != null ? { points: String(wins * 2 + (t || 0)) } : {}) },
  }
}

function slimGroups(sport: SportKey, rows: StandingRow[]): ConferenceGroup[] {
  const spots = playoffSpots(sport, rows)
  return groupStandingsRows(rows)
    .filter((g) => g.name)
    .map((g) => ({
      name: g.name,
      divisions: g.divisions.map((d) => ({
        name: d.name,
        teams: d.teams.map((t) => ({
          abbr: t.abbr, name: t.name, logo: t.logo, teamId: t.teamId, conference: t.conference, division: t.division,
          record: t.extra.record ?? '',
          points: sport === 'NHL' ? t.extra.points : undefined,
          playoff: spots.get(t.abbr),
        })),
      })),
    }))
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sport = searchParams.get('sport')
  const teamId = searchParams.get('team')

  if (!sport || !teamId) {
    return NextResponse.json({ error: 'Missing sport or team' }, { status: 400 })
  }
  if (!isAllowedSport(sport)) {
    return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  }
  if (!isValidTeam(teamId)) {
    return invalidParam('team must be a 2-4 character team abbreviation')
  }

  const espnPath = espnSportMap[sport.toUpperCase()]
  if (!espnPath) {
    return NextResponse.json({ error: 'Invalid sport' }, { status: 400 })
  }

  // Route-level cache: the client polls /api/standings every 120s per tab, and
  // each miss re-downloads the full league standings from ESPN (~151 KB) only
  // to trim it to ~6 KB (F3). Standings change a few times per week, so
  // TTL.STANDINGS absorbs essentially all repeat traffic.
  const payload = await fetchOrCache(
    `standings:${sport.toUpperCase()}:${teamId.toUpperCase()}`,
    TTL.STANDINGS,
    async (): Promise<{ standings: ConferenceGroup[]; teamStanding: string }> => {
      const sportTeams = teams.filter((t) => t.sport === sport.toUpperCase())
      const teamMap = new Map(sportTeams.map((t) => [getEspnAbbr(t.id, t.abbreviation), t]))

      let teamConference = ''
      let teamDivision = ''

      if (teamMap.has(teamId.toUpperCase())) {
        const t = teamMap.get(teamId.toUpperCase())!
        teamConference = t.conference
        teamDivision = t.division
      }

      const standings: StandingRow[] = []

      const now = new Date()
      const year = now.getFullYear()
      const month = now.getMonth() + 1

      const isInSeason = (s: string): boolean => {
        switch (s) {
          case 'NFL': return month >= 8 || month <= 2
          case 'NBA': return month >= 10 || month <= 6
          case 'NHL': return month >= 10 || month <= 6
          case 'MLB': return month >= 3 && month <= 10
          default: return false
        }
      }

      try {
        const res = await espnFetch(`https://site.web.api.espn.com/apis/v2/sports/${espnPath}/standings`,
          { signal: AbortSignal.timeout(15000) }
        )

        if (!res.ok) {
          console.error(`[standings] ESPN v2 standings returned ${res.status} for ${sport}`)
          throw new Error(`ESPN standings returned ${res.status}`)
        }

        const data = await res.json()
        standings.push(...normalizeStandingsChildren(data?.children ?? [], sport.toUpperCase() as SportKey))
      } catch (err) {
        console.error(`[standings] v2 API failed for ${sport}:`, err)

        // Fallback: extract records from scoreboard. NOTE: ESPN rejects date
        // *ranges* (dates=A-B → 400), so sweep single dates instead — records
        // ride on every game, one populated day is enough.
        const dayKey = (d: Date) =>
          `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
        const recentDays = (anchor: Date): string[] => {
          const out: string[] = []
          for (let i = 0; i < 5; i++) {
            const d = new Date(anchor)
            d.setDate(d.getDate() - i)
            out.push(dayKey(d))
          }
          return out
        }
        const fetchFallbackEvents = async (anchors: Date[]): Promise<any[]> => {
          for (const anchor of anchors) {
            for (const day of recentDays(anchor)) {
              try {
                const res = await espnFetch(
                  `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/scoreboard?dates=${day}&limit=300`,
                  { signal: AbortSignal.timeout(15000) },
                )
                if (!res.ok) continue
                const events = (await res.json())?.events ?? []
                if (events.length > 0) return events
              } catch {
                // try the next day
              }
            }
          }
          return []
        }

        // Fallback: extract records from scoreboard
        try {
          if (!isInSeason(sport.toUpperCase())) {
            const seasonYear = sport.toUpperCase() === 'NFL' ? year - 1 : year
            const endMonth = sport.toUpperCase() === 'NFL' ? 1 : 5 // 0-indexed: Feb / Jun

            const events = await fetchFallbackEvents([new Date(seasonYear, endMonth + 1, 0)])
            {
              const seen = new Set<string>()

              for (const event of events) {
                const comps = event.competitions?.[0]?.competitors ?? []
                for (const comp of comps) {
                  const abbr = comp.team?.abbreviation
                  if (!abbr || seen.has(abbr)) continue
                  seen.add(abbr)
                  const recs = comp.records ?? []
                  const overall = Array.isArray(recs) ? recs.find((r: any) => r.name === 'overall') : null
                  const match = teamMap.get(abbr.toUpperCase())
                  standings.push(rowFromRecord(sport, abbr, comp.team.displayName ?? abbr, cleanRecord(overall?.summary ?? ''), match))
                }
              }
            }
          } else {
            const events = await fetchFallbackEvents([now])
            {
              const seen = new Set<string>()

              for (const event of events) {
                const comps = event.competitions?.[0]?.competitors ?? []
                for (const comp of comps) {
                  const abbr = comp.team?.abbreviation
                  if (!abbr || seen.has(abbr)) continue
                  seen.add(abbr)
                  const recs = comp.records ?? []
                  const overall = Array.isArray(recs) ? recs.find((r: any) => r.name === 'overall') : null
                  const match = teamMap.get(abbr.toUpperCase())
                  standings.push(rowFromRecord(sport, abbr, comp.team.displayName ?? abbr, cleanRecord(overall?.summary ?? ''), match))
                }
              }
            }
          }
        } catch (fallbackErr) {
          console.error(`[standings] Scoreboard fallback also failed for ${sport}:`, fallbackErr)
        }
      }

      const grouped = slimGroups(sport.toUpperCase() as SportKey, standings)
      return { standings: grouped, teamStanding: `${teamConference} ${teamDivision}`.trim() }
    }
  )

  return NextResponse.json(
    payload,
    { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } }
  )
}
