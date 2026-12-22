/**
 * Pregame preview, parsed from ESPN's event `summary` (pure, client-safe).
 * Feeds the Tonight desk's game preview: who's out, season leaders, recent
 * form, the DraftKings line and team-tagged news. Every field is optional in
 * the feed, so each parser returns [] / null rather than inventing values.
 */
import { isRosterOut } from './injury'

export interface PreviewPlayer {
  id: string | null
  name: string
  headshot: string | null
}
export interface PreviewInjury extends PreviewPlayer {
  status: string
  detail: string | null
}
export interface PreviewLeader extends PreviewPlayer {
  category: string
  value: string
  label: string
}
export interface PreviewForm {
  result: 'W' | 'L' | 'T' | null
  opponent: string
  opponentLogo: string | null
  atVs: string
  score: string
  date: string
}
export interface PreviewTeam {
  teamId: string
  abbr: string
  injuries: PreviewInjury[]
  leaders: PreviewLeader[]
  form: PreviewForm[]
}
export interface PreviewNews {
  headline: string
  url: string
  published: string | null
  teamIds: string[]
}
export interface GamePreview {
  teams: PreviewTeam[]
  odds: {
    provider: string
    details: string | null
    overUnder: number | null
    awayMoneyline: number | null
    homeMoneyline: number | null
  } | null
  seriesSummary: string | null
  news: PreviewNews[]
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function player(a: any): PreviewPlayer {
  return {
    id: str(a?.id),
    name: str(a?.displayName) ?? str(a?.fullName) ?? 'Unknown',
    headshot: str(a?.headshot?.href),
  }
}

/** Season leaders, one entry per player, without anyone out, on injured reserve or doubtful. */
export function playersToWatch(team: PreviewTeam | undefined): PreviewLeader[] {
  const key = (p: PreviewPlayer) => p.id ?? p.name
  const skip = new Set((team?.injuries ?? []).filter((p) => isRosterOut(p.status) || /\bout\b|\bIL\b/i.test(p.status)).map(key))
  return (team?.leaders ?? []).filter((l) => {
    if (skip.has(key(l))) return false
    skip.add(key(l))
    return true
  })
}

export function parseGamePreview(sum: any): GamePreview {
  const comp = sum?.header?.competitions?.[0]
  const competitors: any[] = comp?.competitors ?? []
  const teamIds = competitors.map((c) => String(c?.team?.id ?? '')).filter(Boolean)

  const teams: PreviewTeam[] = competitors.map((c) => {
    const id = String(c?.team?.id ?? '')
    const abbr = str(c?.team?.abbreviation) ?? ''
    const injBlock = (sum?.injuries ?? []).find((b: any) => String(b?.team?.id ?? '') === id)
    const injuries: PreviewInjury[] = (injBlock?.injuries ?? []).map((i: any) => ({
      ...player(i?.athlete),
      status: str(i?.status) ?? 'Listed',
      detail: str(i?.details?.type) ?? null,
    }))
    const leadBlock = (sum?.leaders ?? []).find((b: any) => String(b?.team?.id ?? '') === id)
    const leaders: PreviewLeader[] = (leadBlock?.leaders ?? [])
      .map((cat: any) => {
        const top = cat?.leaders?.[0]
        if (!top?.athlete) return null
        return {
          ...player(top.athlete),
          category: str(cat?.displayName) ?? str(cat?.name) ?? '',
          value: str(top?.displayValue) ?? str(top?.mainStat?.value) ?? '',
          label: str(top?.mainStat?.label) ?? '',
        }
      })
      .filter((x: PreviewLeader | null): x is PreviewLeader => x != null && x.value !== '')
    const formBlock = (sum?.lastFiveGames ?? []).find((b: any) => String(b?.team?.id ?? '') === id)
    const form: PreviewForm[] = (formBlock?.events ?? []).map((e: any) => ({
      result: e?.gameResult === 'W' || e?.gameResult === 'L' || e?.gameResult === 'T' ? e.gameResult : null,
      opponent: str(e?.opponent?.abbreviation) ?? '',
      opponentLogo: str(e?.opponent?.logo),
      atVs: str(e?.atVs) ?? '',
      score: str(e?.score) ?? '',
      date: str(e?.gameDate) ?? '',
    }))
    return { teamId: id, abbr, injuries, leaders, form }
  })

  const pc = (sum?.pickcenter ?? [])[0]
  const odds = pc
    ? {
        provider: str(pc?.provider?.name) ?? 'Sportsbook',
        details: str(pc?.details),
        overUnder: num(pc?.overUnder),
        awayMoneyline: num(pc?.awayTeamOdds?.moneyLine),
        homeMoneyline: num(pc?.homeTeamOdds?.moneyLine),
      }
    : null

  const series = (sum?.seasonseries ?? [])[0]
  const seriesSummary = series ? str(series.summary) : null

  const news: PreviewNews[] = (sum?.news?.articles ?? [])
    .map((a: any) => ({
      headline: str(a?.headline) ?? '',
      url: str(a?.links?.web?.href) ?? '',
      published: str(a?.published),
      teamIds: (a?.categories ?? []).filter((c: any) => c?.type === 'team').map((c: any) => String(c?.teamId ?? c?.team?.id ?? '')),
    }))
    .filter((n: PreviewNews) => n.headline && n.url)
  // Stories tagged with either team first; league news only as filler.
  const tagged = news.filter((n) => n.teamIds.some((t) => teamIds.includes(t)))
  const rest = news.filter((n) => !tagged.includes(n))

  return { teams, odds, seriesSummary, news: [...tagged, ...rest].slice(0, 6) }
}

/** Implied win chances from two American moneylines with the margin removed. */
export function fairChances(awayMl: number | null, homeMl: number | null): { away: number; home: number } | null {
  if (awayMl == null || homeMl == null || awayMl === 0 || homeMl === 0) return null
  const imp = (ml: number) => (ml < 0 ? -ml / (-ml + 100) : 100 / (ml + 100))
  const a = imp(awayMl)
  const h = imp(homeMl)
  return { away: a / (a + h), home: h / (a + h) }
}
