import { NextResponse } from 'next/server'
import { fetchOrCache } from '@/lib/cache/cacheService'
import { TTL } from '@/lib/cache/ttl'
import { invalidParam, isKnownEspnSport, isValidEventId } from '@/lib/api-validation'
import { findFanspotTeam, normalizeSportKey, SPORT_SLUGS } from '@/lib/models'
import { espnSportMap } from '@/lib/providers/espn'
import { leadersSeasonYear } from '@/lib/leaders'
import { espnFetch } from '@/lib/espn-fetch'
import { MLB_PITCHER_POSITIONS, rosterStatColumns } from '@/lib/roster-stats'

async function fetchJson(url: string): Promise<any | null> {
  for (const delay of [0, 600]) {
    if (delay) await new Promise((r) => setTimeout(r, delay))
    try {
      const res = await espnFetch(url, { signal: AbortSignal.timeout(10000) })
      if (res.ok) return await res.json()
      if (res.status === 404) return null
    } catch {
      /* retry once */
    }
  }
  return null
}

/** ESPN sends nonsense in these, e.g. Mahomes: avgGain 3394.7 in 2025, ESPNQBRating 4881 in 2026. */
const BROKEN_NFL_STATS = /^(avgGain|ESPN\w+Rating)$/

function flattenStats(categories: any[], keepZeros = false): { name: string; label: string; stats: { key: string; label: string; value: string }[] }[] {
  const out: { name: string; label: string; stats: { key: string; label: string; value: string }[] }[] = []
  for (const cat of Array.isArray(categories) ? categories : []) {
    const stats = (Array.isArray(cat?.stats) ? cat.stats : [])
      .filter((s: any) => s?.name != null && !BROKEN_NFL_STATS.test(s.name) && (s?.displayValue ?? s?.value) != null)
      .map((s: any) => ({
        key: String(s.name),
        label: String(s.shortDisplayName ?? s.displayName ?? s.abbreviation ?? s.name),
        value: String(s.displayValue ?? s.value),
      }))
    // Drop all-zero categories: a WR's "Passing" table of zeros (or a
    // lineman's receiving line) is noise, never signal.
    if (stats.length > 0 && (keepZeros || stats.some((s: { value: string }) => !isZeroValue(s.value)))) {
      out.push({
        name: String(cat?.name ?? 'stats'),
        label: String(cat?.displayName ?? cat?.shortDisplayName ?? cat?.name ?? 'Stats'),
        stats,
      })
    }
  }
  return out
}

/** True for "0", "0.0", "0.00", "0%" — unparseable strings count as signal. */
function isZeroValue(v: string): boolean {
  const t = v.trim().replace(/,/g, '').replace(/%$/, '')
  if (t === '') return true
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return false
  return parseFloat(t) === 0
}

/**
 * Stat categories that matter for a position, best first. Positions mean different
 * things per league ("G" is a guard, a goalie or a lineman; "C" a center or a catcher).
 */
const NFL_DEFENSE = ['defensive', 'defensiveInterceptions', 'general']
const NFL_CATEGORIES: Record<string, string[]> = {
  QB: ['passing', 'rushing'],
  RB: ['rushing', 'receiving'], FB: ['rushing', 'receiving'],
  WR: ['receiving', 'rushing'], TE: ['receiving'],
  K: ['kicking', 'scoring'], PK: ['kicking', 'scoring'], P: ['punting'],
  DE: NFL_DEFENSE, DT: NFL_DEFENSE, NT: NFL_DEFENSE,
  LB: NFL_DEFENSE, OLB: NFL_DEFENSE, MLB: NFL_DEFENSE, ILB: NFL_DEFENSE,
  CB: NFL_DEFENSE, S: NFL_DEFENSE, SS: NFL_DEFENSE, FS: NFL_DEFENSE,
}

function categoriesFor(sport: string, pos: string): string[] {
  if (sport === 'NBA') return ['offensive', 'general', 'defensive']
  // ESPN files goaltending under "defensive" and a goalie's wins under "general".
  if (sport === 'NHL') return pos === 'G' ? ['defensive', 'general'] : ['offensive', 'general', 'defensive']
  if (sport === 'MLB') return MLB_PITCHER_POSITIONS.has(pos) ? ['pitching', 'fielding'] : ['batting', 'fielding']
  return NFL_CATEGORIES[pos] ?? ['general']
}

/** Stats by key. ESPN reuses keys across categories (a QB's and a defender's `sacks`), so the position's own win. */
function flatStats(rawCategories: any[], order: string[]): Record<string, string> {
  const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length)
  const flat: Record<string, string> = {}
  for (const cat of flattenStats(rawCategories, true).sort((a, b) => rank(a.name) - rank(b.name))) {
    for (const s of cat.stats) flat[s.key] ??= s.value
  }
  return flat
}

/** Lead stats: the roster page's columns for the position; games played when it has none (linemen). */
function headlineFor(sport: string, pos: string, season: Record<string, string>) {
  const columns = rosterStatColumns(sport, pos)
  return {
    keys: (columns.length ? columns : [{ key: 'gamesPlayed', label: 'GP' }])
      .map((c) => ({ ...c, value: season[c.key] ?? null })),
  }
}
const NON_SUMMABLE_RE = /avg|pct|rating|long|pergame|pressor|share|^(ERA|WHIP|OPS|QBR|innings)$|[a-z]Per[A-Z]/i

/** Honest career totals: sum plain-numeric season totals from pastSeasons. */
function sumCareer(
  pastSeasons: { season: number | null; summary: Record<string, string> }[],
): { range: [number, number] | null; sums: Record<string, string> } {
  const seasons = pastSeasons.map((p) => p.season).filter((s): s is number => s != null)
  const range: [number, number] | null =
    seasons.length > 0 ? [Math.min(...seasons), Math.max(...seasons)] : null
  const sums: Record<string, string> = {}
  const keys = new Set<string>()
  for (const p of pastSeasons) for (const k of Object.keys(p.summary)) keys.add(k)
  for (const key of keys) {
    if (NON_SUMMABLE_RE.test(key)) continue
    let total = 0
    let ok = false
    for (const p of pastSeasons) {
      const v = p.summary[key]
      if (v == null) continue
      const t = v.trim().replace(/,/g, '')
      if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) {
        ok = false
        break
      }
      total += parseFloat(t)
      ok = true
    }
    if (ok) sums[key] = total % 1 === 0 ? String(total) : total.toFixed(1)
  }
  return { range, sums }
}

/**
 * Player profile: bio + current-season stats + past-season totals, all from
 * the ESPN core API via the athlete's own self-describing $refs. Sections
 * that fail to resolve come back null — the page renders what exists.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const sportParam = searchParams.get('sport')
  const id = searchParams.get('id')

  if (!sportParam || !id) {
    return NextResponse.json({ error: 'MISSING_PARAM', message: 'Missing sport or id' }, { status: 400 })
  }
  if (!isKnownEspnSport(sportParam)) {
    return invalidParam('sport must be one of NFL, NBA, NHL, MLB')
  }
  if (!isValidEventId(id)) {
    return invalidParam('id must be numeric')
  }
  const sport = normalizeSportKey(sportParam)!
  const [sportName, leagueName] = espnSportMap[sport].split('/')

  try {
    const athlete = await fetchOrCache(
      `player:athlete:${sport}:${id}`,
      TTL.ROSTER,
      () =>
        fetchJson(`https://sports.core.api.espn.com/v2/sports/${sportName}/leagues/${leagueName}/athletes/${encodeURIComponent(id)}?lang=en&region=us`),
    )
    if (!athlete) {
      return NextResponse.json({ error: 'PLAYER_NOT_FOUND', message: 'Player not found' }, { status: 404 })
    }

    const teamRef: string | null = typeof athlete.team?.['$ref'] === 'string' ? athlete.team['$ref'] : null
    const teamJson = teamRef
      ? await fetchOrCache(`player:team:${sport}:${teamRef}`, TTL.ROSTER, () => fetchJson(teamRef))
      : null
    const teamAbbr: string | null =
      typeof teamJson?.abbreviation === 'string' ? teamJson.abbreviation.toUpperCase() : null
    const fanspotTeam = teamAbbr ? findFanspotTeam(sport, teamAbbr) : null

    const logRef: string | null =
      typeof athlete.statisticslog?.['$ref'] === 'string' ? athlete.statisticslog['$ref'] : null

    const [seasonJson, logJson] = await Promise.all([
      fetchOrCache(`player:season:${sport}:${id}`, TTL.STANDINGS, () =>
        fetchJson(
          `https://sports.core.api.espn.com/v2/sports/${sportName}/leagues/${leagueName}/seasons/${leadersSeasonYear(sport)}/types/2/athletes/${encodeURIComponent(id)}/statistics?lang=en&region=us`,
        ),
      ),
      logRef
        ? fetchOrCache(`player:log:${sport}:${id}`, TTL.ROSTER, () => fetchJson(logRef))
        : Promise.resolve(null),
    ])

    const position: string | null =
      typeof athlete.position?.abbreviation === 'string' ? athlete.position.abbreviation : null
    const pos = (position ?? '').toUpperCase()
    const order = categoriesFor(sport, pos)

    // Past-season totals: resolve each season's `total` statistics ref. After a playoff
    // run that ref points at season type 3, so ask for the regular season explicitly.
    const entries: any[] = Array.isArray(logJson?.entries) ? logJson.entries.slice(0, 5) : []
    const career = await Promise.all(
      entries.map(async (entry) => {
        const seasonRef: string = entry?.season?.['$ref'] ?? ''
        const seasonMatch = /\/seasons\/(\d+)/.exec(seasonRef)
        const season = seasonMatch ? parseInt(seasonMatch[1], 10) : null
        const totalRef: string | null =
          (Array.isArray(entry?.statistics) ? entry.statistics : []).find((s: any) => s?.type === 'total')
            ?.statistics?.['$ref'] ?? null
        let summary: Record<string, string> = {}
        if (totalRef) {
          const total = await fetchJson(totalRef.replace(/\/types\/\d+\//, '/types/2/')).catch(() => null)
          summary = flatStats(total?.splits?.categories, order)
        }
        return { season, summary }
      }),
    )

    const birth = athlete.birthPlace ?? {}
    const rawSeasonCats = seasonJson?.splits?.categories
    const seasonCats = flattenStats(rawSeasonCats)
      .filter((c) => order.includes(c.name))
      .sort((x, y) => order.indexOf(x.name) - order.indexOf(y.name))
    const pastSeasonList = career.filter((c) => c.season != null && Object.keys(c.summary).length > 0)
    const payload = {
      sport,
      player: {
        id,
        name: String(athlete.displayName ?? athlete.fullName ?? 'Unknown Player'),
        shortName: typeof athlete.shortName === 'string' ? athlete.shortName : null,
        teamAbbr,
        teamName: typeof teamJson?.displayName === 'string' ? teamJson.displayName : null,
        teamHref: fanspotTeam ? `/${SPORT_SLUGS[sport]}/${fanspotTeam.id}` : null,
        position,
        jersey: typeof athlete.jersey === 'string' ? athlete.jersey : null,
        headshot: typeof athlete.headshot?.href === 'string' ? athlete.headshot.href : null,
        age: athlete.age != null ? String(athlete.age) : null,
        height: typeof athlete.displayHeight === 'string' ? athlete.displayHeight : null,
        weight: typeof athlete.displayWeight === 'string' ? athlete.displayWeight : null,
        birthplace: birth.city ? `${birth.city}${birth.state ? `, ${birth.state}` : ''}` : null,
        draft: typeof athlete.draft?.displayText === 'string' ? athlete.draft.displayText : null,
        experience: typeof athlete.experience?.years === 'number' ? athlete.experience.years : null,
        status: typeof athlete.status?.name === 'string' ? athlete.status.name : null,
      },
      season: seasonJson ? { year: leadersSeasonYear(sport), categories: seasonCats } : null,
      headline: headlineFor(sport, pos, flatStats(rawSeasonCats, order)),
      careerSums: sumCareer(pastSeasonList),
      pastSeasons: pastSeasonList,
      updatedAt: new Date().toISOString(),
    }
    return NextResponse.json(payload, {
      headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=1800' },
    })
  } catch (err) {
    console.error('[player] request failed:', err)
    return NextResponse.json({ error: 'PLAYER_UNAVAILABLE', message: 'Unable to load player' }, { status: 500 })
  }
}
