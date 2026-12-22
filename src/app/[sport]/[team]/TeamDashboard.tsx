'use client'
import { apiFetch } from '@/lib/api-base'

import { useState, useEffect, useRef, useMemo } from 'react'
import Link from 'next/link'
import { teams, sportConfig, sportPath } from '@/data/teams'
import { notFound } from 'next/navigation'
import { getTeamSchedule, getTeamNews, getEspnAbbr } from '@/lib/sports-api'
import StandingsBox from './StandingsBox'
import NextGamePanel from '@/components/NextGamePanel'
import { FavoriteButton } from '@/components/FavoriteButton'
import AiNalyst from '@/components/AiNalyst'
import FantasyWidget from '@/components/FantasyWidget'
import { PlayerHeadshot } from '@/components/PlayerHeadshot'
import type { EspnEvent } from '@/lib/sports-api'
import type { SportKey } from '@/lib/models'
import { eventSeasonType, isPreseasonEvent, regularSeasonWeek, seasonTypeLabel } from '@/lib/season-types'
import { sportPositionOrder, rosterStatColumns } from '@/lib/roster-stats'
import { GameStatsSection } from '@/components/box-score/GameStatsSection'
import { LinescoreTable, PlayerBoxScore } from '@/components/game/PlayerBoxScore'
import { isGameComplete } from '@/lib/propLedger'
import { luminance, teamAccent, teamAccent2 } from '@/lib/teamColor'

function useTeamDashboard(sport: string, teamId: string, teamName: string) {
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!teamId || !teamName) { setLoading(false); return }
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    // Read by schedule(): the freshest payload decides how long to idle.
    const dataRef = { current: null as any }

    // Clock-aware refetch: a "pre" snapshot must flip to live right after
    // tipoff (the dashboard used to serve its pre-kickoff heroes all game),
    // and a live dashboard keeps its scores moving. Away from gameday the
    // cycle slows to the dashboard's own server-cache cadence so ESPN quota
    // isn't burned off-season.
    function pollInterval(d: any): number {
      const status = (d as any)?.schedule?.upcoming?.competitions?.[0]?.status?.type
      if (status?.state === 'in') return 30_000
      const kickoff = new Date((d as any)?.schedule?.upcoming?.date ?? NaN).getTime()
      if (Number.isFinite(kickoff) && Math.abs(kickoff - Date.now()) < 6 * 60 * 60 * 1000) return 30_000
      return 300_000
    }

    function schedule() {
      if (cancelled) return
      clearTimeout(timer)
      timer = setTimeout(poll, pollInterval(dataRef.current))
    }

    async function poll() {
      if (cancelled) return
      // Background tab: skip the fetch, keep the cycle alive.
      if (!document.hidden) await load()
      else schedule()
    }

    async function load() {
      try {
        const res = await apiFetch(`/api/team/${teamId}/dashboard?sport=${sport}&roster=false`, {
          signal: AbortSignal.timeout(20000),
        })
        if (!res.ok) throw new Error(`Dashboard API returned ${res.status}`)
        const dashboard = await res.json()
        if (cancelled) return
        dataRef.current = dashboard
        setData(dashboard)
        setError(null)
      } catch (err) {
        console.error('[dashboard] Failed to load:', err)
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load team data')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
      schedule()
    }

    load()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [teamId, sport, teamName])

  return { dashboard: data, loading, error }
}

function getTeamLogoUrl(teamAbbr: string, sport: string): string {
  const path = sportPath[sport.toUpperCase()]
  if (!path) return ''
  // TBD postseason placeholders (e.g. "Phillies/Braves") are not real
  // abbreviations — building a URL from them just 404s (see issue #3).
  if (!/^[a-z0-9]{2,4}$/i.test(teamAbbr.trim())) return ''
  return `https://a.espncdn.com/i/teamlogos/${path}/500/${teamAbbr.toLowerCase()}.png`
}

interface StandingsEntry {
  abbr: string
  name: string
  logo: string
  record: string
  conference: string
  division: string
  teamId: string
}

interface DivisionGroup {
  name: string
  teams: StandingsEntry[]
}

interface ConferenceGroup {
  name: string
  divisions: DivisionGroup[]
}

interface OddsTeamInfo {
  name: string
  abbr: string
  moneyline: number
  prob: number
  rawProb: number
  isFavorite: boolean
}

interface OddsInfo {
  our: OddsTeamInfo
  opponent: OddsTeamInfo
  sportsbook: string
  lastUpdated: string
  isHome: boolean
  spread?: number | null
  overUnder?: number | null
}

interface TeamDashboardData {
  upcoming: { date: string; opponent: string; opponentAbbr?: string; opponentLogo: string; location: 'home' | 'away'; venue?: string; isPreseason?: boolean; isLive?: boolean; eventId?: string; eventDate?: string; kickoff?: string; week?: number | null; homeScore?: string; awayScore?: string; homeAbbr?: string; awayAbbr?: string; statusDetail?: string; seasonTypeName?: string } | null
  lastFive: { date: string; eventDate: string; opponent: string; opponentAbbr: string; opponentLogo: string; result: GameResult; score: string; eventId: string; isPreseason?: boolean; seasonTypeName?: string }[]
  oddsInfo: OddsInfo | null
  news: { title: string; source: string; date: string; snippet: string; url: string }[]
  standings: ConferenceGroup[]
  teamStanding: string
  standingsMessage?: string
  spotlightEvent?: EspnEvent | null
  spotlightEventId?: string | null
}

function getGameDetail(event: EspnEvent): string {
  return event.competitions?.[0]?.status?.type?.shortDetail ?? new Date(event.date).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric' })
}

function getShortDate(event: EspnEvent): string {
  return new Date(event.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/**
 * Maps an opponent's ESPN abbreviation (e.g. WSH) to the teams.ts abbreviation the
 * fantasy pipeline uses (e.g. WAS). Falls back to the ESPN abbr when unknown.
 */
function getOpponentFantasyAbbr(opponentEspnAbbr: string, opponentName: string, sport: string): string {
  const match = teams.find((t) => {
    if (t.sport !== sport.toUpperCase()) return false
    return getEspnAbbr(t.id, t.abbreviation) === opponentEspnAbbr || t.name === opponentName
  })
  return match?.abbreviation ?? opponentEspnAbbr
}

/**
 * Odds poll cadence, driven by the game clock:
 *  - live or within an hour of kickoff → 30s (live odds)
 *  - within 24h → hourly
 *  - otherwise → every 6h (preseason/regular-season odds post days ahead and barely
 *    move, so polling more often just burns the sportsbook quota)
 */
function oddsPollInterval(
  upcoming: { id: string; date: string; kickoff?: string } | null,
  isLive: boolean,
): number {
  if (isLive) return 30_000
  const kickoff = upcoming?.kickoff ? new Date(upcoming.kickoff).getTime() : null
  if (!kickoff) return 6 * 60 * 60 * 1000
  const msUntil = kickoff - Date.now()
  if (msUntil <= 60 * 60 * 1000) return 30_000
  if (msUntil <= 24 * 60 * 60 * 1000) return 60 * 60 * 1000
  return 6 * 60 * 60 * 1000
}

function getOpponent(event: EspnEvent, teamAbbr: string, sport: string): { name: string; abbr: string; logo: string; location: 'home' | 'away' } {
  const competitors = event.competitions?.[0]?.competitors ?? []
  const opponent = competitors.find((c) => c.team.abbreviation !== teamAbbr)
  const home = competitors.find((c) => c.homeAway === 'home')
  const isHome = home?.team.abbreviation === teamAbbr
  const oppAbbr = opponent?.team.abbreviation ?? ''
  return {
    name: opponent?.team.displayName ?? 'Unknown',
    abbr: oppAbbr,
    logo: opponent?.team.logo ?? (oppAbbr ? getTeamLogoUrl(oppAbbr, sport) : ''),
    location: isHome ? 'home' : ('away' as 'home' | 'away'),
  }
}

function getScore(event: EspnEvent, teamAbbr: string): string {
  const competitors = event.competitions?.[0]?.competitors ?? []
  const team = competitors.find((c) => c.team.abbreviation === teamAbbr)
  const opp = competitors.find((c) => c.team.abbreviation !== teamAbbr)
  // ESPN score shape varies: plain string ("0") vs { displayValue }.
  const disp = (s: any): string => (s == null ? '' : (typeof s === 'object' ? (s.displayValue ?? '') : String(s)))
  const a = disp(team?.score)
  const b = disp(opp?.score)
  if (!a || !b) return ''
  return `${a}-${b}`
}

type GameResult = 'W' | 'L' | 'T'

function getResult(event: EspnEvent, teamAbbr: string): GameResult {
  const competitors = event.competitions?.[0]?.competitors ?? []
  const team = competitors.find((c) => c.team.abbreviation === teamAbbr)
  if (team?.winner) return 'W'
  // Neither side flagged as winner on a completed game = tie (NFL/preseason).
  const opp = competitors.find((c) => c.team.abbreviation !== teamAbbr)
  return opp?.winner ? 'L' : 'T'
}

const RESULT_STYLE: Record<GameResult, { text: string; bg: string }> = {
  W: { text: 'text-[#06231c]', bg: '#3fcbaf' },
  L: { text: 'text-[#2b0b06]', bg: '#ff6b57' },
  T: { text: 'text-fs-text', bg: 'rgba(255,255,255,0.18)' },
}
const RESULT_EDGE: Record<GameResult, string> = { W: '#3fcbaf', L: '#ff6b57', T: '#8e9cb2' }

const ordinal = (n: number) => {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}

/** Record, division place and recent form, read from data already on the page. */
function teamFacts(data: TeamDashboardData | null, espnAbbr: string) {
  let record: string | undefined
  let divRank: number | undefined
  let divName: string | undefined
  for (const conf of data?.standings ?? []) {
    for (const div of conf.divisions) {
      const i = div.teams.findIndex((t) => t.abbr === espnAbbr)
      if (i >= 0) { record = div.teams[i].record || undefined; divRank = i + 1; divName = div.name }
    }
  }
  const games = data?.lastFive ?? []
  const w = games.filter((g) => g.result === 'W').length
  const l = games.filter((g) => g.result === 'L').length
  const form = games.length ? `${w}-${l}` : undefined
  return { record, divRank, divName, form, results: games.map((g) => g.result) }
}

/** Hero band fill: the team's own colours, with very light ones pulled toward the page navy so white text holds. */
function heroFill(hex: string): string {
  const lum = luminance(hex)
  if (lum > 0.32) return `color-mix(in srgb, ${hex} 58%, #0c1320)`
  if (lum < 0.004) return '#1b2230'
  return hex
}

/** Two-team implied win probability, each side in its own colour. */
function WinProbBar({ ourAbbr, ourProb, ourColor, oppAbbr, oppProb, oppColor }: {
  ourAbbr: string; ourProb: number; ourColor: string; oppAbbr: string; oppProb: number; oppColor: string
}) {
  const total = ourProb + oppProb || 100
  const ourPct = Math.max(4, Math.min(96, (ourProb / total) * 100))
  return (
    <div>
      <div className="flex items-baseline justify-between text-sm mb-2 gap-3">
        <span className="font-semibold" style={{ color: ourColor }}>{ourAbbr} <span className="text-fs-text tabular-nums">{ourProb}%</span></span>
        <span className="text-xs text-fs-muted">Win chance, no-vig</span>
        <span className="font-semibold text-right" style={{ color: oppColor }}><span className="text-fs-text tabular-nums">{oppProb}%</span> {oppAbbr}</span>
      </div>
      <div className="flex h-3 rounded-full overflow-hidden gap-0.5 bg-white/5" role="img" aria-label={`${ourAbbr} ${ourProb}% to win, ${oppAbbr} ${oppProb}%`}>
        <div className="h-full rounded-l-full transition-all duration-500" style={{ width: `${ourPct}%`, background: `linear-gradient(90deg, ${ourColor}aa, ${ourColor})` }} />
        <div className="h-full flex-1 rounded-r-full transition-all duration-500" style={{ background: `linear-gradient(90deg, ${oppColor}, ${oppColor}aa)` }} />
      </div>
    </div>
  )
}

export function TeamDashboard({ sport, teamId, rankings }: { sport: string; teamId: string; rankings?: React.ReactNode }) {

  const [data, setData] = useState<TeamDashboardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [logoFailed, setLogoFailed] = useState(false)

  const [showRoster, setShowRoster] = useState(false)
  const [rosterData, setRosterData] = useState<any[] | null>(null)
  const [rosterLoading, setRosterLoading] = useState(false)
  const [selectedGameId, setSelectedGameId] = useState<string | null>(null)
  const [boxScoreData, setBoxScoreData] = useState<any>(null)
  const [boxScoreLoading, setBoxScoreLoading] = useState(false)
  const [liveBoxScore, setLiveBoxScore] = useState<any>(null)
  const [isLiveGame, setIsLiveGame] = useState(false)
  const [showNextGame, setShowNextGame] = useState(false)
  const [scraperLoading, setScraperLoading] = useState(false)
  const [scraperData, setScraperData] = useState<any>(null)
  const [scraperError, setScraperError] = useState<string | null>(null)
  const [scraperNotPosted, setScraperNotPosted] = useState(false)
  const [hasAutoScraped, setHasAutoScraped] = useState(false)
  const [oddsStatus, setOddsStatus] = useState<'loading' | 'found' | 'none' | 'no-game' | 'error'>('loading')
  const liveGameIdRef = useRef<string | null>(null)
  const upcomingGameRef = useRef<{ id: string; date: string; kickoff?: string } | null>(null)

  const team = teams.find((t) => t.id === teamId && t.sport === sport.toUpperCase())
  const config = sportConfig[sport.toUpperCase()]

  useEffect(() => {
    if (team) document.title = `${team.name} - Fanspot`
  }, [team])

  const { dashboard, loading: dashLoading, error: dashboardError } = useTeamDashboard(sport, teamId, team?.name ?? '')

  const keyActivate = (fn: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() }
  }

  const openNextGameCard = () => {
    if (!data?.upcoming?.eventId && !data?.spotlightEventId) return
    if (data.upcoming?.eventId) {
      if (data.upcoming.isLive) {
        const liveId = data.upcoming.eventId
        setShowNextGame(false)
        setSelectedGameId((cur) => (cur === liveId ? null : (liveId as string)))
      } else {
        setSelectedGameId(null)
        setShowNextGame((v) => !v)
      }
    } else {
      const sid = data.spotlightEventId ?? null
      setShowNextGame(false)
      setSelectedGameId((cur) => (cur === sid ? null : sid))
    }
  }

  const openMobileNextGame = () => {
    if (!data?.upcoming?.eventId) return
    if (data.upcoming.isLive) {
      setShowNextGame(false)
      const liveId = data.upcoming.eventId
      setSelectedGameId((cur) => (cur === liveId ? null : (liveId as string)))
    } else {
      setSelectedGameId(null)
      setShowNextGame((v) => !v)
    }
  }

  useEffect(() => {
    if (dashLoading) return
    if (!dashboard) {
      setLoading(false)
      setData(team ? getFallbackData(team.name, team.sport, getEspnAbbr(team.id, team.abbreviation)) : null)
      return
    }

    const abbr = getEspnAbbr(dashboard.team.id, dashboard.team.abbreviation)
    const schedule = dashboard.schedule
    const schedForState = processScheduleForState(
      { upcoming: schedule.upcoming, lastFive: schedule.lastFive, spotlightEventId: schedule.spotlightEventId },
      abbr,
      dashboard.team.sport
    )

    upcomingGameRef.current = schedForState.upcomingEventId
      ? { id: schedForState.upcomingEventId, date: schedForState.upcomingDate!, kickoff: schedForState.upcoming?.kickoff }
      : null

    const standings = dashboard.standings
    const newsItems = (dashboard.news ?? []).map((a: any) => ({
      title: a.headline ?? a.title ?? '',
      source: a.source ?? 'ESPN',
      date: a.published
        ? new Date(a.published).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        : a.date
          ? new Date(a.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
          : '',
      snippet: a.description ?? a.snippet ?? '',
      url: a.links?.web?.href
        ? (a.links.web.href.startsWith('http') ? a.links.web.href : `https://www.espn.com${a.links.web.href}`)
        : a.url ?? '#',
    }))

    setData({
      upcoming: schedForState.upcoming,
      lastFive: schedForState.lastFive,
      oddsInfo: dashboard.odds?.odds ?? null,
      news: newsItems.length > 0 ? newsItems : getFallbackNews(dashboard.team.name, dashboard.team.sport, abbr),
      standings: standings?.standings ?? [],
      teamStanding: standings?.teamStanding ?? '',
      standingsMessage: standings?.message ?? '',
      spotlightEvent: schedForState.spotlightEvent,
      spotlightEventId: schedForState.spotlightEventId,
    })
    setOddsStatus(dashboard.odds?.status ?? (dashboard.odds?.odds ? 'found' : 'none'))
    const live = schedForState.upcoming?.isLive
    setIsLiveGame(!!live)
    liveGameIdRef.current = live ? (schedForState.upcomingEventId ?? null) : null
    setLoading(false)
  }, [dashboard, dashLoading])

  useEffect(() => {
    if (!showRoster || rosterData || rosterLoading || !team) return
    setRosterLoading(true)
    const abbr = getEspnAbbr(team.id, team.abbreviation)
    apiFetch(`/api/roster?sport=${team.sport}&team=${abbr}`)
      .then((r) => r.ok ? r.json() : null)
      .then((res) => {
        setRosterData(res?.athletes ?? null)
        setRosterLoading(false)
      })
      .catch((e) => { console.error('[roster fetch]', e); setRosterLoading(false) })
  }, [showRoster, team?.id])

  // Reset scraper state when navigating to a different team.
  useEffect(() => {
    setHasAutoScraped(false)
    setScraperData(null)
    setScraperError(null)
    setScraperNotPosted(false)
  }, [teamId, sport])

  // Auto-scrape DraftKings lines via Docker the second a team page loads
  // with an upcoming game (every league the scraper serves). Results flow
  // into NextGamePanel as props.
  useEffect(() => {
    if (!team) return
    if (!data?.upcoming?.eventId || !data.upcoming.opponentAbbr || hasAutoScraped) return
    let cancelled = false
    setScraperLoading(true)
    setScraperError(null)

    apiFetch('/api/dk-props', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        team: getEspnAbbr(team.id, team.abbreviation),
        opponent: data.upcoming.opponentAbbr,
        gameDate: (data.upcoming.eventDate ?? data.upcoming.date ?? '').replace(/\D/g, ''),
        sport: team.sport.toUpperCase(),
        // picks the right game when the teams meet twice; NFL requests stay as they are
        ...(team.sport.toUpperCase() !== 'NFL' && data.upcoming.kickoff ? { gameTime: data.upcoming.kickoff } : {}),
      }),
      signal: AbortSignal.timeout(120_000),
    })
      .then((res) => {
        if (!res.ok && res.status !== 404) throw new Error(`Scraper returned ${res.status}`)
        return res.json()
      })
      .then((json) => {
        if (cancelled) return
        if (json.error) {
          setScraperNotPosted(true)
          return
        }
        // Normalize to the panel's shape: the book map under `.results`
        // (matches the Docker scraper's inner `results` block).
        setScraperData({ results: json.results ?? {}, totalProps: json.totalProps ?? 0, scrapeTime: json.scrapedAt, source: json.source ?? null })
        setHasAutoScraped(true)
      })
      .catch((err) => {
        console.error('[scraper] Auto-scraper failed:', err)
        if (!cancelled) setScraperError(err?.message || 'Scraper unavailable')
      })
      .finally(() => {
        if (!cancelled) setScraperLoading(false)
      })

    return () => { cancelled = true }
  }, [team?.id, data?.upcoming?.eventId])

  // Odds poll — cadence follows the game clock: ~6h out, hourly the day before,
  // live (30s) within an hour of kickoff or while the game is in progress.
  useEffect(() => {
    if (!team) return
    const t = team
    const abbr = getEspnAbbr(t.id, t.abbreviation)

    let timer: ReturnType<typeof setTimeout>
    let stopped = false

    async function poll() {
      if (stopped) return
      if (document.hidden) { schedule(); return } // background tab: skip the fetch, keep the cycle alive
      try {
        let url = `/api/odds?sport=${t.sport}&team=${abbr}`
        const ug = upcomingGameRef.current
        const lg = liveGameIdRef.current
        const gameId = lg || ug?.id
        const gameDate = ug?.date
        if (gameId && gameDate) url += `&eventId=${encodeURIComponent(gameId)}&date=${gameDate}`
        const res = await apiFetch(url)
        if (res.ok) {
          const json = await res.json()
          setData(p => p ? { ...p, oddsInfo: json.odds ?? null } : p)
          setOddsStatus(json.status ?? (json.odds ? 'found' : 'none'))
        }
      } catch (e) { console.error('[odds poll]', e) }
      schedule()
    }

    function schedule() {
      if (stopped) return
      timer = setTimeout(poll, oddsPollInterval(upcomingGameRef.current, !!liveGameIdRef.current))
    }

    // First fetch after a short beat so the dashboard's initial load (which already
    // includes odds) doesn't double-fetch; then let the interval take over.
    timer = setTimeout(poll, 5000)
    return () => { stopped = true; clearTimeout(timer) }
  }, [team?.id, isLiveGame])

  // News poll every 120s
  useEffect(() => {
    if (!team) return
    const id = setInterval(async () => {
      if (document.hidden) return // background tab
      try {
        const raw = await getTeamNews(team.sport, team.id, team.name, team.abbreviation)
        const items = raw.map((a: any) => ({
          title: a.headline ?? a.title ?? '',
          source: a.source ?? 'ESPN',
          date: a.published
            ? new Date(a.published).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
            : a.date
              ? new Date(a.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
              : '',
          snippet: a.description ?? a.snippet ?? '',
          url: a.links?.web?.href
            ? (a.links.web.href.startsWith('http') ? a.links.web.href : `https://www.espn.com${a.links.web.href}`)
            : a.url ?? '#',
        }))
        setData(p => p ? { ...p, news: items.length > 0 ? items : getFallbackNews(team.name, team.sport, getEspnAbbr(team.id, team.abbreviation)) } : p)
      } catch (e) { console.error('[news poll]', e) }
    }, 120000)
    return () => clearInterval(id)
  }, [team?.id])

  // Standings poll every 120s
  useEffect(() => {
    if (!team) return
    const abbr = getEspnAbbr(team.id, team.abbreviation)
    const id = setInterval(async () => {
      if (document.hidden) return // background tab
      try {
        const res = await apiFetch(`/api/standings?sport=${team.sport}&team=${abbr}`)
        if (res.ok) {
          const json = await res.json()
          setData(p => p ? { ...p, standings: json.standings ?? [], teamStanding: json.teamStanding ?? '', standingsMessage: json.message ?? '' } : p)
        }
      } catch (e) { console.error('[standings poll]', e) }
    }, 120000)
    return () => clearInterval(id)
  }, [team?.id])

  // Schedule poll every 300s
  useEffect(() => {
    if (!team) return
    const id = setInterval(async () => {
      if (document.hidden) return // background tab
      try {
        const schedule = await getTeamSchedule(team.sport, team.id, team.abbreviation)
        const abbr = getEspnAbbr(team.id, team.abbreviation)
        const result = processScheduleForState(schedule, abbr, team.sport)
        upcomingGameRef.current = result.upcomingEventId
          ? { id: result.upcomingEventId, date: result.upcomingDate!, kickoff: result.upcoming?.kickoff }
          : null
        setData(p => p ? { ...p, upcoming: result.upcoming, lastFive: result.lastFive, spotlightEvent: result.spotlightEvent, spotlightEventId: result.spotlightEventId } : p)
        const live = result.upcoming?.isLive
        setIsLiveGame(!!live)
        liveGameIdRef.current = live ? (result.upcomingEventId ?? null) : null
      } catch (e) { console.error('[schedule poll]', e) }
    }, 300000)
    return () => clearInterval(id)
  }, [team?.id])

  // Live box score poll every 15s when a game is in progress
  useEffect(() => {
    if (!team || !isLiveGame || !liveGameIdRef.current) return
    const eventId = liveGameIdRef.current
    const t = team

    async function fetchLiveBoxScore() {
      if (document.hidden) return // background tab
      try {
        const res = await apiFetch(`/api/box-score?sport=${t.sport}&eventId=${eventId}`)
        if (res.ok) {
          const json = await res.json()
          if (json?.boxScore) {
            setLiveBoxScore(json.boxScore)
            // Update the upcoming game score display from live box score
            const teams = json.boxScore.teams
            const bsStatus = json.boxScore?.status
            if (teams?.length >= 2) {
              setData(p => {
                if (!p?.upcoming?.isLive) return p
                const home = teams.find((t: any) => t.homeAway === 'home')
                const away = teams.find((t: any) => t.homeAway === 'away')
                const statusDetail = bsStatus?.description ?? bsStatus?.shortDetail ?? p.upcoming.statusDetail
                return {
                  ...p,
                  upcoming: {
                    ...p.upcoming,
                    homeScore: home?.score?.displayValue ?? p.upcoming.homeScore,
                    awayScore: away?.score?.displayValue ?? p.upcoming.awayScore,
                    homeAbbr: home?.abbreviation ?? p.upcoming.homeAbbr,
                    awayAbbr: away?.abbreviation ?? p.upcoming.awayAbbr,
                    statusDetail,
                  },
                }
              })
            }
            // If user is viewing this game's box score, update it live too
            setBoxScoreData((prev: any) => prev ? json.boxScore : prev)
          }
        }
      } catch (e) { console.error('[live box score poll]', e) }
    }

    fetchLiveBoxScore()
    const id = setInterval(fetchLiveBoxScore, 15000)
    return () => { clearInterval(id); setLiveBoxScore(null) }
  }, [team?.id, isLiveGame])

  // Box score fetch on game click
  useEffect(() => {
    if (!selectedGameId || !team) return
    setBoxScoreLoading(true)
    setBoxScoreData(null)
    const abbr = getEspnAbbr(team.id, team.abbreviation)
    apiFetch(`/api/box-score?sport=${team.sport}&eventId=${selectedGameId}`)
      .then((r) => r.ok ? r.json() : null)
      .then((res) => {
        setBoxScoreData(res?.boxScore ?? null)
        setBoxScoreLoading(false)
      })
      .catch((e) => { console.error('[box score fetch]', e); setBoxScoreLoading(false) })
  }, [selectedGameId, team?.id])

  if (!team || !config) {
    // Unknown team slug: real 404 status (was HTTP 200) with the same
    // styled UI via the segment not-found boundary below.
    notFound()
  }

  const logoUrl = getTeamLogoUrl(getEspnAbbr(team.id, team.abbreviation), team.sport)
  // Readable team colours for the navy page (raw primaries are often near-black).
  const accent = teamAccent(team.sport, team.id) ?? team.colors.primary
  const accent2 = teamAccent2(team.sport, team.id) ?? accent
  const oppAccent = (data?.upcoming?.opponentAbbr && teamAccent(team.sport, data.upcoming.opponentAbbr)) || '#8e9cb2'
  const myEspnAbbr = getEspnAbbr(team.id, team.abbreviation)
  const heroFacts = teamFacts(data, myEspnAbbr)

  return (
    <div className="min-h-screen fs-page" style={{ '--glow': `${accent}1c` } as React.CSSProperties}>
      <div className="fs-shell px-4 sm:px-6 py-6 sm:py-10">
        <Link href={`/${sport}`} className="hover-lift fs-meta hover:text-fs-text inline-block mb-5" style={{ '--card-color': accent } as React.CSSProperties}>&larr; {config.name}</Link>

        {dashboardError && !dashLoading && (
          <div role="alert" className="fs-panel p-4 mb-5 text-sm text-fs-gold">
            Live team data couldn&apos;t be loaded — showing a limited snapshot. Some scores, news and odds may be
            missing or out of date.
          </div>
        )}

        {/* Team hero: the club's own colours, crest, and the facts a fan checks first. */}
        <section
          aria-label={`${team.name} overview`}
          className="relative overflow-hidden rounded-2xl mb-5 animate-fade-in"
          style={{
            background: `linear-gradient(115deg, ${heroFill(team.colors.primary)} 0%, color-mix(in srgb, ${heroFill(team.colors.primary)} 55%, ${heroFill(team.colors.secondary)}) 58%, ${heroFill(team.colors.secondary)} 100%)`,
            boxShadow: `0 24px 60px -30px ${accent}, inset 0 0 0 1px rgba(255,255,255,0.08)`,
          }}
        >
          <div aria-hidden="true" className="absolute inset-0" style={{ background: 'linear-gradient(90deg, rgba(8,12,20,0.55) 0%, rgba(8,12,20,0.15) 55%, rgba(8,12,20,0.05) 100%), linear-gradient(180deg, transparent 50%, rgba(8,12,20,0.45) 100%)' }} />
          <div aria-hidden="true" className="absolute inset-0 opacity-[0.07]" style={{ backgroundImage: 'repeating-linear-gradient(135deg, #fff 0 2px, transparent 2px 22px)' }} />
          {!logoFailed && logoUrl && (
            <img aria-hidden="true" src={logoUrl} alt="" className="pointer-events-none absolute -right-10 -top-12 w-80 h-80 sm:w-[26rem] sm:h-[26rem] object-contain opacity-[0.16] rotate-[-10deg]" />
          )}
          <div className="relative px-5 sm:px-8 py-6 sm:py-8 flex flex-col lg:flex-row lg:items-end gap-6 lg:gap-10">
            <div className="flex items-center gap-4 sm:gap-6 min-w-0 flex-1">
              <div className="w-20 h-20 sm:w-28 sm:h-28 shrink-0 grid place-items-center rounded-2xl" style={{ background: 'rgba(8,12,20,0.35)', boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.14)' }}>
                {logoFailed || !logoUrl ? (
                  <span className="text-2xl sm:text-3xl font-bold text-white">{team.abbreviation}</span>
                ) : (
                  <img src={logoUrl} alt={team.name} className="w-16 h-16 sm:w-24 sm:h-24 object-contain drop-shadow-[0_4px_12px_rgba(0,0,0,0.45)]" onError={() => setLogoFailed(true)} />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium text-white/80">{config.name}</p>
                <h1 className="fs-title !text-white text-3xl sm:text-5xl mt-1">{team.name}</h1>
                <p className="text-sm text-white/80 mt-2">{team.conference} &middot; {team.division}</p>
                {/* Save and Roster are independent controls, not nested ones. */}
                <div className="mt-4 flex flex-wrap items-center gap-2.5">
                  <FavoriteButton
                    favorite={{ kind: 'team', sport: team.sport, teamId: team.id, abbr: team.abbreviation, name: team.name }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowRoster((v) => !v)}
                    aria-expanded={showRoster}
                    className="text-sm font-semibold px-4 py-1.5 rounded-full text-white transition-colors bg-white/12 hover:bg-white/22"
                    style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.25)' }}
                  >
                    {showRoster ? 'Hide roster' : 'Roster'}
                  </button>
                </div>
              </div>
            </div>
            <dl className="grid grid-cols-3 gap-2 sm:gap-3 shrink-0 lg:min-w-[26rem]">
              {[
                { k: 'Record', v: heroFacts.record ?? '–' },
                { k: heroFacts.divName ? `In the ${heroFacts.divName.replace(/ Division$/, '')}` : 'Division', v: heroFacts.divRank ? ordinal(heroFacts.divRank) : '–' },
                { k: 'Last 5', v: heroFacts.form ?? '–' },
              ].map((f) => (
                <div key={f.k} className="rounded-xl px-3 sm:px-4 py-2.5 sm:py-3 min-w-0" style={{ background: 'rgba(8,12,20,0.38)', boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.1)' }}>
                  <dt className="text-xs text-white/70 truncate">{f.k}</dt>
                  <dd className="text-xl sm:text-2xl font-bold text-white tabular-nums mt-0.5">{loading ? '…' : f.v}</dd>
                </div>
              ))}
              {heroFacts.results.length > 0 && (
                <div className="col-span-3 flex items-center gap-1.5" aria-label={`Last ${heroFacts.results.length} results: ${heroFacts.results.join(' ')}`}>
                  {heroFacts.results.map((r, i) => (
                    <span key={i} aria-hidden="true" className={`flex-1 h-6 rounded-md grid place-items-center text-xs font-bold ${RESULT_STYLE[r].text}`} style={{ backgroundColor: RESULT_STYLE[r].bg }}>{r}</span>
                  ))}
                </div>
              )}
            </dl>
          </div>
        </section>

        <div className="hidden md:block mb-5">
            <div className={`relative overflow-hidden min-w-0 fs-panel p-5 sm:p-6 ${data?.upcoming?.eventId ? 'hover-card group' : ''}`}
              style={{ '--tint': accent, '--tint-border': `${accent}33`, '--card-color': accent } as React.CSSProperties}>
              <span aria-hidden="true" className="absolute inset-x-0 top-0 h-1" style={{ background: `linear-gradient(90deg, ${accent}, ${accent2} 45%, ${oppAccent})` }} />
              <div className="flex items-center justify-between gap-3 mb-4">
                <h2 className="fs-eyebrow" style={{ '--tint': accent } as React.CSSProperties}>{data?.upcoming?.isLive ? 'Live' : data?.spotlightEvent && !data?.upcoming ? 'This week' : 'Next game'}</h2>
                {(data?.upcoming?.eventId || data?.spotlightEventId) && (
                  <div className="flex items-center gap-3 shrink-0">
                    {/* Details and Game Center are siblings — neither control
                        contains the other, so activating one runs one action. */}
                    <button
                      type="button"
                      onClick={openNextGameCard}
                      aria-expanded={
                        data?.upcoming?.isLive
                          ? selectedGameId === data.upcoming.eventId
                          : showNextGame
                      }
                      className="fs-chip"
                    >
                      {data?.upcoming?.isLive
                        ? selectedGameId === data.upcoming.eventId
                          ? 'Hide details'
                          : 'Game details'
                        : showNextGame
                          ? 'Hide details'
                          : 'Game details'}
                    </button>
                    <Link
                      href={`/${sport.toLowerCase()}/game/${data.upcoming?.eventId ?? data.spotlightEventId}`}
                      className="fs-btn"
                    >
                      Game Center &rarr;
                    </Link>
                  </div>
                )}
              </div>
              {loading ? (
                <div className="animate-pulse space-y-3">
                  <div className="fs-skeleton h-7 w-3/4" />
                  <div className="fs-skeleton h-4 w-1/2" />
                </div>
              ) : data?.spotlightEvent && !data?.upcoming ? (
                <div className="animate-fade-in-up">
                  {(() => {
                    const e = data.spotlightEvent!
                    const abbr = getEspnAbbr(team.id, team.abbreviation)
                    const opp = getOpponent(e, abbr, team.sport)
                    const status = e.competitions?.[0]?.status?.type
                    const comp = e.competitions?.[0]
                    const teamComp = comp?.competitors?.find(c => c.team.abbreviation === abbr)
                    const oppComp = comp?.competitors?.find(c => c.team.abbreviation !== abbr)
                    const disp = (s: any): string => (s == null ? '' : (typeof s === 'object' ? (s.displayValue ?? '') : String(s)))
                    const ourScore = disp(teamComp?.score)
                    const oppScore = disp(oppComp?.score)
                    const weekType = eventSeasonType(e)
                    const weekText = e.week?.text ?? (weekType === 2 ? 'Regular Season' : seasonTypeLabel(team.sport, weekType) ?? '')
                    return (
                      <>
                        <div className="flex items-center gap-3 mb-2">
                          {opp.logo && (
                            <img src={opp.logo} alt="" className="w-11 h-11 object-contain" />
                          )}
                          <p className="text-2xl font-semibold text-fs-text">
                            {opp.location === 'home' ? 'vs' : '@'} {opp.name}
                          </p>
                        </div>
                        <div className="mt-1">
                          <p className="text-sm text-fs-muted">{getGameDetail(e)}</p>
                          <div className="flex items-center gap-3 mt-2">
                            {ourScore && oppScore ? (
                              <span className="text-3xl font-bold text-fs-text tabular-nums">{ourScore} — {oppScore}</span>
                            ) : (
                              <p className="text-sm text-fs-muted-2">Final</p>
                            )}
                            <span className="text-xs font-medium text-fs-gold bg-fs-gold/10 px-2 py-0.5 rounded">{weekText}</span>
                          </div>
                        </div>
                      </>
                    )
                  })()}
                </div>
              ) : data?.upcoming ? (
                <div className="animate-fade-in-up grid lg:grid-cols-2 gap-x-8">
                  <div className="min-w-0">
                  <div className="flex items-center gap-3 mb-3">
                    {logoUrl && !logoFailed && (
                      <img src={logoUrl} alt="" className="w-11 h-11 object-contain" />
                    )}
                    <span className="text-sm font-semibold text-fs-muted">{data.upcoming.location === 'home' ? 'vs' : '@'}</span>
                    {data.upcoming.opponentLogo && (
                      <img onError={(e) => { e.currentTarget.style.display = 'none' }} src={data.upcoming.opponentLogo} alt="" className="w-11 h-11 object-contain" />
                    )}
                    <p className="text-2xl font-semibold text-fs-text min-w-0 truncate">
                      <span className="sr-only">{data.upcoming.location === 'home' ? 'vs' : '@'} </span>{data.upcoming.opponent}
                    </p>
                  </div>
                  {data.upcoming.isLive ? (
                    <div className="mt-1">
                      <div className="flex items-center gap-2 mb-2 flex-wrap">
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-bold bg-fs-red/15 text-fs-red">
                          <span className="w-1.5 h-1.5 rounded-full bg-fs-red animate-pulse" />
                          Live
                        </span>
                        <span className="text-xs sm:text-sm text-fs-muted">{data.upcoming.statusDetail ?? 'Starting soon'}</span>
                      </div>
                      {data.upcoming.awayScore != null && data.upcoming.homeScore != null ? (
                        <div className="flex items-center gap-5 mt-1">
                          <div className="flex items-center gap-3">
                            <span className="text-xs font-medium text-fs-muted w-8 text-right">{data.upcoming.awayAbbr ?? 'Away'}</span>
                            <span className="text-3xl font-bold text-fs-text min-w-[3ch] text-right tabular-nums">{data.upcoming.awayScore}</span>
                          </div>
                          <span className="text-lg text-fs-muted-2">-</span>
                          <div className="flex items-center gap-3">
                            <span className="text-3xl font-bold text-fs-text min-w-[3ch] text-right tabular-nums">{data.upcoming.homeScore}</span>
                            <span className="text-xs font-medium text-fs-muted w-8 text-left">{data.upcoming.homeAbbr ?? 'Home'}</span>
                          </div>
                        </div>
                      ) : (
                        <p className="text-sm text-fs-muted-2 mt-1 animate-pulse">Score data loading...</p>
                      )}
                    </div>
                  ) : (
                    <>
                      <p className="text-base font-medium text-fs-text mt-1">{data.upcoming.date}</p>
                      <p className="text-sm text-fs-muted mt-0.5">{data.upcoming.location === 'home' ? 'Home' : 'Away'}{data.upcoming.venue ? ` · ${data.upcoming.venue}` : ''}</p>
                    </>
                  )}
                  {data.upcoming.seasonTypeName && <span className="inline-block mt-3 px-2.5 py-0.5 text-xs font-medium bg-fs-gold/15 text-fs-gold rounded-full">{data.upcoming.seasonTypeName}</span>}
                  </div>
                  {data.oddsInfo ? (
                    <div className="mt-5 pt-4 lg:mt-0 lg:pt-0 lg:pl-8 space-y-3 border-t lg:border-t-0 lg:border-l" style={{ borderColor: `${accent}26` }}>
                      <div className="grid grid-cols-2 gap-3">
                      {([
                        { side: data.oddsInfo.our, other: data.oddsInfo.opponent, color: accent },
                        { side: data.oddsInfo.opponent, other: data.oddsInfo.our, color: oppAccent },
                      ]).map(({ side, other, color }) => (
                        <div key={side.abbr} className="flex items-center justify-between text-sm gap-3 rounded-lg px-3 py-2" style={{ backgroundColor: `${color}14`, boxShadow: `inset 3px 0 0 ${color}` }}>
                          <span className="text-fs-muted truncate">
                            <span className="font-semibold" style={{ color }}>{side.abbr}</span>
                            {side.isFavorite
                              ? <span className="text-fs-turf ml-1.5">Favorite</span>
                              : other.isFavorite
                                ? <span className="text-fs-red ml-1.5">Underdog</span>
                                : <span className="text-fs-muted-2 ml-1.5">Even</span>
                            }
                          </span>
                          <span className="font-semibold tabular-nums text-fs-text shrink-0">{side.moneyline > 0 ? '+' : ''}{side.moneyline}</span>
                        </div>
                      ))}
                      </div>
                      <WinProbBar
                        ourAbbr={data.oddsInfo.our.abbr}
                        ourProb={data.oddsInfo.our.prob}
                        ourColor={accent}
                        oppAbbr={data.oddsInfo.opponent.abbr}
                        oppProb={data.oddsInfo.opponent.prob}
                        oppColor={oppAccent}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-fs-muted-2 pt-1">
                        <span className="flex items-center gap-4 text-sm">
                          {data.oddsInfo.spread != null && (
                            <span className="text-fs-muted">
                              Spread <span className="tabular-nums font-semibold text-fs-text">{data.oddsInfo.spread > 0 ? '+' : ''}{data.oddsInfo.spread}</span>
                            </span>
                          )}
                          {data.oddsInfo.overUnder != null && (
                            <span className="text-fs-muted">
                              O/U <span className="tabular-nums font-semibold text-fs-text">{data.oddsInfo.overUnder}</span>
                            </span>
                          )}
                        </span>
                        <span>{data.oddsInfo.sportsbook} · as of {new Date(data.oddsInfo.lastUpdated).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-5 pt-4 lg:mt-0 lg:pt-0 lg:pl-8 border-t lg:border-t-0 lg:border-l flex items-center" style={{ borderColor: `${accent}26` }}>
                      {oddsStatus === 'loading' ? (
                        <div className="animate-pulse space-y-2 w-full">
                          <div className="fs-skeleton h-4 w-2/3" />
                          <div className="fs-skeleton h-4 w-1/3" />
                        </div>
                      ) : (
                        <p className="text-sm text-fs-muted-2">
                          {oddsStatus === 'no-game'
                            ? 'Odds will appear once this game is posted on the board.'
                            : oddsStatus === 'error'
                              ? 'Odds are temporarily unavailable — check back soon.'
                              : 'Odds not yet available'}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-sm text-fs-muted-2 animate-fade-in">No upcoming games scheduled</p>
              )}
            </div>

          </div>

        {showRoster ? (
          <RosterPanel
            team={team}
            roster={rosterData}
            loading={rosterLoading}
            onBack={() => setShowRoster(false)}
          />
        ) : showNextGame && data?.upcoming?.eventId ? (
          <NextGamePanel
            sport={team.sport}
            teamAbbr={getEspnAbbr(team.id, team.abbreviation)}
            opponentAbbr={data.upcoming.opponentAbbr ?? ''}
            teamFantasyAbbr={team.abbreviation}
            opponentFantasyAbbr={getOpponentFantasyAbbr(data.upcoming.opponentAbbr ?? '', data.upcoming.opponent, team.sport)}
            eventId={data.upcoming.eventId}
            eventDate={data.upcoming.eventDate}
            week={data.upcoming.week}
            teamColor={accent}
            teamName={team.name}
            opponentName={data.upcoming.opponent}
            odds={data.oddsInfo}
            oddsStatus={oddsStatus}
            isPreseason={data.upcoming.isPreseason}
            phase="pre"
            onBack={() => setShowNextGame(false)}
            scraperLoading={scraperLoading}
            scraperData={scraperData}
            scraperError={scraperError}
            scraperNotPosted={scraperNotPosted}
            isLive={isLiveGame}
            liveBoxScore={liveBoxScore}
          />
        ) : selectedGameId ? (
          <>
            {!(isLiveGame && selectedGameId === liveGameIdRef.current && data?.upcoming?.eventId === selectedGameId) && (
              <div className="mb-5">
                <LastFiveTiles
                  games={data?.lastFive ?? []}
                  selectedId={selectedGameId}
                  onSelect={(id) => setSelectedGameId(id === selectedGameId ? null : id)}
                  teamColor={accent}
                  standing={data?.teamStanding}
                  loading={loading}
                />
              </div>
            )}
            <BoxScorePanel
              data={boxScoreData}
              loading={boxScoreLoading}
              teamAbbr={getEspnAbbr(team.id, team.abbreviation)}
              teamColor={accent}
              sport={team.sport}
              isLive={isLiveGame && selectedGameId === liveGameIdRef.current}
              eventId={selectedGameId}
              onBack={() => { setSelectedGameId(null); setBoxScoreData(null) }}
            />
            {/* Model vs Live: the frozen pre-game prop snapshot against the live
                box score (one live point saved per period for engine tuning). */}
            {isLiveGame
              && selectedGameId === liveGameIdRef.current
              && data?.upcoming?.eventId === selectedGameId ? (
              <NextGamePanel
                sport={team.sport}
                teamAbbr={getEspnAbbr(team.id, team.abbreviation)}
                opponentAbbr={data.upcoming.opponentAbbr ?? ''}
                teamFantasyAbbr={team.abbreviation}
                opponentFantasyAbbr={getOpponentFantasyAbbr(data.upcoming.opponentAbbr ?? '', data.upcoming.opponent, team.sport)}
                eventId={data.upcoming.eventId}
                eventDate={data.upcoming.eventDate}
                eventDateIso={data.upcoming.kickoff}
                teamColor={accent}
                teamName={team.name}
                opponentName={data.upcoming.opponent}
                odds={data.oddsInfo}
                oddsStatus={oddsStatus}
                isPreseason={data.upcoming.isPreseason}
                onBack={() => {}}
                scraperLoading={scraperLoading}
                scraperData={scraperData}
                scraperError={scraperError}
                scraperNotPosted={scraperNotPosted}
                isLive
                phase="live"
                liveBoxScore={liveBoxScore}
                compact
              />
            ) : (() => {
              // Finished game: grade the locked pre-game snapshot against the
              // final box score (renders nothing when no snapshot was saved).
              const past = data?.lastFive.find((g) => g.eventId === selectedGameId)
              if (!past || !boxScoreData || !isGameComplete(boxScoreData)) return null
              return (
                <NextGamePanel
                  key={past.eventId}
                  sport={team.sport}
                  teamAbbr={getEspnAbbr(team.id, team.abbreviation)}
                  opponentAbbr={past.opponentAbbr}
                  teamFantasyAbbr={team.abbreviation}
                  opponentFantasyAbbr={getOpponentFantasyAbbr(past.opponentAbbr, past.opponent, team.sport)}
                  eventId={past.eventId}
                  eventDate={past.eventDate}
                  teamColor={accent}
                  teamName={team.name}
                  opponentName={past.opponent}
                  odds={null}
                  phase="final"
                  liveBoxScore={boxScoreData}
                  compact
                  hideWhenEmpty
                  onBack={() => {}}
                />
              )
            })()}
          </>
        ) : (
          <>
            <div className="mb-5 hidden md:block">
              <LastFiveTiles
                games={data?.lastFive ?? []}
                selectedId={selectedGameId}
                onSelect={(id) => setSelectedGameId(id === selectedGameId ? null : id)}
                teamColor={accent}
                standing={data?.teamStanding}
                loading={loading}
              />
            </div>

            <div className="hidden md:grid md:grid-cols-12 gap-5 items-start">
              <div className="md:col-span-4 min-w-0">
              <StandingsBox
                standings={data?.standings ?? []}
                teamId={team.id}
                teamAbbr={team.abbreviation}
                teamConference={team.conference}
                teamColor={accent}
                sport={sport}
                loading={loading}
                standingsMessage={data?.standingsMessage}
              />
              </div>

              <div className="md:col-span-4 min-w-0 fs-panel p-6 flex flex-col" style={{ '--tint': accent, '--tint-border': `${accent}20` } as React.CSSProperties}>
                <h2 className="fs-eyebrow mb-4" style={{ '--tint': accent } as React.CSSProperties}>Latest news</h2>
                {loading ? (
                  <div className="animate-pulse space-y-4 flex-1">
                    {[...Array(4)].map((_, i) => (
                      <div key={i} className="space-y-2">
                        <div className="fs-skeleton h-4 w-3/4" />
                        <div className="fs-skeleton h-3 w-full" />
                      </div>
                    ))}
                  </div>
                ) : data?.news.length ? (
                  <div className="space-y-3 animate-fade-in-up flex-1 flex flex-col justify-center" style={{ animationDelay: '150ms' }}>
                    {data.news.map((item, i) => (
                      <a key={i} href={item.url} target="_blank" rel="noopener noreferrer"
                         className="hover-bright block rounded-lg p-3.5" style={{ backgroundColor: `${accent}10`, border: `1px solid ${accent}1a`, boxShadow: `inset 3px 0 0 ${i % 2 ? accent2 : accent}`, '--card-color': accent } as React.CSSProperties}>
                        <h3 className="text-sm font-medium text-fs-text/85 leading-snug mb-1.5 line-clamp-2">{item.title}</h3>
                        {item.snippet ? (
                          <p className="text-xs mb-2 line-clamp-2 text-fs-muted">{item.snippet}</p>
                        ) : null}
                        <div className="flex items-center gap-2 text-xs text-fs-muted-2">
                          <span>{item.source}</span>
                          {item.date && <span className="text-fs-muted-2/70">&middot;</span>}
                          {item.date && <span>{item.date}</span>}
                        </div>
                      </a>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-fs-muted animate-fade-in flex-1 flex items-center justify-center">No news available</p>
                )}
              </div>

              {team && (
                <div className="md:col-span-4 min-w-0">
                  <FantasyWidget sport={team.sport} teamAbbr={team.abbreviation} teamColor={accent} />
                </div>
              )}
            </div>

            {/* Dedicated mobile layout: compact horizontal strips, snap rows */}
            <div className="md:hidden space-y-4">
              {data?.upcoming ? (
                <div className={`fs-panel p-4 ${data.upcoming.eventId ? 'hover-card cursor-pointer' : ''}`}
                  style={{ '--tint': accent, '--tint-border': `${accent}20`, '--card-color': accent } as React.CSSProperties}
                  role={data.upcoming.eventId ? 'button' : undefined}
                  tabIndex={data.upcoming.eventId ? 0 : undefined}
                  aria-label="Open next game details"
                  onClick={openMobileNextGame}
                  onKeyDown={keyActivate(openMobileNextGame)}>
                  <div className="flex items-center gap-3 min-w-0">
                    {data.upcoming.opponentLogo && (
                      <img onError={(e) => { e.currentTarget.style.display = 'none' }} src={data.upcoming.opponentLogo} alt="" className="w-10 h-10 object-contain shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-fs-text truncate">
                        {data.upcoming.location === 'home' ? 'vs' : '@'} {data.upcoming.opponent}
                      </p>
                      <p className="text-xs text-fs-muted-2 truncate">{data.upcoming.date}{data.upcoming.venue ? ` · ${data.upcoming.venue}` : ''}</p>
                    </div>
                    {data.upcoming.isLive && data.upcoming.awayScore != null && data.upcoming.homeScore != null ? (
                      <span className="font-bold text-fs-text tabular-nums shrink-0">{data.upcoming.awayScore}-{data.upcoming.homeScore}</span>
                    ) : (
                      <span className="text-fs-muted-2 shrink-0">&rsaquo;</span>
                    )}
                  </div>
                  {data.oddsInfo && (
                    <div className="mt-3">
                      <WinProbBar
                        ourAbbr={data.oddsInfo.our.abbr}
                        ourProb={data.oddsInfo.our.prob}
                        ourColor={accent}
                        oppAbbr={data.oddsInfo.opponent.abbr}
                        oppProb={data.oddsInfo.opponent.prob}
                        oppColor={oppAccent}
                      />
                    </div>
                  )}
                  {data.oddsInfo && (data.oddsInfo.spread != null || data.oddsInfo.overUnder != null) && (
                    <div className="flex items-center gap-2 mt-3 fs-scroll-x">
                      {data.oddsInfo.spread != null && (
                        <span className="text-xs tabular-nums px-2.5 py-1 rounded-full whitespace-nowrap" style={{ backgroundColor: `${accent}12`, border: `1px solid ${accent}20` }}>
                          Spread {data.oddsInfo.spread > 0 ? '+' : ''}{data.oddsInfo.spread}
                        </span>
                      )}
                      {data.oddsInfo.overUnder != null && (
                        <span className="text-xs tabular-nums px-2.5 py-1 rounded-full whitespace-nowrap" style={{ backgroundColor: `${accent}12`, border: `1px solid ${accent}20` }}>
                          O/U {data.oddsInfo.overUnder}
                        </span>
                      )}
                      <span className="text-xs tabular-nums px-2.5 py-1 rounded-full whitespace-nowrap" style={{ backgroundColor: `${accent}12`, border: `1px solid ${accent}20` }}>
                        {data.oddsInfo.our.abbr} {data.oddsInfo.our.moneyline > 0 ? '+' : ''}{data.oddsInfo.our.moneyline}
                      </span>
                      {scraperLoading ? (
                        <span className="text-xs text-fs-muted-2 whitespace-nowrap">Scraping props…</span>
                      ) : (scraperData?.totalProps ?? 0) > 0 ? (
                        <span className="text-xs text-fs-turf whitespace-nowrap">✓ {scraperData.totalProps} props</span>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : (
                <div className="fs-panel p-4">
                  <p className="text-sm text-fs-muted-2">No upcoming games scheduled</p>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-2 px-1">
                  <h2 className="fs-eyebrow" style={{ '--tint': accent } as React.CSSProperties}>Last 5 games</h2>
                  {data?.teamStanding && <span className="fs-meta">{data.teamStanding}</span>}
                </div>
                {loading ? (
                  <div className="flex gap-2 overflow-hidden">
                    {[...Array(3)].map((_, i) => (
                      <div key={i} className="fs-skeleton h-14 min-w-[10rem] flex-1" />
                    ))}
                  </div>
                ) : data?.lastFive.length ? (
                  <div className="flex gap-2 fs-scroll-x snap-x snap-mandatory -mx-4 px-4">
                    {data.lastFive.map((game) => (
                      <div key={game.eventId} className="rounded-lg px-3 py-2.5 flex items-center gap-2.5 cursor-pointer snap-start min-w-[10.5rem] flex-1" style={{ background: `linear-gradient(90deg, ${RESULT_EDGE[game.result]}26, ${accent}0f 70%)`, boxShadow: `inset 3px 0 0 ${RESULT_EDGE[game.result]}`, border: `1px solid ${game.eventId === selectedGameId ? accent : `${accent}22`}` } as React.CSSProperties}
                        onClick={() => setSelectedGameId(game.eventId === selectedGameId ? null : game.eventId)}>
                        <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-bold shrink-0 ${RESULT_STYLE[game.result].text}`}
                          style={{ backgroundColor: RESULT_STYLE[game.result].bg }}>
                          {game.result}
                        </span>
                        {game.opponentLogo && (
                          <img onError={(e) => { e.currentTarget.style.display = 'none' }} src={game.opponentLogo} alt="" className="w-6 h-6 object-contain shrink-0" />
                        )}
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-fs-text/85 truncate">{game.opponentAbbr || game.opponent}</p>
                          <p className="text-xs text-fs-muted tabular-nums">{game.score}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-fs-muted">No recent games</p>
                )}
              </div>

              <StandingsBox
                standings={data?.standings ?? []}
                teamId={team.id}
                teamAbbr={team.abbreviation}
                teamConference={team.conference}
                teamColor={accent}
                sport={sport}
                loading={loading}
                standingsMessage={data?.standingsMessage}
              />

              <div className="fs-panel p-4" style={{ '--tint': accent, '--tint-border': `${accent}20` } as React.CSSProperties}>
                <h2 className="fs-eyebrow mb-3" style={{ '--tint': accent } as React.CSSProperties}>Latest news</h2>
                {loading ? (
                  <div className="animate-pulse space-y-3">
                    {[...Array(3)].map((_, i) => (
                      <div key={i} className="fs-skeleton h-4 w-3/4" />
                    ))}
                  </div>
                ) : data?.news.length ? (
                  <div className="divide-y" style={{ borderColor: `${accent}14` }}>
                    {data.news.slice(0, 5).map((item, i) => (
                      <a key={i} href={item.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2.5 py-2.5 min-w-0">
                        <div className="min-w-0 flex-1">
                          <p className="text-[13px] font-medium text-fs-text/85 leading-snug line-clamp-2">{item.title}</p>
                          <p className="text-[11px] text-fs-muted-2 mt-0.5">{item.date ? `${item.source} · ${item.date}` : item.source}</p>
                        </div>
                        <span className="text-fs-muted-2 shrink-0">&rsaquo;</span>
                      </a>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-fs-muted">No news available</p>
                )}
              </div>

              {!loading && team && (
                <FantasyWidget sport={team.sport} teamAbbr={team.abbreviation} teamColor={accent} />
              )}
            </div>

            {rankings}
          </>
        )}

        <AiNalyst
          sport={team.sport}
          teamId={team.id}
          teamAbbreviation={team.abbreviation}
          teamColor={accent}
          pageType={selectedGameId && !isLiveGame ? 'past-game' : 'team'}
          eventId={selectedGameId && !isLiveGame ? selectedGameId : undefined}
        />
      </div>
    </div>
  )
}

function BoxScorePanel({ data, loading, teamAbbr, teamColor, sport, isLive, eventId, onBack }: { data: any; loading: boolean; teamAbbr: string; teamColor: string; sport: string; isLive?: boolean; eventId?: string | null; onBack: () => void }) {
  const [showPlayerStats, setShowPlayerStats] = useState(false)

  const bsTeams: any[] = data?.teams ?? []
  // Head-to-head order is always away (left) vs home (right), regardless of
  // which side is "our" team. Fall back to index order when homeAway is absent.
  const awayTeam = bsTeams.find((t: any) => t.homeAway === 'away')
    ?? (bsTeams[0]?.homeAway === 'home' ? bsTeams[1] : bsTeams[0])
    ?? null
  const homeTeam = bsTeams.find((t: any) => t.homeAway === 'home')
    ?? (awayTeam === bsTeams[0] ? bsTeams[1] : bsTeams[0])
    ?? null

  const sortedPlayerStats = useMemo(() =>
    [...(data?.playerStats ?? [])].sort((a, b) => {
      if (a.teamAbbr === teamAbbr) return -1
      if (b.teamAbbr === teamAbbr) return 1
      return 0
    }),
    [data?.playerStats, teamAbbr],
  )

  return (
    <div className="animate-fade-in-up mt-4 pt-3" style={{ borderTop: `1px solid ${teamColor}20` }}>
      <div className="flex items-center justify-between mb-2">
        <h3 className="fs-eyebrow" style={{ '--tint': teamColor } as React.CSSProperties}>Box Score</h3>
        <div className="flex items-center gap-2">
          {isLive && (
            <span className="inline-flex items-center gap-1.5 text-xs text-fs-red font-medium mr-1">
              <span className="relative flex w-2 h-2">
                <span className="absolute w-full h-full rounded-full bg-fs-red animate-ping opacity-75" />
                <span className="relative w-2 h-2 rounded-full bg-fs-red" />
              </span>
              LIVE · updating
            </span>
          )}
          <button onClick={() => setShowPlayerStats((v) => !v)}
            className="hover-bright text-xs px-2 py-1 rounded text-fs-muted hover:text-fs-text"
            style={{ backgroundColor: `${teamColor}15`, border: `1px solid ${teamColor}25`, '--card-color': teamColor } as React.CSSProperties}>
            {showPlayerStats ? 'Team Stats' : 'Player Stats'}
          </button>
          <button onClick={onBack}
            className="hover-bright text-xs px-2 py-1 rounded text-fs-muted hover:text-fs-text"
            style={{ backgroundColor: `${teamColor}15`, border: `1px solid ${teamColor}25`, '--card-color': teamColor } as React.CSSProperties}>
            &larr; Back
          </button>
          {eventId && (
            <Link
              href={`/${sport.toLowerCase()}/game/${eventId}`}
              className="hover-bright text-xs px-2 py-1 rounded text-fs-muted hover:text-fs-text"
              style={{ backgroundColor: `${teamColor}15`, border: `1px solid ${teamColor}25`, '--card-color': teamColor } as React.CSSProperties}>
              Full game &rarr;
            </Link>
          )}
        </div>
      </div>

      {loading ? (
        <div className="animate-pulse"><div className="fs-skeleton h-20" /></div>
      ) : !data?.teams?.length ? (
        <p className="text-sm text-fs-muted">Box score unavailable</p>
      ) : (
        <>
          {/* Team stats (default view): head-to-head comparison, away left / home right */}
          {!showPlayerStats && (
            <>
              <LinescoreTable sport={sport as SportKey} away={awayTeam} home={homeTeam} />
              {awayTeam && homeTeam ? (
                <GameStatsSection
                  away={awayTeam}
                  home={homeTeam}
                  status={data?.status ?? null}
                  sport={sport}
                  lastPlay={data?.lastPlay ?? null}
                />
              ) : (
                <p className="text-sm text-fs-muted">Team stats not yet available</p>
              )}
            </>
          )}

          {/* Player stats (toggle view) — side by side */}
          {showPlayerStats && (
            <PlayerBoxScore sport={sport as SportKey} playerStats={sortedPlayerStats} loading={false} />
          )}

          {showPlayerStats && data?.status && (
            <p className="text-xs text-fs-muted-2 mt-1">{data.status.shortDetail ?? data.status.description}</p>
          )}
        </>
      )}
    </div>
  )
}

function getSeasonTypeName(e: EspnEvent, sport: string): string | undefined {
  return seasonTypeLabel(sport, eventSeasonType(e)) ?? e.seasonType?.name
}

function processScheduleForState(schedule: { upcoming: EspnEvent | null; lastFive: EspnEvent[]; spotlightEventId?: string | null }, espnAbbr: string, sport: string) {
  const lastFive = schedule.lastFive.map((e) => {
    const opp = getOpponent(e, espnAbbr, sport)
    return {
      date: getShortDate(e),
      eventDate: (e.date ?? '').slice(0, 10).replace(/-/g, ''),
      opponent: opp.name,
      opponentAbbr: opp.abbr,
      opponentLogo: opp.logo,
      result: getResult(e, espnAbbr),
      score: getScore(e, espnAbbr),
      eventId: e.id,
      isPreseason: isPreseasonEvent(e),
      seasonTypeName: getSeasonTypeName(e, sport),
    }
  })

  let upcoming: TeamDashboardData['upcoming'] = null
  let upcomingEventId: string | null = null
  let upcomingDate: string | null = null
  let spotlightEventId: string | null = schedule.spotlightEventId ?? null
  let spotlightEvent: EspnEvent | null = null

  if (schedule.upcoming) {
    const comp = schedule.upcoming.competitions?.[0]
    const status = comp?.status?.type
    const isLive = status?.state === 'in' || (status?.name === 'STATUS_IN_PROGRESS')
    const opp = getOpponent(schedule.upcoming, espnAbbr, sport)
    const venue = comp?.venue?.fullName

    let homeScore: string | undefined
    let awayScore: string | undefined
    let homeAbbr: string | undefined
    let awayAbbr: string | undefined
    if (isLive && comp?.competitors) {
      const home = comp.competitors.find(c => c.homeAway === 'home')
      const away = comp.competitors.find(c => c.homeAway === 'away')
      // ESPN score shape varies: plain string ("0") vs { displayValue }.
      const normScore = (s: any): string | undefined =>
        s == null || s === '' ? undefined : (typeof s === 'object' ? (s.displayValue ?? undefined) : String(s))
      homeScore = normScore(home?.score)
      awayScore = normScore(away?.score)
      homeAbbr = home?.team?.abbreviation
      awayAbbr = away?.team?.abbreviation
    }

    const upcomingDateIso = schedule.upcoming.date
    upcoming = {
      date: isLive ? (status?.detail ?? status?.shortDetail) : getGameDetail(schedule.upcoming),
      opponent: opp.name,
      opponentAbbr: opp.abbr,
      opponentLogo: opp.logo,
      location: opp.location,
      venue,
      isPreseason: isPreseasonEvent(schedule.upcoming),
      isLive,
      eventId: schedule.upcoming.id,
      eventDate: upcomingDateIso ? upcomingDateIso.slice(0, 10).replace(/-/g, '') : undefined,
      kickoff: upcomingDateIso,
      week: sport.toUpperCase() === 'NFL' ? regularSeasonWeek(schedule.upcoming) : null,
      homeScore,
      awayScore,
      homeAbbr,
      awayAbbr,
      statusDetail: isLive ? (status?.detail ?? status?.shortDetail ?? 'In progress') : undefined,
      seasonTypeName: getSeasonTypeName(schedule.upcoming, sport),
    }
    upcomingEventId = schedule.upcoming.id
    upcomingDate = schedule.upcoming.date.slice(0, 10).replace(/-/g, '')
  }

  // Spotlight event: a completed game from the current week that should stay
  // featured until the week turns over (NFL only).
  if (spotlightEventId && sport.toUpperCase() === 'NFL') {
    const allGames = [schedule.upcoming, ...schedule.lastFive]
    spotlightEvent = allGames.find((e) => e?.id === spotlightEventId) ?? null
  }

  return { lastFive, upcoming, upcomingEventId, upcomingDate, spotlightEvent, spotlightEventId }
}

function checkRookie(athlete: any): boolean {
  const exp = athlete?.experience
  if (!exp) return true
  if (typeof exp.years === 'number' && exp.years <= 0) return true
  if (String(exp.displayValue ?? '').toUpperCase() === 'R') return true
  if (String(exp.abbreviation ?? '').toUpperCase() === 'R') return true
  return false
}

/** Season-stat cells for a roster row, aligned to the sport/position schema. */
function rosterStatCells(sport: string, athlete: any): { key: string; label: string; value: string | null }[] {
  const stats: Record<string, string> | null = athlete.seasonStats ?? null
  return rosterStatColumns(sport, athlete.position?.abbreviation ?? '').map((c) => ({
    ...c,
    value: stats?.[c.key] ?? null,
  }))
}

interface LastFiveGame {
  date: string
  eventDate: string
  opponent: string
  opponentAbbr: string
  opponentLogo: string
  result: GameResult
  score: string
  eventId: string
  isPreseason?: boolean
  seasonTypeName?: string
}

// Horizontal result tiles with dynamic resizing: snap-scroll row on mobile,
// equal-width 5-col grid on desktop. One component for every usage so the
// mobile and desktop layouts never drift apart.
function LastFiveTiles({ games, selectedId, onSelect, teamColor, standing, loading }: {
  games: LastFiveGame[]
  selectedId: string | null
  onSelect: (id: string) => void
  teamColor: string
  standing?: string
  loading: boolean
}) {
  return (
    <div className="fs-panel p-4 sm:p-5" style={{ '--tint': teamColor, '--tint-border': `${teamColor}20` } as React.CSSProperties}>
      <div className="flex items-center justify-between mb-3">
        <h2 className="fs-eyebrow" style={{ '--tint': teamColor } as React.CSSProperties}>Last 5 games</h2>
        {standing && <span className="fs-meta">{standing}</span>}
      </div>
      {loading ? (
        <div className="flex md:grid md:grid-cols-5 gap-2 overflow-hidden">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="fs-skeleton h-14 min-w-[10rem] md:min-w-0 flex-1" />
          ))}
        </div>
      ) : games.length ? (
        <div className="flex md:grid md:grid-cols-5 gap-2 fs-scroll-x md:overflow-visible snap-x snap-mandatory md:snap-none -mx-4 px-4 sm:mx-0 sm:px-0 animate-fade-in-up" style={{ animationDelay: '50ms' }}>
          {games.map((game) => (
            <div key={game.eventId} className="hover-card rounded-lg px-3 py-2.5 flex items-center gap-2.5 text-left cursor-pointer snap-start min-w-[11rem] md:min-w-0 flex-1" style={{ background: `linear-gradient(90deg, ${RESULT_EDGE[game.result]}26, ${teamColor}0f 70%)`, boxShadow: `inset 3px 0 0 ${RESULT_EDGE[game.result]}`, border: `1px solid ${game.eventId === selectedId ? teamColor : `${teamColor}22`}`, '--card-color': teamColor } as React.CSSProperties}
              role="button"
              tabIndex={0}
              aria-label={`${game.result} result vs ${game.opponent}, ${game.score}`}
              onClick={() => onSelect(game.eventId)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(game.eventId) } }}>
              <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-bold shrink-0 ${RESULT_STYLE[game.result].text}`}
                style={{ backgroundColor: RESULT_STYLE[game.result].bg }}>
                {game.result}
              </span>
              {game.opponentLogo && (
                <img src={game.opponentLogo} alt="" className="w-6 h-6 object-contain shrink-0" onError={(e) => { e.currentTarget.style.display = 'none' }} />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-fs-text/85 truncate" title={game.opponent}>
                  <span className="sm:hidden">{game.opponentAbbr || game.opponent}</span>
                  <span className="hidden sm:inline">{game.opponent}</span>
                </p>
                <p className="text-xs text-fs-muted tabular-nums">{game.score} <span className="text-fs-muted-2">· {game.date}</span></p>
              </div>
              {game.isPreseason
                ? <span className="text-[11px] text-fs-gold/80 shrink-0">Pre</span>
                : game.seasonTypeName
                  ? <span className="text-[11px] text-fs-gold/80 shrink-0">{game.seasonTypeName === 'Preseason' ? 'Pre' : game.seasonTypeName}</span>
                  : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-fs-muted animate-fade-in">No recent games</p>
      )}
    </div>
  )
}

function RosterPanel({ team, roster, loading, onBack }: { team: any; roster: any[] | null; loading: boolean; onBack: () => void }) {
  const accent = teamAccent(team.sport, team.id) ?? team.colors.primary
  const posOrder: { key: string; name: string }[] = []
  const posRank: Record<string, number> = {}
  const order = sportPositionOrder[team.sport] ?? []
  order.forEach((p, i) => { posRank[p] = i; posOrder.push({ key: p, name: p }) })

  const groups: Record<string, any[]> = {}
  if (roster) {
    for (const a of roster) {
      const abbr = a.position?.abbreviation ?? 'POS'
      if (!groups[abbr]) groups[abbr] = []
      groups[abbr].push(a)
    }
    for (const key of Object.keys(groups)) {
      groups[key].sort((a, b) => (b.primaryStat ?? -1) - (a.primaryStat ?? -1))
    }
  }

  const sortedPositions = Object.keys(groups).sort((a, b) => (posRank[a] ?? 999) - (posRank[b] ?? 999))

  return (
    <div className="animate-fade-in-up">
      <div className="fs-panel p-6 overflow-hidden" style={{ '--tint': accent, '--tint-border': `${accent}20` } as React.CSSProperties}>
        <div className="flex items-center justify-between mb-6">
          <h2 className="fs-eyebrow" style={{ '--tint': accent } as React.CSSProperties}>Roster</h2>
          <button onClick={onBack}
            className="hover-bright text-xs px-3 py-1.5 rounded-full text-fs-muted hover:text-fs-text"
            style={{ backgroundColor: `${accent}15`, border: `1px solid ${accent}25`, '--card-color': accent } as React.CSSProperties}>
            &larr; Dashboard
          </button>
        </div>

        {loading ? (
          <div className="animate-pulse space-y-4">
            {[...Array(4)].map((_, i) => (
              <div key={i} className="space-y-2">
                <div className="fs-skeleton h-4 w-16" />
                {[...Array(3)].map((_, j) => (
                  <div key={j} className="fs-skeleton h-7" />
                ))}
              </div>
            ))}
          </div>
        ) : !roster || sortedPositions.length === 0 ? (
          <p className="text-sm text-fs-muted">Roster unavailable</p>
        ) : (
          <div className="space-y-5">
            {sortedPositions.map((abbr, pi) => {
              const posName = groups[abbr][0]?.position?.name ?? abbr
              const stats = groups[abbr]
              return (
                <div key={abbr || `pos-${pi}`}>
                  <p className="fs-meta mb-2">{posName} <span className="text-fs-muted-2/60">({abbr})</span></p>
                  <div className="space-y-0.5">
                    {stats.map((athlete: any, ai) => {
                      const rookie = checkRookie(athlete)
                      const hasStats = !!athlete.seasonStats
                      const cells = hasStats ? rosterStatCells(team.sport, athlete) : []
                      return (
                        <div key={athlete.id ?? `athlete-${pi}-${ai}`} className="flex items-center gap-2 sm:gap-3 rounded-lg px-2 sm:px-3 py-1.5 fs-scroll-x" style={{ backgroundColor: rookie ? `${accent}12` : 'transparent' }}>
                          <span className="text-xs w-5 sm:w-6 text-right tabular-nums text-fs-muted-2 flex-shrink-0">{athlete.jersey}</span>
                          <PlayerHeadshot sport={team.sport} athleteId={athlete.id ?? null} name={athlete.fullName ?? `${athlete.firstName ?? ''} ${athlete.lastName ?? ''}`} size={30} />
                          {athlete.id ? (
                            <Link
                              prefetch={false}
                              href={`/${team.sport.toLowerCase()}/player/${athlete.id}`}
                              className="text-xs sm:text-sm flex-shrink-0 text-fs-text/85 whitespace-nowrap hover:text-fs-text hover:underline underline-offset-2"
                            >
                              {athlete.fullName ?? `${athlete.firstName ?? ''} ${athlete.lastName ?? ''}`}
                            </Link>
                          ) : (
                            <span className="text-xs sm:text-sm flex-shrink-0 text-fs-text/85 whitespace-nowrap">{athlete.fullName ?? `${athlete.firstName ?? ''} ${athlete.lastName ?? ''}`}</span>
                          )}
                          {cells.length > 0 && (
                            <div className="flex items-center gap-2 sm:gap-3 tabular-nums flex-shrink-0">
                              {cells.map((c, ci) => (
                                <div key={c.key} className="text-right flex-shrink-0" style={{ minWidth: ci < 2 ? '3.5rem' : '2.75rem' }}>
                                  <span className="text-xs text-fs-muted-2">{c.label}</span>
                                  <span className="text-xs text-fs-text/85 ml-0.5">{c.value ?? '—'}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {!hasStats && athlete.college?.name && (
                            <span className="text-xs text-fs-muted-2 hidden lg:inline truncate max-w-20">{athlete.college.name}</span>
                          )}
                          {!hasStats && !athlete.college?.name && athlete.experience?.displayValue && (
                            <span className="text-xs text-fs-muted">{athlete.experience.displayValue}</span>
                          )}
                          {!hasStats && !athlete.college?.name && !athlete.experience?.displayValue && (
                            <span className="text-xs text-fs-muted-2">No stats yet</span>
                          )}
                          {rookie && (
                            <span className="inline-flex items-center justify-center w-5 h-5 rounded text-[11px] font-bold" style={{ backgroundColor: `${accent}40`, color: 'var(--color-fs-text)' }}>R</span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Shown when the news feed comes back empty: a single honest link out to the
 * team's ESPN page — never placeholder "headlines" with made-up dates.
 */
function getFallbackNews(name: string, sport: string, abbr?: string) {
  const espnSlug = abbr?.toLowerCase() ?? name.split(' ').pop()?.toLowerCase() ?? ''
  return [
    {
      title: `No recent headlines — see ${name} coverage on ESPN`,
      source: 'ESPN',
      date: '',
      snippet: '',
      url: `https://www.espn.com/${sport.toLowerCase()}/team/_/name/${espnSlug}`,
    },
  ]
}

function getFallbackData(name: string, sport: string, abbr?: string): TeamDashboardData {
  return {
    upcoming: null,
    lastFive: [],
    oddsInfo: null,
    news: getFallbackNews(name, sport, abbr),
    standings: [],
    teamStanding: '',
  }
}
