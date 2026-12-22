import { NextResponse } from 'next/server'
import { espnSportMap } from '@/lib/providers/espn'
import { invalidParam, isKnownEspnSport, isValidEventId } from '@/lib/api-validation'
import { extractLastPlay } from '@/lib/lastPlay'
import { fetchGameSummary } from '@/lib/gameSummary'
import { getCached, setCached, isFresh } from '@/lib/cache/cacheService'
import { TTL } from '@/lib/cache/ttl'

const FINAL_HEADERS = { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' }

const reservedKeys = new Set(['athlete', 'stats', 'statistics', 'displayValue', 'value', 'team', 'id', 'uid', 'guid', 'type', 'slug', 'sequence'])

const statIdKeys = ['name', 'label', 'abbreviation', 'displayName', 'key', 'id']
const statValKeys = ['displayValue', 'value', 'stat', 'number']

function extractStats(a: any, categoryName?: string): Record<string, string> {
  const stats: Record<string, string> = {}

  const addEntry = (key: string, val: any) => {
    const v = val?.displayValue ?? val?.value ?? val
    if (key && v !== undefined && v !== null && v !== '') {
      stats[String(key)] = String(v)
    }
  }

  // Sources to check (a.values handled by category-level pairing, not here)
  const sources = [a?.stats, a?.statistics]

  for (const source of sources) {
    if (source == null) continue

    // Array source: [{ name, displayValue }, ...]
    if (Array.isArray(source)) {
      for (let i = 0; i < source.length; i++) {
        const entry = source[i]
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const key = statIdKeys.reduce((found, k) => found || (entry as any)?.[k], '')
          if (key) {
            const val = statValKeys.reduce((found, k) => found ?? (entry as any)?.[k], undefined)
            addEntry(key, val)
          } else {
            addEntry(categoryName ?? `__c${i}`, entry)
          }
        }
      }
      // Return for any array source — don't fall through to metadata fallbacks
      return stats
    }

    // Object source: { statName: { displayValue, value } }
    if (typeof source === 'object' && !Array.isArray(source)) {
      for (const key of Object.keys(source)) {
        addEntry(key, (source as any)[key])
      }
      if (Object.keys(stats).length > 0) return stats
    }
  }

  // Category-level stat: a.displayValue / a.value
  const dv = a?.displayValue ?? a?.value
  if (dv !== undefined && dv !== null && categoryName) {
    stats[categoryName] = String(dv)
    return stats
  }

  // Direct properties on a (catches flattened stats like a.completions = "21")
  for (const key of Object.keys(a ?? {})) {
    if (reservedKeys.has(key)) continue
    const val = a[key]
    if (val != null && (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean')) {
      stats[key] = String(val)
    }
  }

  return stats
}

const mlbKeyStatNames = new Set([
  'atBats', 'runs', 'hits', 'runsBattedIn', 'homeRuns', 'walks', 'strikeouts',
  'stolenBases', 'caughtStealing', 'battingAvg', 'onBasePct', 'sluggingPct', 'ops',
  'inningsPitched', 'hits', 'earnedRuns', 'strikeouts', 'walks', 'homeRuns',
  'era', 'whip', 'wins', 'losses', 'saves', 'blownSaves',
  'errors', 'fieldingPct',
])

function flattenTeamStats(stats: any[]): { name: string; displayValue: string; abbreviation: string }[] {
  const result: { name: string; displayValue: string; abbreviation: string }[] = []
  for (const s of stats) {
    if (s.stats && Array.isArray(s.stats) && s.stats.length > 0 && typeof s.stats[0] === 'object' && s.stats[0] !== null && 'name' in s.stats[0]) {
      for (const inner of s.stats) {
        result.push({
          name: inner.name ?? '',
          displayValue: inner.displayValue ?? '',
          abbreviation: inner.abbreviation ?? '',
        })
      }
    } else if (s.name && s.displayValue) {
      result.push({
        name: s.name ?? '',
        displayValue: s.displayValue ?? '',
        abbreviation: s.abbreviation ?? '',
      })
    }
  }
  return result
}

function extractLinescores(teamData: any): number[] {
  const raw = teamData?.linescores
  if (!raw || !Array.isArray(raw)) return []
  return raw.map((ls: any) => {
    if (typeof ls === 'number') return ls
    if (typeof ls === 'string') return parseInt(ls, 10) || 0
    if (typeof ls === 'object' && ls !== null) {
      const v = ls.value ?? ls.displayValue
      if (typeof v === 'number') return v
      if (typeof v === 'string') return parseInt(v, 10) || 0
    }
    return 0
  })
}

function extractHeaderLinescores(competitor: any): number[] {
  const raw = competitor?.linescores
  if (!raw || !Array.isArray(raw)) return []
  return raw.map((ls: any) => {
    if (typeof ls === 'number') return ls
    if (typeof ls === 'object' && ls !== null) {
      const v = ls.value ?? ls.displayValue
      if (typeof v === 'number') return v
      if (typeof v === 'string') return parseInt(v, 10) || 0
    }
    return 0
  })
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sport = searchParams.get('sport')
  const eventId = searchParams.get('eventId')

  if (!sport || !eventId) {
    return NextResponse.json({ error: 'Missing sport or eventId' }, { status: 400 })
  }
  if (!isKnownEspnSport(sport)) {
    return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  }
  if (!isValidEventId(eventId)) {
    return invalidParam('eventId must be numeric')
  }

  const espnPath = espnSportMap[sport.toUpperCase()]
  if (!espnPath) {
    return NextResponse.json({ error: 'Invalid sport' }, { status: 400 })
  }

  try {
    const cacheKey = `box-score:${sport.toUpperCase()}:${eventId}`
    const peek = getCached<any>(cacheKey)
    if (peek && isFresh(peek.ts, TTL.BOX_SCORE)) return NextResponse.json(peek.data, { headers: FINAL_HEADERS })

    const fetchSummary = async (fresh: boolean): Promise<any | null> => {
      const isNba = sport.toUpperCase() === 'NBA'
      try {
        const summary = await fetchGameSummary(espnPath, eventId, fresh)
        if (summary || !isNba) return summary
      } catch (err) {
        if (!isNba) throw err
      }
      // Summer League games live under the nba-summer path.
      return fetchGameSummary('basketball/nba-summer', eventId, fresh)
    }

    // ESPN occasionally serves a thin summary (no teams/players yet) for games
    // that are live or final — one quick retry before accepting a partial body.
    let data: any = null
    let statusType: any = null
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 600))
      data = await fetchSummary(attempt > 0)
      if (!data) break
      statusType = data?.header?.competitions?.[0]?.status?.type ?? null
      const started = statusType?.state === 'in' || statusType?.completed === true
      const teamsPresent = Array.isArray(data?.boxscore?.teams) && data.boxscore.teams.length > 0
      const playersPresent =
        Array.isArray(data?.boxscore?.players) &&
        data.boxscore.players.some((p: any) => (p.statistics ?? []).some((c: any) => (c.athletes ?? []).length > 0))
      if (!started || (teamsPresent && playersPresent)) break
    }
    if (!data) {
      return NextResponse.json({ error: 'GAME_NOT_FOUND', message: 'Game not found' }, { status: 404 })
    }

    const boxscore = data?.boxscore
    if (!boxscore) {
      return NextResponse.json({ boxScore: null })
    }

    let teams: any[] = []
    let playerStats: any[] = []

    try {
      const headerCompetitors = data?.header?.competitions?.[0]?.competitors ?? []
      teams = (boxscore.teams ?? []).map((t: any) => {
        const abbr = t.team?.abbreviation ?? ''
        const headerComp = headerCompetitors.find(
          (c: any) => (c.team?.abbreviation ?? '').toUpperCase() === abbr.toUpperCase()
        )
        let linescores = extractLinescores(t)
        if (linescores.length === 0 && headerComp) {
          linescores = extractHeaderLinescores(headerComp)
        }
        return {
          abbreviation: abbr,
          displayName: t.team?.displayName ?? '',
          logo: t.team?.logo ?? '',
          homeAway: headerComp?.homeAway ?? '',
          // ESPN shape varies: summary header uses a plain string ("0"),
          // other endpoints use { displayValue }. Normalize to { displayValue }.
          score: headerComp?.score != null && headerComp.score !== ''
            ? {
                displayValue:
                  typeof headerComp.score === 'object'
                    ? (headerComp.score.displayValue ?? '')
                    : String(headerComp.score),
              }
            : undefined,
          linescores,
          statistics: flattenTeamStats(t.statistics ?? []).filter(s =>
            sport.toUpperCase() !== 'MLB' || mlbKeyStatNames.has(s.name)
          ),
        }
      })

      playerStats = (boxscore.players ?? []).map((p: any) => {
        const teamAbbr = p.team?.abbreviation ?? teams.find((tt: any) => tt.abbreviation.toUpperCase() === (p.team?.abbreviation ?? '').toUpperCase())?.abbreviation ?? ''
        const categories: any[] = []

          for (const cat of (p.statistics ?? [])) {
            let raw = cat.name ?? cat.label ?? ''
            if (!raw) {
              if (cat.names?.length) {
                const first = cat.names[0]
                if (first === 'IP') raw = 'Pitching'
                else if (first.startsWith('H-AB') || first === 'AB') raw = 'Batting'
                else if (first === 'TC' || first === 'PO') raw = 'Fielding'
                else raw = 'Stats'
              } else {
                continue
              }
            }
          const statNames = new Set<string>()
          const athletes: any[] = []

          // Group athletes by ID — handles both per-athlete and multi-entry formats.
          // Entries without an id are kept as unlinked rows (name + stats still
          // real) rather than dropped, so a thin feed degrades to text.
          const groups = new Map<string, { entry: any; values: string[] }>()
          let anon = 0
          for (const a of (cat.athletes ?? [])) {
            const id = a.athlete?.id != null && a.athlete.id !== '' ? String(a.athlete.id) : `anon-${anon++}`
            if (!groups.has(id)) groups.set(id, { entry: a, values: [] })
            const dv = a.displayValue ?? a.value
            if (dv !== undefined && dv !== null) groups.get(id)!.values.push(String(dv))
          }

          const labels = cat.displayNames?.map((d: any) => d.displayName ?? d.name ?? '') ?? cat.labels ?? []
          const hasMultiValue = Array.from(groups.values()).some(g => g.values.length > 1)

          if (hasMultiValue && labels.length > 0) {
            // Multi-entry grouping format: pair values with displayNames positionally
            for (const [key, group] of groups) {
              const stats: Record<string, string> = {}
              for (let i = 0; i < Math.min(labels.length, group.values.length); i++) {
                if (labels[i] && group.values[i]) stats[labels[i]] = group.values[i]
              }
              for (const l of labels) if (l) statNames.add(l)
              const a = group.entry
              athletes.push({
                id: key.startsWith('anon-') ? null : key,
                displayName: a.athlete?.displayName ?? '',
                jersey: a.athlete?.jersey ?? '',
                position: (typeof a.athlete?.position === 'string' ? a.athlete.position : a.athlete?.position?.abbreviation) ?? '',
                stats,
              })
            }
          } else {
            // Per-athlete format: each entry has its own stats
            for (const a of (cat.athletes ?? [])) {
              const rawId = a.athlete?.id
              const id = rawId != null && rawId !== '' ? String(rawId) : null
              const stats = extractStats(a, raw)
              // Positional pairing: cat.labels / cat.keys / cat.displayNames + a.stats (string array) or a.values
              if (Object.keys(stats).length === 0) {
                const plabels = cat.labels ?? cat.keys ?? cat.displayNames?.map((d: any) => d.displayName ?? d.name ?? '') ?? []
                const values = a.stats ?? a.values ?? []
                if (plabels.length > 0 && values.length > 0) {
                  for (let i = 0; i < Math.min(plabels.length, values.length); i++) {
                    if (plabels[i]) stats[plabels[i]] = String(values[i])
                  }
                }
              }
              for (const key of Object.keys(stats)) statNames.add(key)
              athletes.push({
                id,
                displayName: a.athlete?.displayName ?? '',
                jersey: a.athlete?.jersey ?? '',
                position: (typeof a.athlete?.position === 'string' ? a.athlete.position : a.athlete?.position?.abbreviation) ?? '',
                stats,
              })
            }
          }

          if (athletes.length > 0) {
            // Fallback: use labels/displayNames as column headers when no stat names extracted
            if (statNames.size === 0 && labels.length > 0) {
              for (const l of labels) if (l) statNames.add(l)
            }
            let label = raw.charAt(0).toUpperCase() + raw.slice(1)
            if (raw === 'defensive') label = 'Defense'
            categories.push({ label, statNames: Array.from(statNames), athletes })
          }
        }

        return { teamAbbr, categories }
      })
    } catch (e) {
      console.error('[box-score] Partial extraction error:', e)
    }

    const gameStatus = data?.header?.competitions?.[0]?.status
    const status = gameStatus?.type
    const lastPlay = extractLastPlay(data)

    const payload = {
      boxScore: {
        teams,
        playerStats,
        lastPlay,
        status: status
          ? {
              state: status.state,
              completed: status.completed,
              description: status.description,
              detail: status.detail,
              shortDetail: status.shortDetail,
              displayClock: gameStatus.displayClock,
              period: gameStatus.period,
            }
          : null,
      },
    }
    // Only a complete final is worth keeping; everything else may still change.
    const settled = status?.completed === true && playerStats.some((t) => t.categories.length > 0)
    if (settled) setCached(cacheKey, payload)
    return NextResponse.json(payload, { headers: settled ? FINAL_HEADERS : { 'Cache-Control': 'public, s-maxage=5' } })
  } catch (err) {
    console.error(`[box-score] ${sport} ${eventId} failed:`, err)
    return NextResponse.json({ error: 'BOX_SCORE_UNAVAILABLE', message: 'Unable to load box score' }, { status: 502 })
  }
}
