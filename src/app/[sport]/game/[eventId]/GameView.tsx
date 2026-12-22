'use client'
import { GamePreviewSections, PreviewHeader, useGamePreview } from '@/components/game/GamePreviewSections'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { teams, sportConfig } from '@/data/teams'
import NextGamePanel from '@/components/NextGamePanel'
import { GameShell } from '@/components/game-hub/GameShell'
import { GameStatsSection, LastPlayBlock, StatComparisonTable } from '@/components/box-score/GameStatsSection'
import { LiveGameSummary } from '@/components/game/GameSummary'
import { GameStreamPanel } from '@/components/streams/GameStreamPanel'
import { GameHeader } from '@/components/game/GameHeader'
import { LinescoreTable, PlayerBoxScore } from '@/components/game/PlayerBoxScore'
import { PlayByPlay } from '@/components/game/PlayByPlay'
import { EmptyState, ErrorState, SkeletonRows } from '@/components/feedback'
import { useLivePoll } from '@/hooks/useLivePoll'
import { getEspnAbbr } from '@/lib/sports-api'
import { multiviewHref } from '@/lib/multiview'
import { normalizeEvent, normalizeSportKey, type NormalizedGame, type SportKey } from '@/lib/models'
import type { NormalizedPlay } from '@/lib/plays'

type TabId = 'summary' | 'watch' | 'box' | 'plays' | 'teams' | 'model'

const TAB_LABELS: Record<TabId, string> = {
  summary: 'Overview',
  watch: 'Watch',
  box: 'Box Score',
  plays: 'Plays',
  teams: 'Team Stats',
  model: 'Odds',
}

/**
 * The Docker scraper scrapes the whole game (both teams' props) on every call,
 * so the two per-team scrapes return overlapping payloads. Merge + dedupe so a
 * single panel sees every book line once.
 */
function mergeScraperData(a: any, b: any): any {
  if (!a) return b
  if (!b) return a
  const seen = new Set<string>()
  const results: Record<string, any> = {}
  for (const src of [a, b]) {
    const books = (src?.results ?? {}) as Record<string, any>
    for (const book of Object.keys(books)) {
      const data = books[book] as any
      const target = (results[book] ??= { ...data, props: [] }) as any
      for (const p of data?.props ?? []) {
        const key = `${p?.player}|${p?.stat}|${p?.line}|${p?.over}|${p?.under}|${p?.sportsbook}`
        if (seen.has(key)) continue
        seen.add(key)
        target.props.push(p)
      }
      target.count = target.props.length
      if (data?.timestamp && (!target.timestamp || data.timestamp > target.timestamp)) {
        target.timestamp = data.timestamp
      }
      if (data?.error && !target.error) target.error = data.error
    }
  }
  let totalProps = 0
  for (const data of Object.values(results) as any[]) totalProps += data?.props?.length ?? 0
  const scrapeTime = [a?.scrapeTime, a?.scrapedAt, b?.scrapeTime, b?.scrapedAt].filter(Boolean).sort().pop()
  return { ...a, ...b, results, totalProps: totalProps || a?.totalProps || b?.totalProps, ...(scrapeTime ? { scrapeTime } : {}) }
}

export function GameView({ sportParam, eventId }: { sportParam: string; eventId: string }) {
  const sport = normalizeSportKey(sportParam)
  const config = sport ? sportConfig[sport] : undefined

  const [game, setGame] = useState<NormalizedGame | null>(null)
  const [gameError, setGameError] = useState<string | null>(null)
  const [boxScore, setBoxScore] = useState<any>(null)
  const [plays, setPlays] = useState<NormalizedPlay[] | null>(null)
  const [playsError, setPlaysError] = useState<string | null>(null)
  const [playsChecked, setPlaysChecked] = useState(false)
  const [tab, setTab] = useState<TabId>('summary')
  const [watchPreselect, setWatchPreselect] = useState<{ source: string; id: string } | null>(null)
  const [watchAutoplay, setWatchAutoplay] = useState(false)
  // Assumed listed until the stream panel resolves: a brief two-column paint is
  // better than squeezing stats for games that do have a feed.
  const [streamListed, setStreamListed] = useState(true)

  // Deep link from /watch (?tab=watch&source=&sid=[&autoplay=1]): open the
  // Watch tab on mount. Read from window (not useSearchParams) so no
  // Suspense boundary is needed; the tab falls back to summary until the
  // effect runs.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    if (q.get('tab') === 'watch') {
      const source = q.get('source') ?? ''
      const sid = q.get('sid') ?? ''
      if (source && sid) setWatchPreselect({ source, id: sid })
      if (q.get('autoplay') === '1') setWatchAutoplay(true)
      setTab('watch')
    }
  }, [])
  const [odds, setOdds] = useState<Record<string, any>>({})
  const [scraperData, setScraperData] = useState<Record<string, any>>({})
  const [scraperLoading, setScraperLoading] = useState<Record<string, boolean>>({})
  const [modelLoaded, setModelLoaded] = useState(false)
  const [oddsStatus, setOddsStatus] = useState<Record<string, 'loading' | 'found' | 'none' | 'no-game' | 'error'>>({})
  const [scraperError, setScraperError] = useState<string | null>(null)
  const [scraperNotPosted, setScraperNotPosted] = useState(false)
  const [boxScoreGaveUp, setBoxScoreGaveUp] = useState(false)
  const tabDefaultedRef = useRef(false)
  // Once the reader picks a tab themselves, no automatic rule moves it again.
  const tabPickedRef = useRef(false)

  /**
   * Switching into the v2 Watch companion shows the game overview
   * (recent plays, leaders, team comparisons) unless a tab was already chosen.
   */
  const onShellMode = useCallback(({ shell, mode }: { shell: string; mode: string }) => {
    if (shell === 'v2' && mode === 'watch' && !tabPickedRef.current) {
      setTab((t) => (t === 'summary' ? t : 'summary'))
    }
  }, [])

  const isLive = game?.status.phase === 'live'
  // Pregame, the hub opens on the same preview as the Tonight desk.
  const pregame = useGamePreview(game && game.status.phase === 'pre' ? game : null)
  const isFinal = game?.status.phase === 'final'

  // Finals open on the box score — the result, never the live player. Only
  // once, so a game going final mid-read doesn't yank the user's tab away.
  useEffect(() => {
    if (isFinal && !tabDefaultedRef.current) {
      tabDefaultedRef.current = true
      setTab((t) => (t === 'summary' ? 'box' : t))
    }
  }, [isFinal])

  const loadGame = useCallback(async () => {
    if (!sport || !eventId) return
    const res = await apiFetch(`/api/game?sport=${sport}&eventId=${eventId}`, { cache: 'no-store' })
    if (!res.ok) throw new Error(`Game API returned ${res.status}`)
    const json = await res.json()
    const normalized = normalizeEvent(sport, json?.game)
    if (!normalized) throw new Error('No game data returned')
    setGame(normalized)
    setGameError(null)
  }, [sport, eventId])

  const loadBoxScore = useCallback(async () => {
    if (!sport || !eventId) return
    const res = await apiFetch(`/api/box-score?sport=${sport}&eventId=${eventId}`, { cache: 'no-store' })
    if (!res.ok) return
    const json = await res.json()
    if (json?.boxScore) {
      setBoxScore(json.boxScore)
      // Keep header scores/status fresh while live.
      const st = json.boxScore.status
      setGame((g) => {
        if (!g || !st) return g
        const state = st.completed ? 'final' : st.state === 'in' ? 'live' : g.status.phase
        if (state === 'live') {
          const known = (abbr: string) =>
            json.boxScore.teams?.find((t: any) => (t.abbreviation ?? '').toUpperCase() === abbr.toUpperCase())
          const patch = (side: typeof g.away) => {
            const t = known(side.abbr)
            if (t?.score?.displayValue == null) return side
            // A real 0 is falsy — only fall back when the value isn't numeric.
            const parsed = Number(t.score.displayValue)
            return {
              ...side,
              scoreDisplay: String(t.score.displayValue),
              score: Number.isFinite(parsed) ? parsed : side.score,
            }
          }
          return {
            ...g,
            away: patch(g.away),
            home: patch(g.home),
            status: {
              ...g.status,
              phase: 'live',
              shortDetail: st.shortDetail ?? g.status.shortDetail,
              detail: st.detail ?? g.status.detail,
            },
          }
        }
        if (state === 'final' && g.status.phase !== 'final') {
          return { ...g, status: { ...g.status, phase: 'final', completed: true } }
        }
        return g
      })
    }
  }, [sport, eventId])

  const loadPlays = useCallback(async () => {
    if (!sport || !eventId) return
    try {
      const res = await apiFetch(`/api/plays?sport=${sport}&eventId=${eventId}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(`Plays API returned ${res.status}`)
      const json = await res.json()
      setPlays(Array.isArray(json?.plays) ? json.plays : [])
      setPlaysError(null)
    } catch (err) {
      setPlaysError(err instanceof Error ? err.message : 'Failed to load plays')
    } finally {
      setPlaysChecked(true)
    }
  }, [sport, eventId])

  // Initial loads.
  useEffect(() => {
    let cancelled = false
    setGameError(null)
    loadGame().catch((err) => {
      if (!cancelled) setGameError(err instanceof Error ? err.message : 'Failed to load game')
    })
    loadBoxScore()
    loadPlays()
    return () => {
      cancelled = true
    }
  }, [loadGame, loadBoxScore, loadPlays])

  // Box-score retry: a single failed first load must not leave the page
  // without team stats. Retry a few times until the payload arrives (a ref
  // mirror avoids restarting the timer on every live score update).
  const boxScoreRef = useRef<any>(null)
  boxScoreRef.current = boxScore
  const boxScoreAttempts = useRef(0)
  // Tracks which event already fired the Docker scrape (one call covers the
  // whole game — see the model-tab effect below).
  const scraperFiredRef = useRef<string | null>(null)
  useEffect(() => {
    boxScoreAttempts.current = 0
    setBoxScoreGaveUp(false)
  }, [sport, eventId])
  useLivePoll(
    loadBoxScore,
    () => {
      if (isLive) return 15_000
      if (boxScoreRef.current) return null
      if (boxScoreAttempts.current >= 8) {
        setBoxScoreGaveUp(true)
        return null
      }
      boxScoreAttempts.current += 1
      return 10_000
    },
    [loadBoxScore, isLive],
  )

  // Live polling: plays too (server-cached).
  useLivePoll(loadPlays, () => (isLive ? 15_000 : null), [loadPlays, isLive])

  const teamsInfo = useMemo(() => {
    if (!game) return { home: null, away: null }
    return { home: game.home, away: game.away }
  }, [game])

  useEffect(() => {
    if (game?.away && game?.home) {
      document.title = `${game.away.abbr} vs ${game.home.abbr} - Fanspot`
    }
  }, [game?.away, game?.home])

  const opponentFantasyAbbr = useCallback(
    (abbr: string) => {
      if (!sport) return undefined
      const match = teams.find((t) => {
        if (t.sport !== sport) return false
        return getEspnAbbr(t.id, t.abbreviation) === abbr
      })
      return match?.abbreviation
    },
    [sport],
  )

  // Single-panel inputs for the NFL Props tab: one NextGamePanel already models
  // both teams, so the second panel only duplicated the Model-vs-Final table.
  const mergedScraperData = useMemo(() => {
    if (sport !== 'NFL' || !teamsInfo.away || !teamsInfo.home) return null
    return mergeScraperData(scraperData[teamsInfo.away.abbr], scraperData[teamsInfo.home.abbr])
  }, [sport, scraperData, teamsInfo])
  const mergedScraperLoading =
    !!teamsInfo.away?.abbr &&
    !!teamsInfo.home?.abbr &&
    !!(scraperLoading[teamsInfo.away.abbr] || scraperLoading[teamsInfo.home.abbr])

  // Props data loads lazily when the tab opens (avoids slow scraper/odds
  // waterfalls for visitors who never look at modeling). Every sport gets odds
  // + projections; the NFL additionally gets the Docker line scraper.
  useEffect(() => {
    if (tab !== 'model' || modelLoaded || !game || !sport) return
    setModelLoaded(true)
    const awayAbbr = game.away.abbr
    const homeAbbr = game.home.abbr
    const gameDate = game.date.slice(0, 10).replace(/-/g, '')
    const loadForTeam = async (teamAbbr: string, opponentAbbr: string) => {
      setOddsStatus((prev) => ({ ...prev, [teamAbbr]: 'loading' }))
      try {
        const oddsRes = await apiFetch(`/api/odds?sport=${sport}&team=${teamAbbr}&eventId=${eventId}&date=${gameDate}`)
        if (oddsRes.ok) {
          const oddsData = await oddsRes.json()
          setOdds((prev) => ({ ...prev, [teamAbbr]: oddsData.odds }))
          setOddsStatus((prev) => ({ ...prev, [teamAbbr]: oddsData.status ?? (oddsData.odds ? 'found' : 'none') }))
        } else {
          setOddsStatus((prev) => ({ ...prev, [teamAbbr]: 'error' }))
        }
      } catch (err) {
        console.error(`[odds] Failed for ${teamAbbr}:`, err)
        setOddsStatus((prev) => ({ ...prev, [teamAbbr]: 'error' }))
      }
      // DraftKings board: one Docker scrape covers the whole game for every
      // league the scraper serves (NFL/NBA/NHL/MLB) — skip the second
      // per-team POST (halves scrape cost/rate-limit spend; the merge
      // already handles a single-sided payload).
      if ((['NFL', 'NBA', 'NHL', 'MLB'] as string[]).includes(sport)) {
        if (scraperFiredRef.current === eventId) return
        scraperFiredRef.current = eventId
        setScraperLoading((prev) => ({ ...prev, [teamAbbr]: true }))
        try {
          const scraperRes = await apiFetch('/api/dk-props', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              team: teamAbbr, opponent: opponentAbbr, gameDate, sport: sport.toLowerCase(),
              // picks the right game when the teams meet twice; NFL requests stay as they are
              ...(sport !== 'NFL' ? { gameTime: game.date } : {}),
            }),
          })
          if (scraperRes.ok) {
            const scraperJson = await scraperRes.json()
            if (scraperJson?.results) {
              setScraperData((prev) => ({ ...prev, [teamAbbr]: { ...scraperJson, scrapeTime: scraperJson.scrapedAt } }))
            }
          } else if (scraperRes.status === 404) {
            setScraperNotPosted(true)
          } else {
            throw new Error(`HTTP ${scraperRes.status}`)
          }
        } catch (err) {
          console.error(`[scraper] Failed for ${teamAbbr}:`, err)
          setScraperError('Prop lines are temporarily unavailable — try again in a moment.')
        } finally {
          setScraperLoading((prev) => ({ ...prev, [teamAbbr]: false }))
        }
      }
    }
    void loadForTeam(awayAbbr, homeAbbr)
    void loadForTeam(homeAbbr, awayAbbr)
  }, [tab, modelLoaded, game, sport, eventId])

  if (!sport || !config) {
    return (
      <div className="min-h-screen fs-page flex items-center justify-center">
        <div className="text-center">
          <h1 className="fs-title text-2xl text-fs-muted mb-4">Sport not found</h1>
          <Link href="/" className="fs-meta hover:text-fs-text">&larr; All Leagues</Link>
        </div>
      </div>
    )
  }

  const sportKey = sport as SportKey
  const bsTeams: any[] = boxScore?.teams ?? []
  const awayBs = bsTeams.find((t: any) => t.homeAway === 'away') ?? bsTeams[0] ?? null
  const homeBs = bsTeams.find((t: any) => t.homeAway === 'home') ?? bsTeams[1] ?? null
  const hasTeamStats = !!awayBs && !!homeBs
  const hasPlayerStats = (boxScore?.playerStats ?? []).some(
    (t: any) => t.categories?.some((c: any) => c.athletes?.length > 0),
  )
  const hasPlays = (plays ?? []).length > 0

  // The stream is a persistent companion column on desktop (not a tab), so
  // switching game-data tabs never remounts or reloads the player.
  const supportsStream = ['NFL', 'NBA', 'NHL', 'MLB'].includes(sport ?? '')
  const phase: 'pre' | 'live' | 'final' = isFinal ? 'final' : isLive ? 'live' : 'pre'
  // The live companion column (and its split link) belongs to a game that is
  // actually being played: finals open on the result, pregame on the matchup.
  const showLiveStream = supportsStream && phase === 'live'
  // Only claim a stream column when a listing actually matched — "No stream
  // listed" must not own half the page while the stats sit in a narrow rail.
  const hasStream = showLiveStream && streamListed
  const availableTabs: TabId[] = [
    'summary',
    ...(hasPlayerStats || boxScore ? ['box' as TabId] : []),
    ...(playsChecked && hasPlays ? ['plays' as TabId] : []),
    ...(hasTeamStats ? ['teams' as TabId] : []),
    // The Odds/Props tab stays after the game: the frozen snapshot is graded
    // against the final box score for every sport.
    'model' as TabId,
  ]
  const activeTab = availableTabs.includes(tab) ? tab : 'summary'
  const eventDate = game?.date?.slice(0, 10).replace(/-/g, '')
  const isPreseason = game?.seasonType === 1
  const kickoffLabel = game
    ? new Date(game.date).toLocaleString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : ''

  // Command workspace slots. These reuse the exact components the tabs render
  // (no new data path, no duplicate fetch) and are kept mounted across modes so
  // switching Watch ⇄ Command is instant and never refetches.
  const playsPanel = (
    <PlayByPlay plays={plays} loading={!playsChecked} error={playsError} onRetry={loadPlays} />
  )
  const boxPanel = (
    <PlayerBoxScore sport={sportKey} playerStats={boxScore?.playerStats ?? null} loading={!boxScore} />
  )
  const comparisonPanel =
    awayBs && homeBs ? (
      <StatComparisonTable away={awayBs} home={homeBs} sport={sport} />
    ) : (
      <p className="text-sm text-fs-muted">Team stats will appear here once the game begins.</p>
    )

  return (
    <div className="min-h-screen fs-page" style={{ '--glow': `${config.color}1c` } as React.CSSProperties}>
      <div className="fs-shell px-4 sm:px-6 py-6 sm:py-10">
        <Link
          href={`/${sportParam}`}
          className="hover-lift fs-meta hover:text-fs-text inline-block mb-6"
          style={{ '--card-color': config.color } as React.CSSProperties}
        >
          &larr; {config.name}
        </Link>

        {gameError ? (
          <ErrorState
            message={`Couldn't load this game: ${gameError}`}
            onRetry={() => {
              setGameError(null)
              loadGame().catch((err) =>
                setGameError(err instanceof Error ? err.message : 'Failed to load game'),
              )
            }}
          />
        ) : !game ? (
          <div className="space-y-6">
            <div className="fs-skeleton h-40 rounded-xl" />
            <div className="fs-skeleton h-96 rounded-xl" />
          </div>
        ) : (
          <div className="space-y-5">
            {game.status.phase === 'pre' ? (
              <PreviewHeader game={game} preview={pregame.preview} as="h1" />
            ) : (
              <GameHeader game={game} />
            )}

            {boxScoreGaveUp && !boxScore && (
              <ErrorState
                message="Couldn't load the box score for this game yet."
                onRetry={() => {
                  boxScoreAttempts.current = 0
                  setBoxScoreGaveUp(false)
                  void loadBoxScore()
                }}
              />
            )}

            {/* Game Hub: the stream (when the sport supports it) stays mounted
                as a persistent companion column; only the data panel below
                swaps tabs, so the player never remounts or reloads. */}
            {/* Game Hub shell host: renders the original layout or the
                Watch/Command/Multiview workspace behind the New / Classic
                toggle. Both shells lay out these same nodes, so nothing is
                duplicated and a mode/tab/resize change never remounts the
                player. */}
            <GameShell
              phase={phase}
              hasStream={hasStream}
              live={isLive}
              onShellMode={onShellMode}
              commandPlays={playsPanel}
              commandBox={boxPanel}
              commandStats={comparisonPanel}
              stream={
                showLiveStream ? (
                  <GameStreamPanel
                    sport={sportKey.toLowerCase() as 'nfl' | 'nba' | 'nhl' | 'mlb'}
                    awayName={game.away.name}
                    homeName={game.home.name}
                    preselect={watchPreselect}
                    autoplay={watchAutoplay}
                    onAvailability={setStreamListed}
                  />
                ) : null
              }
            >
              <div className="min-w-0 space-y-4">
                {/* Split screen is a live/queue action: a finished game opens
                    on its result and must never take a watch slot. */}
                {supportsStream && phase !== 'final' && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Link
                      href={multiviewHref([{ sport: sportKey.toLowerCase() as 'nfl' | 'nba' | 'nhl' | 'mlb', eventId }])}
                      prefetch={false}
                      className="fs-meta hover:text-fs-text inline-block underline-offset-2 hover:underline"
                    >
                      {phase === 'pre'
                        ? `▦ Queue for kickoff${kickoffLabel ? ` — ${kickoffLabel}` : ''}`
                        : '▦ Open in split screen — watch alongside another game →'}
                    </Link>
                    {phase === 'live' && !streamListed && (
                      <span className="fs-meta text-fs-muted-2">No stream listed — stats are using the full width.</span>
                    )}
                  </div>
                )}
                {/* A finished game only advertises a player when a recorded
                    feed is actually listed, and it never autoplays. */}
                {phase === 'final' && supportsStream && (
                  <GameStreamPanel
                    variant="replay"
                    sport={sportKey.toLowerCase() as 'nfl' | 'nba' | 'nhl' | 'mlb'}
                    awayName={game.away.name}
                    homeName={game.home.name}
                    onAvailability={setStreamListed}
                  />
                )}
                <div className="flex flex-wrap gap-1 p-1 rounded-full border border-fs-line bg-fs-panel/60 w-fit max-w-full" role="tablist" aria-label="Game sections">
              {availableTabs.map((t, i) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  id={`game-tab-${t}`}
                  aria-controls={`game-panel-${t}`}
                  aria-selected={activeTab === t}
                  tabIndex={activeTab === t ? 0 : -1}
                  onClick={() => {
                    tabPickedRef.current = true
                    setTab(t)
                  }}
                  onKeyDown={(e) => {
                    const last = availableTabs.length - 1
                    let next = -1
                    if (e.key === 'ArrowRight') next = i === last ? 0 : i + 1
                    else if (e.key === 'ArrowLeft') next = i === 0 ? last : i - 1
                    else if (e.key === 'Home') next = 0
                    else if (e.key === 'End') next = last
                    if (next >= 0) {
                      e.preventDefault()
                      tabPickedRef.current = true
                      setTab(availableTabs[next])
                      requestAnimationFrame(() => document.getElementById(`game-tab-${availableTabs[next]}`)?.focus())
                    }
                  }}
                  className={`fs-tab whitespace-nowrap ${activeTab === t ? 'fs-tab-active' : ''}`}
                >
                  {TAB_LABELS[t]}
                </button>
              ))}
            </div>

            {activeTab === 'summary' && (
              <div className="space-y-4" role="tabpanel" id="game-panel-summary" aria-labelledby="game-tab-summary">
                {game.status.phase === 'pre' ? (
                  <PregamePreview
                    game={game}
                    state={pregame}
                    onOpenProps={() => {
                      tabPickedRef.current = true
                      setTab('model')
                    }}
                  />
                ) : (
                  <LiveGameSummary
                    sport={sport}
                    away={{ abbr: game.away.abbr, name: game.away.name }}
                    home={{ abbr: game.home.abbr, name: game.home.name }}
                    boxScore={boxScore}
                    plays={plays}
                    playsChecked={playsChecked}
                    playsError={playsError}
                    onRetryPlays={loadPlays}
                    lastPlayBlock={
                      boxScore?.lastPlay ? (
                        <LastPlayBlock play={boxScore.lastPlay} sport={sport} final={isFinal} />
                      ) : null
                    }
                    onViewTeamStats={() => {
                      if (hasTeamStats) setTab('teams')
                    }}
                  />
                )}
              </div>
            )}

            {activeTab === 'box' && (
              <div role="tabpanel" id="game-panel-box" aria-labelledby="game-tab-box">
                {game.status.phase === 'pre' && !hasPlayerStats ? (
                  <EmptyState title="Box score opens at kickoff." />
                ) : (
                  <>
                    <LinescoreTable
                      sport={sportKey}
                      away={awayBs ? { abbreviation: awayBs.abbreviation, linescores: awayBs.linescores, homeAway: 'away' } : null}
                      home={homeBs ? { abbreviation: homeBs.abbreviation, linescores: homeBs.linescores, homeAway: 'home' } : null}
                    />
                    {boxPanel}
                  </>
                )}
              </div>
            )}

            {activeTab === 'plays' && (
              <div role="tabpanel" id="game-panel-plays" aria-labelledby="game-tab-plays">
                {playsPanel}
              </div>
            )}

            {activeTab === 'teams' && (
              <div role="tabpanel" id="game-panel-teams" aria-labelledby="game-tab-teams">
                <LinescoreTable
                  sport={sportKey}
                  away={awayBs ? { abbreviation: awayBs.abbreviation, linescores: awayBs.linescores, homeAway: 'away' } : null}
                  home={homeBs ? { abbreviation: homeBs.abbreviation, linescores: homeBs.linescores, homeAway: 'home' } : null}
                />
                {awayBs && homeBs ? (
                  <GameStatsSection
                    away={awayBs}
                    home={homeBs}
                    status={boxScore?.status ?? null}
                    sport={sport}
                    lastPlay={boxScore?.lastPlay ?? null}
                  />
                ) : (
                  <EmptyState title="Team stats not yet available." />
                )}
              </div>
            )}

            {activeTab === 'model' && teamsInfo.away && teamsInfo.home && (
              <div className="space-y-6" role="tabpanel" id="game-panel-model" aria-labelledby="game-tab-model">
                {/* One panel models both teams (targets, snapshot and table all
                    cover the full game) — a second panel only duplicated the
                    Model-vs-Final / Prop Model sections. The ledger record is
                    keyed on the sorted team pair, so a single writer also
                    keeps hourly snapshots and live points free of duplicates. */}
                <NextGamePanel
                  sport={sportParam}
                  teamAbbr={teamsInfo.away.abbr}
                  opponentAbbr={teamsInfo.home.abbr}
                  teamFantasyAbbr={opponentFantasyAbbr(teamsInfo.away.abbr)}
                  opponentFantasyAbbr={opponentFantasyAbbr(teamsInfo.home.abbr)}
                  eventId={eventId}
                  eventDate={eventDate}
                  eventDateIso={game.date}
                  teamColor={config.color}
                  teamName={teamsInfo.away.name}
                  opponentName={teamsInfo.home.name}
                  odds={odds[teamsInfo.away.abbr]}
                  oddsStatus={oddsStatus[teamsInfo.away.abbr] ?? 'loading'}
                  isPreseason={isPreseason}
                  scraperLoading={mergedScraperLoading}
                  scraperData={mergedScraperData}
                  scraperError={scraperError}
                  scraperNotPosted={scraperNotPosted}
                  isLive={isLive}
                  phase={isFinal ? 'final' : isLive ? 'live' : 'pre'}
                  liveBoxScore={boxScore}
                  compact={isLive || isFinal}
                  projectionTeams={sport === 'NFL' ? 'ours' : 'both'}
                  onBack={() => {}}
                />
              </div>
            )}
              </div>
            </GameShell>
          </div>
        )}
      </div>
    </div>
  )
}

/** Before the start the Overview is the same preview the Tonight desk shows. */
function PregamePreview({ game, state, onOpenProps }: { game: NormalizedGame; state: ReturnType<typeof useGamePreview>; onOpenProps: () => void }) {
  const { preview, failed, load } = state
  return (
    <GamePreviewSections
      game={game}
      preview={preview}
      failed={failed}
      onRetry={() => void load()}
      footer={
        <section className="fs-panel p-5 sm:p-6 flex flex-wrap items-center justify-between gap-3">
          <p className="text-fs-muted-2 max-w-[60ch]">Player props and our projections against the DraftKings line are on the Odds tab.</p>
          <button type="button" className="fs-btn" onClick={onOpenProps}>See the props</button>
        </section>
      }
    />
  )
}
