'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useMemo, useRef, useState } from 'react'
import { eventDateToAsOf, extractLiveStats, quartersPlayed, isGameComplete, namesMatch, periodLabel } from '@/lib/propLedger'
import { closingLineMap, scorePicks, statLabel } from '@/lib/propGrades'
import { isOutTier, parseRosterInjuries, teamQbs } from '@/lib/injury'
import { computeOverUnderEdge, EDGE_STYLES, formatPrice, normalizePlayerName, pickConfidencePct } from '@/lib/propEdge'
import { PlayerProjections, type BookPlayer, type ProjectionRow } from '@/components/PlayerProjections'
import { PropTableLegend } from '@/components/PropTableLegend'
import { PropTracker } from '@/components/PropTracker'
import { DEFAULT_V4_SELECTION, selectPickV4, type V4Dist } from '@/lib/propDist'

/** Prop-model version shown by default (V3 until Muse validates V4). */
const DEFAULT_MODEL_VERSION: 'v3' | 'v4' | 'v5' = process.env.NEXT_PUBLIC_PROP_MODEL_VERSION === 'v4' ? 'v4'
  : process.env.NEXT_PUBLIC_PROP_MODEL_VERSION === 'v5' ? 'v5' : 'v3'
/** V5 selection on the page: integrity gates only (statistical gates are off by default in propmodel/v5). */
const V5_PAGE_RULES = { missing_odds: true, stale_data: true, market_stat_mismatch: true }

interface PropLine {
  market: string
  label: string
  stat?: string | null
  line: number
  over: number | null
  under: number | null
}

interface PropPlayer {
  name: string
  position: string | null
  team: string | null
  props: PropLine[]
}

interface ProjectedLine {
  name: string
  position: string
  team: string
  status?: string | null
  note?: string | null
  lines: { stat?: string; label: string; value: number; sd?: number }[]
}

interface PropsResponse {
  available: boolean
  reason?: string
  bookmaker?: string
  homeTeam?: string
  awayTeam?: string
  players?: PropPlayer[]
  projections?: ProjectedLine[]
  preseason?: boolean
  matchup?: {
    total: number
    spread: number
    ourTotal: number
    oppTotal: number
    ourMultiplier: number
    oppMultiplier: number
  } | null
}

interface StarterPlayer {
  playerId: number
  name: string
  projectedPoints: number
  statLine?: string
  injuryTier: string
  injuryDetail?: string
  outlook?: string
}

interface Starter {
  pos: string
  player: StarterPlayer | null
  contender?: { playerId: number; name: string } | null
  unsettled?: boolean
  reason?: string
}

interface ModelProjection {
  player: string
  stat: string
  stat_label: string
  unit: string
  projection: number | null
  baseline: number | null
  low: number | null
  high: number | null
  p10: number | null
  p25: number | null
  p50: number | null
  p75: number | null
  p90: number | null
  confidence: string
  confidence_score: number | null
  n_games: number
  effective_sample_size: number | null
  opponent_factor: number | null
  script_factor: number | null
  role_factor: number | null
  recent_form_factor: number | null
  refused_reason: string | null
  note: string | null
  warnings: string[] | null
  last_updated?: string | null
  reliability?: number
  pred_sd?: number | null
  /** Team code (present on hydrated snapshot rows; the lineup slot covers fresh rows). */
  team?: string | null
  /** Frozen book line locked in the pre-game ledger snapshot (present on hydrated rows). */
  line?: number | null
  book?: string | null
  over?: number | null
  under?: number | null
  books?: number
  model_version?: string
  /** V4 rows only: predictive distribution + row flags (propmodel/v4). */
  v4?: { dist?: V4Dist | null; flags?: string[]; blocking_flags?: string[]; config_hash?: string } | null
}

const INJURY_LABEL: Record<string, string> = {
  probable: 'PROB',
  questionable: 'QUES',
  doubtful: 'DOUBT',
  out: 'OUT',
  severe: 'INJ WATCH',
}

function slotLabel(pos: string): string {
  return pos === 'D/ST' ? 'D/ST' : `${pos}1`
}

const POS_ORDER = ['QB', 'RB', 'WR', 'TE']
/** NBA model rows read guards first, then forwards, then the center. */
const NBA_POS_ORDER = ['PG', 'SG', 'G', 'SF', 'PF', 'F', 'C']

/**
 * Team-code equality across ESPN and fantasy/local variants. ESPN scores games
 * as WSH while Sleeper/fantasy (and /api/props projections) key Washington as
 * WAS — a strict `===` drops one side of the matchup from the panel.
 */
function sameTeamCode(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string | null | undefined): string => {
    const up = (s ?? '').toUpperCase()
    if (up === 'WSH') return 'WAS'
    return up
  }
  return !!a && !!b && norm(a) === norm(b)
}

export default function NextGamePanel({
  sport,
  teamAbbr,
  opponentAbbr,
  teamFantasyAbbr,
  opponentFantasyAbbr,
  eventId,
  eventDate,
  eventDateIso,
  teamColor,
  teamName,
  opponentName,
  odds,
  oddsStatus,
  isPreseason,
  onBack,
  scraperLoading,
  scraperData,
  scraperError,
  liveBoxScore,
  isLive,
  compact,
  phase: phaseProp,
  projectionTeams = 'both',
  hideWhenEmpty,
}: {
  sport: string
  teamAbbr: string
  opponentAbbr: string
  teamFantasyAbbr?: string
  opponentFantasyAbbr?: string
  eventId?: string
  eventDate?: string
  /**
   * Full kickoff timestamp (ISO). `eventDate` is the feed's UTC day, which is
   * the NEXT date for evening games (a Nov 20 7pm ET tip is Nov 21 UTC) — the
   * label below must print the same local date the game header does.
   */
  eventDateIso?: string
  teamColor: string
  teamName: string
  opponentName: string
  odds: any
  oddsStatus?: 'loading' | 'found' | 'none' | 'no-game' | 'error'
  isPreseason?: boolean
  onBack: () => void
  scraperLoading?: boolean
  scraperData?: any
  scraperError?: string | null
  liveBoxScore?: any | null
  isLive?: boolean
  compact?: boolean
  /**
   * Game phase drives what the panel is for:
   *  - pre:   preview — odds, lineups, projections; the model runs once and
   *           its pre-game snapshot is locked.
   *  - live:  model snapshot vs the live box score (never re-projects).
   *  - final: model snapshot vs the final result, with a pick scorecard.
   * Defaults to live when `isLive`, else pre.
   */
  phase?: 'pre' | 'live' | 'final'
  /** 'ours' limits the non-NFL projection table to this panel's team. */
  projectionTeams?: 'both' | 'ours'
  /** Final phase without a saved snapshot renders nothing (team page). */
  hideWhenEmpty?: boolean
}) {
  const phase = phaseProp ?? (isLive ? 'live' : 'pre')
  const isNfl = sport.toUpperCase() === 'NFL'
  // NBA has a real Python model (propmodel/nba — minutes x rate over ESPN box
  // scores), so it shares the NFL Prop Model pipeline: starters in, targets
  // out, snapshot locked pre-game. Every other non-NFL sport keeps the
  // keyless season-average fallback (PlayerProjections below).
  const isNbaModel = sport.toUpperCase() === 'NBA'
  const isModelSport = isNfl || isNbaModel
  // Live and final both compare the frozen snapshot against a box score.
  const comparing = phase !== 'pre'
  const [props, setProps] = useState<PropsResponse | null>(null)
  const [ourStarters, setOurStarters] = useState<Starter[] | null>(null)
  const [oppStarters, setOppStarters] = useState<Starter[] | null>(null)
  const [fantasyError, setFantasyError] = useState<string | null>(null)

  // Matchup context from the game odds the dashboard already fetched: pass the Vegas
  // total + spread along so the API can make the projected lines matchup-aware.
  const total = typeof odds?.overUnder === 'number' ? odds.overUnder : null
  const spread = typeof odds?.spread === 'number' ? odds.spread : null

  useEffect(() => {
    let cancelled = false
    const params = new URLSearchParams({ sport })
    if (teamAbbr) params.set('team', teamAbbr)
    if (opponentAbbr) params.set('opponent', opponentAbbr)
    if (eventDate) params.set('date', eventDate)
    if (eventId) params.set('eventId', eventId)
    if (isPreseason) params.set('preseason', '1')
    if (total != null && spread != null) {
      params.set('total', String(total))
      params.set('spread', String(spread))
    }
    const load = () => {
      apiFetch(`/api/props?${params.toString()}`, { signal: AbortSignal.timeout(15000) })
        .then((r) => r.json().catch(() => ({ available: false })))
        .then((json) => { if (!cancelled) setProps(json) })
        .catch(() => { if (!cancelled) setProps({ available: false, reason: 'error' }) })
    }
    load()
    // Pre-game lines move — re-pull hourly while the game hasn't kicked off
    // so an open preview tab tracks the board (the server cron snapshots the
    // same cadence into the ledger for the closing-line grade).
    const hourly = phase === 'pre'
      ? setInterval(load, 60 * 60 * 1000)
      : null
    return () => { cancelled = true; if (hourly) clearInterval(hourly) }
  }, [sport, teamAbbr, opponentAbbr, eventId, eventDate, isPreseason, total, spread, phase])

  // Fantasy updates for both teams' star players (starters at each position).
  // Starters load in every phase: pre-game they drive the model run, and in
  // final they drive position labels + the effective-lineup filter. (A final
  // without starters used to blank the whole Model-vs-Final table even when a
  // pre-game snapshot was saved, because the empty lineup filtered every row.)
  // Settled flags: a side is "settled" once its outlook request has finished
  // (success or error). The model may only run — and the pre-game snapshot may
  // only be recorded — after BOTH sides have settled, so a transient failure or
  // a slow opponent feed can never lock in a one-team snapshot. (That exact
  // race silently dropped one team from the PIT@TB snapshot.)
  const [ourLineupSettled, setOurLineupSettled] = useState(false)
  const [oppLineupSettled, setOppLineupSettled] = useState(false)

  useEffect(() => {
    if (!isModelSport) return
    let cancelled = false
    setOurLineupSettled(false)
    setOppLineupSettled(false)

    async function load(
      abbr: string | undefined,
      setter: (s: Starter[] | null) => void,
      setSettled: (v: boolean) => void,
    ) {
      // No abbr to load: settled with an empty lineup, so the run gate sees it.
      if (!abbr) { setSettled(true); return }
      const backoff = [0, 2000, 5000, 10000]
      for (let attempt = 0; attempt < backoff.length; attempt++) {
        if (cancelled) return
        if (backoff[attempt]) await new Promise((r) => setTimeout(r, backoff[attempt]))
        if (cancelled) return
        try {
          const res = await apiFetch(`/api/fantasy/team-outlook/${sport.toLowerCase()}/${abbr.toLowerCase()}`, {
            signal: AbortSignal.timeout(30000),
          })
          const body = await res.json().catch(() => ({}))
          if (cancelled) return
          if (res.ok) { setter(body.starters ?? null); setSettled(true); return }
          setFantasyError(body.message ?? `Could not load ${abbr} outlook`)
        } catch {
          if (!cancelled) setFantasyError(`Could not load ${abbr} outlook`)
        }
      }
      if (!cancelled) setSettled(true)
    }

    load(teamFantasyAbbr, setOurStarters, setOurLineupSettled)
    load(opponentFantasyAbbr, setOppStarters, setOppLineupSettled)
    return () => { cancelled = true }
  }, [sport, phase, teamFantasyAbbr, opponentFantasyAbbr])

  const ourProjected = props?.projections?.filter((p) => sameTeamCode(p.team, teamAbbr)) ?? []
  const oppProjected = props?.projections?.filter((p) => sameTeamCode(p.team, opponentAbbr)) ?? []

  // ---- Prop Model (Python pipeline) ----
  const [modelResults, setModelResults] = useState<ModelProjection[] | null>(null)
  const [modelResultsV4, setModelResultsV4] = useState<ModelProjection[] | null>(null)
  const [modelResultsV5, setModelResultsV5] = useState<ModelProjection[] | null>(null)
  const [cutoffPolicy, setCutoffPolicy] = useState<string | null>(null)
  const [displayVersion, setDisplayVersion] = useState<'v3' | 'v4' | 'v5'>(DEFAULT_MODEL_VERSION)
  const [modelLoading, setModelLoading] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)
  const [modelRunDate, setModelRunDate] = useState<string | null>(null)
  const [prevModelDataThrough, setPrevModelDataThrough] = useState<string | null>(null)
  const [showScraper, setShowScraper] = useState(false)
  // Manual line overrides, keyed `${player}|${stat}` (raw input text so partial
  // typing works). The Line column is editable; the DraftKings/scraped line is
  // the default and clearing the input restores it.
  const [manualLines, setManualLines] = useState<Record<string, string>>({})

  // ---- Injury awareness ----
  const [rosterInjuries, setRosterInjuries] = useState<{ name: string; status: string; date: string | null }[] | null>(null)
  const [backupProjections, setBackupProjections] = useState<ModelProjection[] | null>(null)
  const [backupLoading, setBackupLoading] = useState(false)
  // Mid-game QB tracking: refs hold cross-poll state, exits are useState so
  // the table re-renders (derived fresh every live poll — never latched, so a
  // returning starter swaps straight back in).
  const [exitedQbs, setExitedQbs] = useState<Record<string, { backup: string; quarter: number; teamEspn: string }>>({})
  const exitedQbsRef = useRef<Record<string, { backup: string; quarter: number; teamEspn: string }>>({})
  const prevQbAttemptsRef = useRef<Map<string, number>>(new Map())
  const activeQbRef = useRef<Map<string, string>>(new Map())
  const stallRef = useRef<Map<string, number>>(new Map())
  const backupProjectedRef = useRef<string | null>(null)
  const backupInflightRef = useRef(false)
  const lastSubSigRef = useRef<string | null>(null)

  // Starter name sets — only project starters (not depth-chart backups).
  const ourStarterNames = useMemo(() => {
    const s = new Set<string>()
    for (const st of (ourStarters ?? [])) { if (st.player && !st.unsettled) s.add(st.player.name) }
    return s
  }, [ourStarters])
  const oppStarterNames = useMemo(() => {
    const s = new Set<string>()
    for (const st of (oppStarters ?? [])) { if (st.player && !st.unsettled) s.add(st.player.name) }
    return s
  }, [oppStarters])

  // Markets modeled per position group (yards + volume + TD markets).
  const MARKETS_FOR_POS: Record<string, string[]> = {
    QB: ['passing_yards', 'tds'],
    RB: ['rushing_yards', 'receptions', 'tds'],
    WR: ['receiving_yards', 'receptions', 'tds'],
    TE: ['receiving_yards', 'receptions', 'tds'],
    // NBA: every rotation player gets the four modeled counting stats (the
    // outlook returns the top five assets per team, so at most 5×4×2 = 40
    // targets — exactly the /api/prop-model batch cap).
    PG: ['points', 'rebounds', 'assists', 'threes'],
    SG: ['points', 'rebounds', 'assists', 'threes'],
    SF: ['points', 'rebounds', 'assists', 'threes'],
    PF: ['points', 'rebounds', 'assists', 'threes'],
    C: ['points', 'rebounds', 'assists', 'threes'],
    G: ['points', 'rebounds', 'assists', 'threes'],
    F: ['points', 'rebounds', 'assists', 'threes'],
  }
  const statForPos = (pos: string | null): string[] => {
    const p = (pos ?? '').toUpperCase()
    return MARKETS_FOR_POS[p] ?? []
  }

  const modelTeamCodes = () => ({
    our: (teamFantasyAbbr || teamAbbr || '').toUpperCase(),
    opp: (opponentFantasyAbbr || opponentAbbr || '').toUpperCase(),
  })

  // Effective lineup: pre-game Out starters are auto-swapped for their
  // depth-chart contender (any position). Works for every team — the swap is
  // driven by the outlook's injuryTier + contender, never by names.
  const effectiveLineup = useMemo(() => {
    const lineup: { slotPos: string; starterName: string; effectiveName: string; team: string; opponent: string; substituteFor?: string }[] = []
    const codes = modelTeamCodes()
    const add = (starters: Starter[] | null, team: string, opponent: string) => {
      for (const st of (starters ?? [])) {
        if (!st.player || st.unsettled) continue
        const sub = isOutTier(st.player.injuryTier) && st.contender?.name ? st.contender.name : null
        lineup.push({
          slotPos: st.pos,
          starterName: st.player.name,
          effectiveName: sub ?? st.player.name,
          team,
          opponent,
          ...(sub ? { substituteFor: st.player.name } : {}),
        })
      }
    }
    add(ourStarters, codes.our, codes.opp)
    add(oppStarters, codes.opp, codes.our)
    return lineup
  }, [ourStarters, oppStarters, teamFantasyAbbr, opponentFantasyAbbr, teamAbbr, opponentAbbr])

  const effectiveNames = useMemo(
    () => new Set(effectiveLineup.map((s) => s.effectiveName)),
    [effectiveLineup],
  )

  const buildTargets = (): { player: string; stat: string; team: string; opponent: string; prior?: number }[] => {
    const out: { player: string; stat: string; team: string; opponent: string; prior?: number }[] = []
    // One target per modeled market; slot position drives the markets so a
    // swapped-in contender (absent from ESPN projections) still gets lines.
    for (const slot of effectiveLineup) {
      for (const stat of statForPos(slot.slotPos)) {
        // ESPN projected line as a prior: used by the model to blend when
        // NFL history is thin (rookie / < 2× min_games).
        const prior = espnLineFor(slot.effectiveName, stat)
        out.push({ player: slot.effectiveName, stat, team: slot.team, opponent: slot.opponent, prior: prior ?? undefined })
      }
    }
    return out
  }

  const buildLines = () => {
    if (typeof odds?.overUnder !== 'number' || typeof odds?.spread !== 'number') return null
    const codes = modelTeamCodes()
    const spread = Math.abs(odds.spread)
    const favorite = odds.spread < 0 ? codes.our : codes.opp
    return {
      [codes.our]: { total: odds.overUnder, spread, favorite },
      [codes.opp]: { total: odds.overUnder, spread, favorite },
    }
  }

  const runModel = async () => {
    setModelLoading(true)
    setModelError(null)
    // Remember data vintage before run so we can tell if it changed
    setPrevModelDataThrough(modelDataThrough)
    setModelRunDate(new Date().toISOString().slice(5, 16))
    const targets = buildTargets()
    if (!targets.length) {
      setModelError(
        effectiveLineup.length === 0
          ? 'No starters loaded yet — the lineup feed may have failed; wait a moment and hit Run model again.'
          : 'No skill players available to project',
      )
      setModelLoading(false)
      return
    }
    try {
      const res = await apiFetch('/api/prop-model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targets, lines: buildLines(), preseason: !!isPreseason, eventDate, ...(isNbaModel ? { sport: 'nba' } : { modelVersion: 'all' }) }),
        signal: AbortSignal.timeout(180000),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? `Model API returned ${res.status}`)
      const projs = Array.isArray(json.projections) ? json.projections : []
      setModelResults(projs)
      const projsV4 = Array.isArray(json.projectionsV4) ? json.projectionsV4 : []
      setModelResultsV4(projsV4.length ? projsV4 : null)
      const projsV5 = Array.isArray(json.projectionsV5) ? json.projectionsV5 : []
      setModelResultsV5(projsV5.length ? projsV5 : null)
      setCutoffPolicy(typeof json.cutoffPolicy === 'string' ? json.cutoffPolicy : null)
      // Persist the pre-game snapshot once per game (the ledger replaces, never
      // appends, so a repeat run can't create a second "pre" — runs-once rule).
      recordPreSnapshot(projs, projsV4, projsV5, typeof json.cutoffPolicy === 'string' ? json.cutoffPolicy : null)
    } catch (e: any) {
      setModelError(e?.message ?? 'Model run failed')
    } finally {
      setModelLoading(false)
    }
  }

  const espnLineFor = (name: string, stat: string): number | null => {
    const p = props?.projections?.find((x) => x.name === name)
    if (!p) return null
    const find = (label: string): number | null =>
      p.lines.find((l) => l.label === label)?.value ?? null
    if (stat === 'passing_yards') return find('Pass Yds')
    if (stat === 'rushing_yards') return find('Rush Yds')
    if (stat === 'receiving_yards') return find('Rec Yds')
    if (stat === 'receptions') return find('Receptions')
    // NBA season-average labels (seasonProjections) double as priors.
    if (stat === 'points') return find('PTS')
    if (stat === 'rebounds') return find('REB')
    if (stat === 'assists') return find('AST')
    if (stat === 'threes') return find('3PM')
    if (stat === 'tds') {
      // Anytime-TD prior: ESPN projects per-type TDs; sum what it has.
      const parts = [find('Pass TDs'), find('Rush TDs'), find('Rec TDs')]
      const known = parts.filter((v): v is number => v != null)
      return known.length ? Math.round(known.reduce((a, b) => a + b, 0) * 10) / 10 : null
    }
    return null
  }

  // ---- Game-day ledger: one pre-game snapshot + live stat points per game ----
  // The snapshot is what the model said BEFORE the game; live points are what
  // actually happened. Together they are the training signal for tuning the
  // prop engine. Stored server-side in prop-model/ledger/ledger.json.
  const [ledger, setLedger] = useState<any | null>(null)
  const [ledgerChecked, setLedgerChecked] = useState(false)
  const autoRanRef = useRef(false)

  // Both outlook feeds have answered (success or error).
  const lineupsSettled = ourLineupSettled && oppLineupSettled
  // ...AND each side returned a real starter list. The model run and the
  // pre-game snapshot wait for this so a slow or failed feed can never lock in
  // a one-team snapshot.
  const lineupsReady = lineupsSettled
    && ourStarterNames.size > 0 && oppStarterNames.size > 0

  // A stored snapshot that omits players the current lineup would project is
  // partial (a previous run raced a failed/slow outlook). Treat it as
  // repairable rather than frozen truth: skip hydration and re-run to add the
  // missing team back.
  const snapshotPlayers = new Set(
    ((ledger?.pre?.rows ?? []) as any[]).map((r) => r?.player).filter(Boolean),
  )
  const snapshotIncomplete = phase !== 'final'
    && snapshotPlayers.size > 0
    && lineupsReady
    && Array.from(effectiveNames).some((n) => !snapshotPlayers.has(n))

  // Canonical game key: sorted team pair so both teams' pages share one record.
  // NFL uses fantasy abbreviations; every other sport uses the ESPN codes both
  // the team page and the game page already pass as teamAbbr/opponentAbbr.
  const ledgerPair = (): [string, string] => {
    if (isNfl) {
      const codes = modelTeamCodes()
      return [codes.our, codes.opp].sort() as [string, string]
    }
    return [(teamAbbr || '').toUpperCase(), (opponentAbbr || '').toUpperCase()].sort() as [string, string]
  }

  // Load any existing snapshot for this game.
  useEffect(() => {
    if (!eventDate) { setLedgerChecked(true); return }
    let cancelled = false
    const [t1, t2] = ledgerPair()
    apiFetch(`/api/prop-ledger?team=${t1}&opponent=${t2}&eventDate=${eventDate}`, { signal: AbortSignal.timeout(10000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled) { setLedger(j?.game ?? null); setLedgerChecked(true) } })
      .catch(() => { if (!cancelled) setLedgerChecked(true) })
    return () => { cancelled = true }
  }, [sport, eventDate, teamFantasyAbbr, opponentFantasyAbbr, teamAbbr, opponentAbbr])

  // Roster injury feed (ESPN): live mid-game statuses (Questionable/Out with
  // today's date) for exit detection. ~350KB per team — only fetch when it can
  // matter: live games or kickoff within ±2 days.
  useEffect(() => {
    if (sport.toUpperCase() !== 'NFL' || !eventDate || !/^\d{8}$/.test(eventDate)) return
    const dayMs = 24 * 60 * 60 * 1000
    const now = new Date()
    const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    const gameUtc = Date.UTC(+eventDate.slice(0, 4), +eventDate.slice(4, 6) - 1, +eventDate.slice(6, 8))
    const daysOut = (gameUtc - todayUtc) / dayMs
    if (!isLive && (daysOut > 2 || daysOut < -1)) return
    let cancelled = false
    ;(async () => {
      try {
        const abbrs = [teamAbbr, opponentAbbr].filter(Boolean)
        const results = await Promise.all(abbrs.map(async (abbr) => {
          const res = await apiFetch(`/api/roster?sport=NFL&team=${abbr}`, { signal: AbortSignal.timeout(20000) })
          if (!res.ok) return []
          return parseRosterInjuries(await res.json().catch(() => null))
        }))
        if (!cancelled) setRosterInjuries(results.flat())
      } catch {
        if (!cancelled) setRosterInjuries([])
      }
    })()
    return () => { cancelled = true }
  }, [sport, eventDate, isLive, teamAbbr, opponentAbbr])

  // Latest roster injury flag for a player (fuzzy name match).
  const rosterFlagFor = (name: string): { status: string; date: string | null } | null => {
    if (!rosterInjuries?.length) return null
    const hit = rosterInjuries.find((r) => namesMatch(r.name, name))
    return hit ? { status: hit.status, date: hit.date } : null
  }

  // Save the pre-game projection snapshot (skipped when one already exists).
  const recordPreSnapshot = (projs: ModelProjection[], projsV4: ModelProjection[] = [], projsV5: ModelProjection[] = [], policy: string | null = cutoffPolicy) => {
    if (!eventDate || !projs.length) return
    // Write-once per game — except a partial snapshot (missing a team) may be
    // replaced by a fuller one; the server only accepts a strict player superset.
    if (ledger?.pre && !snapshotIncomplete) return
    try {
      const [t1, t2] = ledgerPair()
      const slotFor = (name: string) => effectiveLineup.find((s) => s.effectiveName === name)
      const teamFor = (name: string) => slotFor(name)?.team ?? modelTeamCodes().opp
      const subFor = (name: string) => slotFor(name)?.substituteFor ?? null
      const withLine = (r: ModelProjection) => {
        const scraped = scrapedLineFor(r.player, r.stat)
        return {
          ...r,
          team: teamFor(r.player),
          substituteFor: subFor(r.player),
          line: scraped?.line ?? null,
          book: scraped?.book ?? null,
          over: scraped?.over ?? null,
          under: scraped?.under ?? null,
          books: scraped?.books ?? 0,
        }
      }
      const v4Rows = projsV4.map(withLine)
      const v5Rows = projsV5.map(withLine)
      const rows = projs.map((r) => {
        const scraped = scrapedLineFor(r.player, r.stat)
        const edge = scraped ? computeOverUnderEdge(r.projection, r.pred_sd ?? null, scraped.line) : null
        return {
          ...r,
          team: teamFor(r.player),
          substituteFor: subFor(r.player),
          line: scraped?.line ?? null,
          book: scraped?.book ?? null,
          over: scraped?.over ?? null,
          under: scraped?.under ?? null,
          books: scraped?.books ?? 0,
          pick: edge?.pick ?? null,
          prob: edge?.prob ?? null,
          edge: edge?.edge ?? null,
        }
      })
      const stamps = projs
        .map((r) => r.last_updated)
        .filter((v): v is string => !!v)
        .map((v) => v.slice(0, 10))
        .sort()
      const iso = stamps[stamps.length - 1]
      const dataThrough = iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)
        ? `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`
        : null
      const meta = {
        asOf: eventDateToAsOf(eventDate),
        dataThrough,
        vegas: buildLines(),
        teams: { a: t1, b: t2 },
        // Scheduled kickoff: the simulated tracker only locks predictions and
        // odds recorded strictly before it.
        kickoff: eventDateIso ?? null,
        ...(v4Rows.length ? { v4Rows } : {}),
        ...(v5Rows.length ? { v5Rows } : {}),
        ...(policy ? { cutoffPolicy: policy } : {}),
      }
      apiFetch('/api/prop-ledger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pre', team: t1, opponent: t2, eventDate, record: { ...meta, rows } }),
        signal: AbortSignal.timeout(30000),
      })
        .then((res) => res.json().catch(() => null))
        .then((j) => {
          if (j?.ok) {
            setLedger((g: any) => ({
              eventDate, team: t1, opponent: t2,
              live: g?.live ?? [],
              pre: { recordedAt: j.recordedAt, rows, meta },
            }))
          }
        })
        .catch(() => {})
    } catch {}
  }

  // DraftKings line for a keyless (non-NFL) projection row: prefers the
  // hourly-refreshed scraper board, falls back to Odds API lines. Median of
  // the O/U-filtered candidates (alternates already carry '+' markets and
  // never reach the board this reads from).
  const dkLineForAny = (name: string, stat: string): { line: number; book: string; over: number | null; under: number | null; books: number } | null => {
    const want = normalizePlayerName(name)
    const cands: { line: number; book: string; over: number | null; under: number | null }[] = []
    const results = (scraperData as any)?.results
    if (results && typeof results === 'object') {
      for (const [bookKey, b] of Object.entries(results) as [string, any][]) {
        for (const p of (b as any)?.props ?? []) {
          if (p?.stat !== stat || typeof p?.line !== 'number' || !(p.line > 0)) continue
          if (p?.over == null || p?.under == null) continue
          if (normalizePlayerName(p?.player ?? '') !== want) continue
          const market = String(p?.market ?? '').toLowerCase()
          if (market.includes('+') || market.includes('most')) continue
          cands.push({ line: p.line, book: p.sportsbook ?? bookKey, over: p.over ?? null, under: p.under ?? null })
        }
      }
    }
    if (!cands.length) {
      const player = props?.players?.find((pl) => normalizePlayerName(pl.name) === want)
      const hit = player?.props.find((x) => x.stat === stat && x.over != null && x.under != null)
      if (hit) {
        return { line: hit.line, book: props?.bookmaker ?? 'sportsbook', over: hit.over, under: hit.under, books: 1 }
      }
      return null
    }
    const lines = cands.map((c) => c.line).sort((a, b) => a - b)
    const median = lines[Math.floor(lines.length / 2)]
    const best = cands.find((c) => c.line === median) ?? cands[0]
    return { ...best, books: cands.length }
  }

  // Save the pre-game projection snapshot for non-NFL games: one row per
  // (player, modeled stat) from the keyless season-average projections,
  // joined to the DraftKings line. Write-once per game, like the NFL path.
  const preRecordedRef = useRef(false)
  const recordPreSnapshotAny = () => {
    if (isModelSport || !eventDate || preRecordedRef.current || ledger?.pre) return
    const projections = props?.projections
    if (!projections?.length) return
    try {
      const [t1, t2] = ledgerPair()
      const rows: any[] = []
      for (const p of projections) {
        for (const l of p.lines ?? []) {
          if (!l.stat || typeof l.value !== 'number') continue
          const dk = dkLineForAny(p.name, l.stat)
          const edge = dk ? computeOverUnderEdge(l.value, l.sd ?? null, dk.line) : null
          rows.push({
            player: p.name,
            stat: l.stat,
            stat_label: l.label,
            position: p.position,
            team: p.team,
            projection: l.value,
            pred_sd: l.sd ?? null,
            line: dk?.line ?? null,
            book: dk?.book ?? null,
            over: dk?.over ?? null,
            under: dk?.under ?? null,
            books: dk?.books ?? 0,
            pick: edge?.pick ?? null,
            prob: edge?.prob ?? null,
            edge: edge?.edge ?? null,
          })
        }
      }
      if (!rows.length) return
      preRecordedRef.current = true
      const meta = {
        asOf: eventDateToAsOf(eventDate),
        source: (props as any)?.projectionSource ?? 'espn-season-avg',
        teams: { a: t1, b: t2 },
      }
      apiFetch('/api/prop-ledger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pre', team: t1, opponent: t2, eventDate, record: { ...meta, rows } }),
        signal: AbortSignal.timeout(30000),
      })
        .then((res) => res.json().catch(() => null))
        .then((j) => {
          if (j?.ok) {
            setLedger((g: any) => ({
              eventDate, team: t1, opponent: t2,
              live: g?.live ?? [],
              lines: g?.lines ?? [],
              finalLines: g?.finalLines ?? null,
              pre: { recordedAt: j.recordedAt, rows, meta },
            }))
          } else if (j?.error === 'SNAPSHOT_EXISTS') {
            // Another view won the race — reload so this panel grades too.
            apiFetch(`/api/prop-ledger?team=${t1}&opponent=${t2}&eventDate=${eventDate}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((gg) => { if (gg?.game) setLedger(gg.game) })
              .catch(() => {})
          }
        })
        .catch(() => {})
    } catch {}
  }

  // Non-NFL snapshot trigger: once the projections are in and the scraper has
  // answered (lines joined when present; the hourly snapshots still bank the
  // closing lines when it hasn't). Pre-phase only — after the final only a
  // locked snapshot counts.
  useEffect(() => {
    if (isModelSport || phase !== 'pre' || !ledgerChecked || !props?.projections?.length) return
    if (ledger?.pre || scraperLoading) return
    recordPreSnapshotAny()
  }, [isNfl, phase, ledgerChecked, props, ledger, scraperLoading, eventDate])

  // Auto-run once per game, split in two so each step fires ASAP:
  // 1. Hydrate instantly from a saved pre-game snapshot — needs nothing else
  //    (previously this waited on props projections + both starters, so a slow
  //    or failed /api/props kept a saved snapshot off screen indefinitely).
  useEffect(() => {
    if (!isModelSport) return
    if (autoRanRef.current || modelResults || modelLoading || !ledgerChecked) return
    // Until BOTH lineup feeds answer we can't tell a complete snapshot from a
    // partial one — hydrating early is exactly how the stale one-team snapshot
    // got locked in. Wait for the feeds, then decide. (After the final the
    // snapshot is frozen truth and there is nothing to repair, so show it now.)
    if (phase !== 'final' && !lineupsSettled) return
    if (!ledger?.pre?.rows?.length) return
    // A partial snapshot is not frozen truth — let the run effect repair it.
    if (snapshotIncomplete) return
    autoRanRef.current = true
    setModelResults(ledger.pre.rows)
    if (Array.isArray(ledger.pre.meta?.v4Rows) && ledger.pre.meta.v4Rows.length) setModelResultsV4(ledger.pre.meta.v4Rows)
    if (Array.isArray(ledger.pre.meta?.v5Rows) && ledger.pre.meta.v5Rows.length) setModelResultsV5(ledger.pre.meta.v5Rows)
    try {
      setModelRunDate(new Date(ledger.pre.recordedAt).toISOString().slice(5, 16))
    } catch { setModelRunDate(null) }
    if (ledger.pre.meta?.dataThrough) setPrevModelDataThrough(ledger.pre.meta.dataThrough)
  }, [isModelSport, ledgerChecked, ledger, modelResults, modelLoading, lineupsSettled, snapshotIncomplete])

  // 2. Fresh run as soon as the lineup is known and /api/props has settled.
  //    ESPN priors are optional (espnLineFor returns null when absent), so an
  //    empty or failed props response must not block the run forever — only
  //    wait for it to answer, not for it to be non-empty.
  useEffect(() => {
    if (!isModelSport) return
    if (autoRanRef.current || modelResults || modelLoading || !ledgerChecked) return
    // A complete snapshot is the hydrate effect's case; a partial one is ours.
    if (ledger?.pre?.rows?.length && !snapshotIncomplete) return
    // Wait for BOTH teams' lineups before running, so the snapshot covers the
    // whole game. Without this a slow/failed feed locked in a one-team snapshot.
    if (!lineupsReady) return
    // After the final whistle a fresh run would be graded against a result it
    // was never blind to — only a snapshot locked before/during the game counts.
    if (phase === 'final') return
    if (props === null) return
    if (effectiveLineup.length === 0) return
    autoRanRef.current = true
    void runModel()
  }, [isModelSport, phase, ledgerChecked, ledger, modelResults, modelLoading, props, effectiveLineup, lineupsReady, snapshotIncomplete])

  // ---- Live comparison: frozen snapshot vs ESPN box score (every sport) ----
  const liveStats = useMemo(() => {
    if (!comparing || !liveBoxScore) return null
    const names = isModelSport
      ? Array.from(new Set([...(modelResults ?? []), ...(backupProjections ?? [])].map((r) => r.player))).map((name) => ({ name }))
      : Array.from(new Set(
        ((ledger?.pre?.rows ?? []) as any[]).map((r) => r?.player).filter(Boolean),
      )).map((name) => ({ name }))
    if (!names.length) return null
    try {
      return extractLiveStats(liveBoxScore, names, sport)
    } catch { return null }
  }, [comparing, liveBoxScore, modelResults, backupProjections, ledger, sport, isNfl])
  const liveQuarters = liveBoxScore ? quartersPlayed(liveBoxScore) : 0
  const gameFinal = liveBoxScore ? isGameComplete(liveBoxScore) : false
  const liveStatusLabel = liveBoxScore?.status?.shortDetail ?? liveBoxScore?.status?.description ?? null
  const showLive = liveStats != null

  // Record one live point per period (plus the final) — cheap, durable, and
  // exactly the per-game progression the optimizer needs. Server-side dedup
  // makes concurrent views (team page + game page) idempotent.
  useEffect(() => {
    if (!comparing || !liveBoxScore || !liveStats || !ledgerChecked || !ledger?.pre) return
    if (!eventDate || liveQuarters <= 0) return
    const [t1, t2] = ledgerPair()
    const points = Array.isArray(ledger?.live) ? ledger.live : []
    const maxQ = points.reduce((m: number, p: any) => Math.max(m, p?.quarters ?? 0), 0)
    const hasFinal = points.some((p: any) => p?.final)
    const codes = modelTeamCodes()
    const subs = Object.entries(exitedQbs).map(([out, e]) => ({
      team: e.teamEspn === teamAbbr ? codes.our : codes.opp,
      out,
      in: e.backup,
      quarter: e.quarter,
    }))
    const subSig = JSON.stringify(subs)
    const subChanged = subs.length > 0 && subSig !== lastSubSigRef.current
    if (!(liveQuarters > maxQ || (gameFinal && !hasFinal) || subChanged)) return
    lastSubSigRef.current = subSig
    const point = {
      quarters: liveQuarters,
      state: liveBoxScore?.status?.state ?? null,
      clock: liveStatusLabel,
      ...(gameFinal ? { final: true } : {}),
      rows: liveStats,
      ...(subs.length ? { substitutions: subs } : {}),
      ...(backupProjections?.length ? { backupProjections } : {}),
    }
    apiFetch('/api/prop-ledger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'live', team: t1, opponent: t2, eventDate, record: point }),
      signal: AbortSignal.timeout(30000),
    })
      .then((res) => res.json().catch(() => null))
      .then((j) => {
        if (j?.ok) {
          setLedger((g: any) => (g ? { ...g, live: [...(g.live ?? []), { ...point, recordedAt: j.recordedAt }] } : g))
        }
      })
      .catch(() => {})
  }, [comparing, liveBoxScore, liveStats, ledgerChecked, ledger, liveQuarters, gameFinal, eventDate, exitedQbs, backupProjections, teamAbbr, sport])

  // Hourly book-line snapshots while pre-game: flatten the scraped board to
  // O/U rows and bank them in the ledger. The most recent pre-final snapshot
  // freezes as the closing lines the running grade is scored on. At most one
  // snapshot per hour per game view (the server cron covers games nobody has
  // open; this covers the game on screen).
  const lastLinesSnapRef = useRef<number>(0)
  useEffect(() => {
    if (phase !== 'pre' || !ledgerChecked || !eventDate) return
    const results = (scraperData as any)?.results
    if (!results || typeof results !== 'object') return
    if (Date.now() - lastLinesSnapRef.current < 55 * 60 * 1000) return
    const existing = Array.isArray((ledger as any)?.lines) ? (ledger as any).lines : []
    const lastAt = existing.length ? new Date(existing[existing.length - 1]?.recordedAt ?? 0).getTime() : 0
    if (Number.isFinite(lastAt) && Date.now() - lastAt < 55 * 60 * 1000) {
      lastLinesSnapRef.current = Date.now()
      return
    }
    const rows: { player: string; stat: string; line: number; book: string; over: number | null; under: number | null }[] = []
    for (const [bookKey, b] of Object.entries(results) as [string, any][]) {
      for (const p of (b as any)?.props ?? []) {
        if (typeof p?.line !== 'number' || !(p.line > 0)) continue
        if (p?.over == null || p?.under == null) continue
        if (!p?.player || !p?.stat) continue
        const market = String(p?.market ?? '').toLowerCase()
        if (market.includes('+') || market.includes('most')) continue
        rows.push({
          player: p.player,
          stat: String(p.stat).toLowerCase(),
          line: p.line,
          book: p.sportsbook ?? bookKey,
          over: p.over ?? null,
          under: p.under ?? null,
        })
      }
    }
    if (!rows.length) return
    lastLinesSnapRef.current = Date.now()
    const [t1, t2] = ledgerPair()
    apiFetch('/api/prop-ledger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'lines', team: t1, opponent: t2, eventDate, record: { lines: rows, source: 'panel-hourly' } }),
      signal: AbortSignal.timeout(30000),
    })
      .then((res) => res.json().catch(() => null))
      .then((j) => {
        if (j?.ok) {
          setLedger((g: any) => (g
            ? { ...g, lines: [...(g.lines ?? []), { recordedAt: j.recordedAt, source: 'panel-hourly', lines: rows }], finalLines: g?.finalLines?.frozen ? g.finalLines : { recordedAt: j.recordedAt, source: 'panel-hourly', lines: rows } }
            : { eventDate, team: t1, opponent: t2, pre: null, live: [], lines: [{ recordedAt: j.recordedAt, source: 'panel-hourly', lines: rows }], finalLines: { recordedAt: j.recordedAt, source: 'panel-hourly', lines: rows } }))
        }
      })
      .catch(() => {})
  }, [sport, phase, ledgerChecked, ledger, scraperData, eventDate])

  // Freeze the closing lines once the final is in (idempotent server-side).
  useEffect(() => {
    if (!gameFinal || !ledgerChecked || !eventDate) return
    if ((ledger as any)?.finalLines?.frozen) return
    if (!(ledger as any)?.pre) return
    const [t1, t2] = ledgerPair()
    apiFetch('/api/prop-ledger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'finalize', team: t1, opponent: t2, eventDate }),
      signal: AbortSignal.timeout(30000),
    })
      .then((res) => res.json().catch(() => null))
      .then((j) => {
        if (j?.ok && j?.finalLines) {
          setLedger((g: any) => (g ? { ...g, finalLines: j.finalLines } : g))
        }
      })
      .catch(() => {})
  }, [sport, gameFinal, ledgerChecked, ledger, eventDate])

  // Simulated tracker: ask the server to lock picks from the stored pre-kickoff
  // snapshot (idempotent; the server derives picks from its own records), and
  // to settle once the game is final.
  const trackerLockRef = useRef(false)
  const trackerSettleRef = useRef(false)
  useEffect(() => {
    if (!isNfl || !eventDate || !(ledger as any)?.pre || trackerLockRef.current) return
    if (phase !== 'pre' && !gameFinal) return
    trackerLockRef.current = true
    const [t1, t2] = ledgerPair()
    apiFetch('/api/prop-tracker', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'lock', team: t1, opponent: t2, eventDate, ...(eventId ? { eventId } : {}) }),
      signal: AbortSignal.timeout(60000),
    }).catch(() => { trackerLockRef.current = false })
  }, [isNfl, eventDate, ledger, phase, gameFinal, eventId])
  useEffect(() => {
    if (!isNfl || !eventDate || !gameFinal || trackerSettleRef.current) return
    if (!(ledger as any)?.live?.some((p: any) => p?.final)) return
    trackerSettleRef.current = true
    const [t1, t2] = ledgerPair()
    apiFetch('/api/prop-tracker', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'settle', team: t1, opponent: t2, eventDate }),
      signal: AbortSignal.timeout(60000),
    }).catch(() => { trackerSettleRef.current = false })
  }, [isNfl, eventDate, gameFinal, ledger])

  // Project a mid-game backup QB through the same pipeline (single-target
  // run; no ESPN prior for backups, so the model leans on position history —
  // correctly low confidence). Runs at most once per backup per game view.
  const runBackupProjection = async (backupName: string, teamCode: string, oppCode: string) => {
    if (backupInflightRef.current || backupProjectedRef.current === backupName) return
    backupInflightRef.current = true
    setBackupLoading(true)
    try {
      const targets = MARKETS_FOR_POS.QB.map((stat) => {
        const prior = espnLineFor(backupName, stat)
        return { player: backupName, stat, team: teamCode, opponent: oppCode, prior: prior ?? undefined }
      })
      const res = await apiFetch('/api/prop-model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targets, lines: buildLines(), preseason: !!isPreseason, eventDate }),
        signal: AbortSignal.timeout(180000),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? `Model API returned ${res.status}`)
      const projs = Array.isArray(json.projections) ? json.projections : []
      // Only keep the rows if this backup is still the one under center.
      if (Object.values(exitedQbsRef.current).some((e) => e.backup === backupName)) {
        backupProjectedRef.current = backupName
        setBackupProjections(projs)
      }
    } catch {
      // Silent: the backup's accumulating live stats still show in the table.
    } finally {
      backupInflightRef.current = false
      setBackupLoading(false)
    }
  }

  // Mid-game QB substitution tracking — fully derived every live poll, for
  // every team, so a returning starter swaps straight back in:
  //  - active QB = whoever's attempts grew since the last poll (sticky).
  //  - EXITED when another QB has held the job 2+ polls AND the starter has
  //    a roster injury flag, or never threw while the backup has 8+ attempts
  //    past Q1 (surprise scratch). Garbage-time mop-up without an injury
  //    flag does NOT trigger — both QBs' live numbers just show.
  //  - swap-back the moment the starter's attempts move again.
  useEffect(() => {
    if (!isLive || !liveBoxScore || sport.toUpperCase() !== 'NFL') return
    const codes = modelTeamCodes()
    const next: Record<string, { backup: string; quarter: number; teamEspn: string }> = { ...exitedQbsRef.current }
    let mutated = false
    for (const slot of effectiveLineup) {
      if (slot.slotPos !== 'QB') continue
      const espnTeam = slot.team === codes.our ? teamAbbr : opponentAbbr
      if (!espnTeam) continue
      const qbs = teamQbs(liveBoxScore, espnTeam)
      if (!qbs.length) continue
      const byName = new Map(qbs.map((q) => [q.name, q]))
      const starter = byName.get(slot.effectiveName)
        ?? qbs.find((q) => namesMatch(q.name, slot.effectiveName)) ?? null
      const starterName = starter?.name ?? slot.effectiveName
      const prevActive = activeQbRef.current.get(espnTeam)
      let mover: string | null = null
      for (const q of qbs) {
        const prev = prevQbAttemptsRef.current.get(q.name) ?? 0
        if (q.attempts > prev) mover = q.name
        prevQbAttemptsRef.current.set(q.name, q.attempts)
      }
      if (mover && mover !== prevActive) {
        activeQbRef.current.set(espnTeam, mover)
      }
      const active = activeQbRef.current.get(espnTeam)
        ?? (starter ? starterName : qbs[0].name)
      if (!activeQbRef.current.get(espnTeam)) activeQbRef.current.set(espnTeam, active)
      stallRef.current.set(starterName, active === starterName ? 0 : (stallRef.current.get(starterName) ?? 0) + 1)
      const stall = stallRef.current.get(starterName) ?? 0

      // Swap-back: the starter is throwing again.
      if (next[starterName] && mover === starterName) {
        delete next[starterName]
        mutated = true
        continue
      }
      if (next[starterName]) continue // still out; backup already handled
      const flag = rosterFlagFor(starterName)
      const starterAtt = starter?.attempts ?? 0
      const activeQb = byName.get(active) ?? qbs.find((q) => namesMatch(q.name, active)) ?? null
      const injuryExit = !!flag && active !== starterName && stall >= 2
      const scratchExit = starterAtt === 0 && (activeQb?.attempts ?? 0) >= 8 && liveQuarters >= 2 && active !== starterName
      if ((injuryExit || scratchExit) && active) {
        next[starterName] = { backup: active, quarter: liveQuarters, teamEspn: espnTeam }
        mutated = true
        const teamCode = slot.team
        const oppCode = slot.opponent
        void runBackupProjection(active, teamCode, oppCode)
      }
    }
    if (mutated) {
      exitedQbsRef.current = next
      setExitedQbs(next)
    }
  }, [isLive, liveBoxScore, rosterInjuries, effectiveLineup, sport, teamAbbr, opponentAbbr])

  // The Odds API line (from /api/props when ODDS_API_KEY is set) — fallback
  // when the Docker scraper has nothing for this player/stat.
  const oddsApiLineFor = (name: string, stat: string): { line: number; book: string; over: number | null; under: number | null; books: number } | null => {
    const pos = props?.projections?.find((x) => x.name === name)?.position ?? ''
    const wantStat = stat === 'tds' ? (pos === 'QB' ? 'passing_tds' : null) : stat
    if (!wantStat) return null
    const want = normalizePlayerName(name)
    const player = props?.players?.find((pl) => normalizePlayerName(pl.name) === want)
    const hit = player?.props.find((x) => x.stat === wantStat && x.over != null && x.under != null)
    return hit ? { line: hit.line, book: props?.bookmaker ?? 'sportsbook', over: hit.over, under: hit.under, books: 1 } : null
  }

  // DraftKings prop line for a model row: matches the DK-only scraper payload
  // by normalized player name + exact stat. Only real over/under lines
  // qualify — alternates ("25+ Rushing Yards"), milestones ("2+ Passing
  // Touchdowns"), combo markets ("Pass + Rush Yds") and odds-only markets
  // ("Anytime TD Scorer", "First Touchdown Scorer") carry no O/U odds and
  // are excluded.
  //
  // The DK slate can still list several distinct O/U numbers for one
  // player+stat (full-game line plus derivatives sharing a market label), so
  // candidates are clustered on line value and the biggest cluster wins; the
  // DraftKings entry wins within it, else the median.
  const DK_RE = /draftkings|(^|\s)dk(\s|$)/i
  const displayBook = (book: string): string => (DK_RE.test(book) ? 'DraftKings' : book)
  // Scheduled kickoff (ms). Line captures at or after it are in-play and must
  // never be presented as a pre-game line (the server enforces the same rule
  // when freezing the graded closing line).
  const kickoffMs = (() => {
    const raw = (ledger as any)?.kickoff
    if (!raw) return null
    const t = Date.parse(raw)
    return Number.isFinite(t) ? t : null
  })()

  // Board stat keys a model stat may be published under (DK spells the same
  // market several ways across sportsseasons; the model "tds" is total TDs,
  // whose only standard O/U market is passing TDs).
  const modelStatKeys = (name: string, stat: string): string[] => {
    if (stat === 'tds') {
      const pos = props?.projections?.find((x) => x.name === name)?.position ?? ''
      return pos === 'QB' ? ['passing_tds'] : []
    }
    if (stat === 'passing_yards') return ['passing_yards', 'pass_yds', 'pass_yards']
    if (stat === 'rushing_yards') return ['rushing_yards', 'rush_yds', 'rush_yards']
    if (stat === 'receiving_yards') return ['receiving_yards', 'rec_yds', 'rec_yards']
    if (stat === 'receptions') return ['receptions']
    return [stat]
  }
  const scrapedLineFor = (name: string, stat: string): { line: number; book: string; over: number | null; under: number | null; books: number } | null => {
    const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
    const want = norm(name)
    const all: { line: number; book: string; over: number | null; under: number | null }[] = []
    const results = scraperData?.results
    if (!results || typeof results !== 'object') return oddsApiLineFor(name, stat)
    // Model "tds" is total TDs. The only standard O/U TD market is passing TDs
    // (QBs); for RB/WR/TE there is no O/U total-TD line — anytime/first/last TD
    // are odds-only (line 0.0, no over/under). Map QB tds → passing_tds.
    const wantStats: string[] = modelStatKeys(name, stat)
    if (!wantStats.length) return oddsApiLineFor(name, stat)
    for (const [bookKey, b] of Object.entries(results) as [string, any][]) {
      const list = (b as any)?.props
      if (!Array.isArray(list)) continue
      for (const p of list) {
        const s = (p?.stat ?? '').toLowerCase()
        if (!wantStats.includes(s)) continue
        // Real O/U line only: must carry both sides' odds and a positive line.
        if (typeof p?.line !== 'number' || p.line <= 0) continue
        if (p?.over == null || p?.under == null) continue
        // Belt-and-suspenders: drop alternate/combo/leader markets by name.
        const market = String(p?.market ?? '').toLowerCase()
        if (market.includes('+') || market.includes('most')) continue

        // Match player name. Token-based: every token of one name must appear
        // in the other (suffixes like Jr/Sr/III stripped). This rejects
        // shared-last-name collisions ("Bijan Robinson" vs "Brian Robinson")
        // while accepting "Michael Pittman" vs "Michael Pittman Jr".
        const SUFFIX = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v', 'junior', 'senior'])
        const wantToks = norm(name).split(' ').filter(Boolean).filter((w) => !SUFFIX.has(w))
        const scrapedToks = norm(p.player ?? '').split(' ').filter(Boolean).filter((w) => !SUFFIX.has(w))
        const scrapedName = scrapedToks.join(' ')
        const nameMatch = scrapedName === want
          || (wantToks.length > 0 && wantToks.every((w) => scrapedName.includes(w)))
          || (scrapedToks.length > 0 && scrapedToks.every((s) => want.includes(s)))
          // NFL abbrev: "T.Tagovailoa" → "ttagovailoa", drop the first char →
          // "tagovailoa" which matches "tua tagovailoa".
          || (wantToks.length === 1 && want.length > 3 && scrapedName.includes(want.slice(1)))
        if (nameMatch) {
          // Keep the sportsbook's own tag, falling back to the payload's book
          // key (e.g. "draftkings") so the DK default can be identified.
          all.push({ line: p.line, book: p.sportsbook ?? bookKey ?? '', over: p.over ?? null, under: p.under ?? null })
        }
      }
    }
    if (!all.length) return oddsApiLineFor(name, stat)
    if (all.length === 1) {
      const only = all[0]
      return { line: only.line, book: displayBook(only.book), over: only.over, under: only.under, books: 1 }
    }
    // Cluster candidate lines: sort, then cut a new cluster wherever the gap
    // exceeds the tolerance (relative to the median, floored so small-unit
    // stats like receptions still split genuinely different lines).
    const sorted = [...all].sort((a, b) => a.line - b.line)
    const median = sorted[Math.floor(sorted.length / 2)].line
    const tol = Math.max(0.75, Math.abs(median) * 0.05)
    const clusters: (typeof all)[] = []
    for (const c of sorted) {
      const last = clusters[clusters.length - 1]
      if (last && c.line - last[last.length - 1].line <= tol) last.push(c)
      else clusters.push([c])
    }
    const booksOf = (cl: typeof all): Set<string> =>
      new Set(cl.map((c) => c.book.toLowerCase()))
    const hasDk = (cl: typeof all): boolean => cl.some((c) => DK_RE.test(c.book))
    clusters.sort((a, b) =>
      booksOf(b).size - booksOf(a).size
      || Number(hasDk(b)) - Number(hasDk(a))
      || b.length - a.length,
    )
    const winner = clusters[0]
    const dkEntry = winner.find((c) => DK_RE.test(c.book))
    const chosen = dkEntry ?? [...winner].sort((a, b) => a.line - b.line)[Math.floor(winner.length / 2)]
    return {
      line: chosen.line,
      book: displayBook(chosen.book),
      over: chosen.over,
      under: chosen.under,
      books: booksOf(winner).size,
    }
  }

  // Sort model rows by position: QB → RB → WR → TE for the NFL; guards →
  // forwards → center for the NBA — using the ESPN projection positions the
  // targets were built from, falling back to the lineup slot (covers
  // swapped-in contenders). Combined slots ("PG/SG") take their primary.
  const posFor = (name: string): number => {
    const p = (props?.projections?.find((x) => x.name === name)?.position
      ?? effectiveLineup.find((s) => s.effectiveName === name)?.slotPos ?? '').trim()
    if (isNbaModel) {
      const primary = p.split('/')[0].trim().toUpperCase()
      const idx = NBA_POS_ORDER.indexOf(primary)
      return idx === -1 ? NBA_POS_ORDER.length : idx
    }
    const idx = POS_ORDER.indexOf(p.startsWith('WR') ? 'WR' : p)
    return idx === -1 ? 99 : idx
  }
  const activeResults = isNfl && displayVersion === 'v4' && modelResultsV4 ? modelResultsV4
    : isNfl && displayVersion === 'v5' && modelResultsV5 ? modelResultsV5 : modelResults
  const sortedModel = [...(activeResults ?? [])].filter((r) => {
    // Only show model results for the effective lineup (Out starters are
    // replaced by their contender before the run). In final phase the saved
    // snapshot is the frozen truth — the live outlook may have shifted since
    // (trades, depth-chart churn), so it must not filter snapshot rows out.
    // And if the outlook failed to load at all, an empty set must not blank
    // a valid model result.
    if (phase === 'final') return true
    if (effectiveNames.size === 0) return true
    return effectiveNames.has(r.player)
  }).sort((a, b) => posFor(a.player) - posFor(b.player) || a.player.localeCompare(b.player))

  // ESPN line coverage per player: how many stats the player has ESPN projections for
  const espnCoverage = useMemo(() => {
    const map = new Map<string, { count: number; total: number }>()
    const markets = ['passing_yards', 'rushing_yards', 'receiving_yards', 'receptions', 'tds']
    for (const p of (props?.projections ?? [])) {
      if (!map.has(p.name)) map.set(p.name, { count: 0, total: markets.length })
      const cov = map.get(p.name)!
      for (const line of p.lines) {
        const hasLine = line.value != null && line.value > 0
        if (markets.includes(line.label.replace(/ /g, '').toLowerCase()) || markets.some(m => line.label.toLowerCase().includes(m.split('_')[0]))) {
          if (hasLine) cov.count++
        }
      }
    }
    return map
  }, [props?.projections])

  // Group by player for the "player + sub-lines" view requested — one player header
  // with its modeled markets (yards / receptions / TDs) as sub-rows.
  const groupedModel: { player: string; rows: ModelProjection[] }[] = (() => {
    if (!sortedModel.length && !(backupProjections ?? []).length) return []
    const map = new Map<string, ModelProjection[]>()
    for (const r of sortedModel) {
      const list = map.get(r.player)
      if (list) list.push(r)
      else map.set(r.player, [r])
    }
    // Preserve the QB→WR sort via first occurrence in sortedModel
    const seen = new Set<string>()
    const ordered: string[] = []
    for (const r of sortedModel) if (!seen.has(r.player)) { seen.add(r.player); ordered.push(r.player) }
    const groups = ordered.map((player) => ({ player, rows: map.get(player)! }))
    // Splice mid-game backup projections directly after the exited starter.
    for (const [starter, exit] of Object.entries(exitedQbs)) {
      const rows = (backupProjections ?? []).filter((r) => r.player === exit.backup)
      if (!rows.length || groups.some((g) => g.player === exit.backup)) continue
      const idx = groups.findIndex((g) => g.player === starter)
      if (idx >= 0) groups.splice(idx + 1, 0, { player: exit.backup, rows })
      else groups.push({ player: exit.backup, rows })
    }
    return groups
  })()

  // Team sections for the model table — one bordered table per team (ours
  // first), each internally ordered guards → forwards → center. Row membership:
  // the row's own team when present, else the lineup slot it was projected
  // from.
  const modelTeamSections = (() => {
    const codes = modelTeamCodes()
    const lineupTeamFor = (player: string): string | null =>
      effectiveLineup.find((s) => s.effectiveName === player)?.team ?? null
    const buckets: Record<string, typeof groupedModel> = {
      [codes.our]: [],
      [codes.opp]: [],
    }
    for (const g of groupedModel) {
      const team = (g.rows.find((r) => r.team)?.team ?? lineupTeamFor(g.player) ?? '').toUpperCase()
      if (!sameTeamCode(team, codes.our) && !sameTeamCode(team, codes.opp) && buckets[team] === undefined) continue
      const key = sameTeamCode(team, codes.our) ? codes.our
        : sameTeamCode(team, codes.opp) ? codes.opp
        : team in buckets ? team : codes.our
      buckets[key].push(g)
    }
    return [
      { abbr: codes.our, name: teamName },
      { abbr: codes.opp, name: opponentName },
    ].map((s) => ({ ...s, groups: buckets[s.abbr] ?? [] }))
  })()

  // Data-vintage stamp from the model (max gameday in its input frame) — the
  // honest freshness signal, not when the run happened.
  // Per-player line movement across the banked hourly snapshots: each modeled
  // row's line in capture order. Only rows captured at least twice are shown
  // (one snapshot is not movement). Post-kickoff captures are excluded — the
  // hourly refresh stops banking them, but a late page open could add one.
  const lineHistoryFor = (name: string, stat: string): { at: string; line: number }[] => {
    const snaps = Array.isArray((ledger as any)?.lines) ? (ledger as any).lines : []
    if (snaps.length < 2) return []
    const stats = modelStatKeys(name, stat)
    if (!stats.length) return []
    const cut = kickoffMs
    const out: { at: string; line: number }[] = []
    for (const snap of snaps) {
      const at = Date.parse(snap?.recordedAt ?? '')
      if (cut != null && Number.isFinite(at) && at >= cut) continue
      const hit = (snap?.lines ?? []).find((r: any) =>
        r && stats.includes(String(r.stat).toLowerCase())
        && typeof r.line === 'number' && r.line > 0
        && typeof r.player === 'string' && namesMatch(r.player, name))
      if (hit) out.push({ at: snap.recordedAt, line: hit.line })
    }
    return out
  }

  const modelDataThrough = (() => {
    const stamps = (modelResults ?? [])
      .map((r) => r.last_updated)
      .filter((v): v is string => !!v)
      .map((v) => v.slice(0, 10))
      .sort()
    const iso = stamps[stamps.length - 1]
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
    return `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`
  })()

  // Only show refresh button when the model's data vintage changed since last run
  const showRefreshButton = modelRunDate != null && modelDataThrough != null && modelDataThrough !== prevModelDataThrough

  const confStyle = (conf: string) =>
    conf === 'high' ? 'text-fs-turf bg-fs-turf/15' : conf === 'medium' ? 'text-fs-gold bg-fs-gold/15' : 'text-fs-red bg-fs-red/15'

  // Pick for every modeled row with a real book line (shared by the table,
  // the "best edges" strip and the final scorecard). A manual line override
  // wins over the scraped default when the user typed one.
  const manualLineKey = (name: string, stat: string): string => `${name}|${stat}`
  const manualLineFor = (name: string, stat: string): number | null => {
    const raw = manualLines[manualLineKey(name, stat)]
    if (raw == null || raw.trim() === '') return null
    const v = Number(raw)
    return Number.isFinite(v) && v > 0 ? v : null
  }
  const effectiveLineFor = (r: ModelProjection): { line: number; book: string; over: number | null; under: number | null; books: number; manual: boolean } | null => {
    const manual = manualLineFor(r.player, r.stat)
    if (manual != null) return { line: manual, book: 'manual', over: null, under: null, books: 0, manual: true }
    const def = defaultLineFor(r)
    return def ? { ...def, manual: false } : null
  }
  // Default (non-manual) line for a row: the frozen snapshot line when the row
  // carries one, else the current scraped board — except after the final, when
  // the current slate belongs to other games and must not impersonate this one.
  const defaultLineFor = (r: ModelProjection): { line: number; book: string; over: number | null; under: number | null; books: number } | null => {
    if (r.line != null && r.line > 0) {
      return { line: r.line, book: r.book ?? 'snapshot', over: r.over ?? null, under: r.under ?? null, books: r.books ?? 0 }
    }
    if (phase === 'final') return null
    return scrapedLineFor(r.player, r.stat)
  }
  const pickFor = (r: ModelProjection) => {
    const book = effectiveLineFor(r)
    if (!book || r.projection == null || r.pred_sd == null) return null
    if (r.v4?.dist) {
      // V4: probabilities from the predictive distribution, side by EV at the
      // DraftKings price (propmodel/v4/selection.py mirror).
      const pk = r.model_version === 'v5'
        ? selectPickV4(r.v4.dist, book.line, book.over, book.under, r.v4.flags ?? [], { ...DEFAULT_V4_SELECTION, min_ev: -1, rules: V5_PAGE_RULES })
        : selectPickV4(r.v4.dist, book.line, book.over, book.under, r.v4.flags ?? [])
      const live = pk.pOver + pk.pUnder
      return {
        book,
        edge: { pick: pk.side, prob: live > 0 ? pk.pOver / live : 0.5, edge: pk.edge, edgeZ: pk.edgeZ, beatsVig: pk.playable, strong: pk.playable && pk.confidence === 'high' },
        v4: pk,
      }
    }
    const edge = computeOverUnderEdge(r.projection, r.pred_sd, book.line)
    return edge ? { book, edge, v4: null } : null
  }

  // Headline strip. V3: top 3 by pick probability (unchanged). V4: only
  // playable picks, ranked by EV, at most one per player — may be empty.
  const bestEdges = (() => {
    const priced = groupedModel
      .flatMap((g) => g.rows)
      .map((r) => ({ r, p: pickFor(r) }))
      .filter((x): x is { r: ModelProjection; p: NonNullable<ReturnType<typeof pickFor>> } => !!x.p)
    // V5: headline picks need a fitted calibration map; none ships, so none.
    if (displayVersion === 'v5' && modelResultsV5) return []
    if (displayVersion !== 'v4' || !modelResultsV4) {
      return priced.sort((a, b) => pickConfidencePct(b.p.edge) - pickConfidencePct(a.p.edge)).slice(0, 3)
    }
    const seen = new Set<string>()
    return priced
      .filter((x) => x.p.v4?.playable && (x.p.v4.ev ?? 0) >= 0.06 && x.p.v4.pWin >= 0.56)
      .sort((a, b) => (b.p.v4!.ev ?? 0) - (a.p.v4!.ev ?? 0))
      .filter((x) => (seen.has(x.r.player) ? false : (seen.add(x.r.player), true)))
      .slice(0, 5)
  })()

  // Rows whose line actually moved across the banked captures.
  const lineMovements = (() => {
    if (phase !== 'pre') return []
    const out: { player: string; stat: string; hist: { at: string; line: number }[] }[] = []
    for (const g of groupedModel) {
      for (const r of g.rows) {
        const hist = lineHistoryFor(r.player, r.stat)
        if (hist.length >= 2) out.push({ player: r.player, stat: r.stat, hist })
      }
    }
    return out.slice(0, 12)
  })()

  // Final scorecard: frozen picks graded against the final box score.
  const scorecard = (() => {
    if (!gameFinal || !liveStats) return null
    let picks = 0
    let hits = 0
    let pushes = 0
    const errors: number[] = []
    for (const g of groupedModel) {
      for (const r of g.rows) {
        const actual = liveStats?.[r.player]?.[r.stat]
        if (actual == null || r.projection == null) continue
        errors.push(Math.abs(actual - r.projection))
        const p = pickFor(r)
        if (!p) continue
        if (actual === p.book.line) { pushes++; continue }
        picks++
        if ((p.edge.pick === 'over') === (actual > p.book.line)) hits++
      }
    }
    if (!errors.length) return null
    return { picks, hits, pushes, graded: errors.length }
  })()

  // Non-NFL scorecard (live + final): frozen pre-game picks scored against
  // current actuals at the closing lines. The NFL table computes its own
  // inline below; this one feeds the PlayerProjections strip.
  const anyScorecard = (() => {
    if (isModelSport || !comparing || !liveStats) return null
    const preRows = ((ledger?.pre?.rows ?? []) as any[])
    if (!preRows.length) return null
    try {
      return scorePicks(preRows, liveStats as Record<string, Record<string, number | null>>, closingLineMap(ledger))
    } catch { return null }
  })()

  const heading = phase === 'final' ? 'Model vs Final' : phase === 'live' ? 'Model vs Live' : 'Game Preview'
  const noSnapshot = phase === 'final' && ledgerChecked && !ledger?.pre?.rows?.length
  if (hideWhenEmpty && noSnapshot) return null

  // Non-NFL projection table: both teams when projectionTeams="both" (game
  // page single panel), one team when "ours".
  // Same local calendar date the game header prints (the reader's timezone),
  // falling back to the feed's day only when no timestamp was passed.
  const eventDateLabel = (() => {
    const parsed = eventDateIso ? Date.parse(eventDateIso) : NaN
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toLocaleDateString('en-US', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
      })
    }
    if (eventDate && /^\d{8}$/.test(eventDate)) {
      return `${eventDate.slice(4, 6)}/${eventDate.slice(6, 8)}/${eventDate.slice(0, 4)}`
    }
    return null
  })()

  const projectionTeamList = projectionTeams === 'ours'
    ? [{ abbr: teamAbbr, name: teamName }]
    : [{ abbr: teamAbbr, name: teamName }, { abbr: opponentAbbr, name: opponentName }]

  return (
    <div className="animate-fade-in-up mt-4 pt-3" style={{ borderTop: `1px solid ${teamColor}20` }}>
      <div className="flex items-center justify-between gap-2 mb-3">
        <h3 className="fs-eyebrow" style={{ '--tint': teamColor } as React.CSSProperties}>{heading}</h3>
        {!compact ? (
        <button
          onClick={onBack}
          className="hover-bright text-xs px-2 py-1 rounded text-fs-muted hover:text-fs-text"
          style={{ backgroundColor: `${teamColor}15`, border: `1px solid ${teamColor}25`, '--card-color': teamColor } as React.CSSProperties}
        >
          &larr; Back
        </button>
        ) : null}
      </div>

      <p className="text-sm text-fs-muted mb-4">
        {teamName} <span className="text-fs-muted-2">vs</span> {opponentName}
        {eventDateLabel ? <span className="text-fs-muted-2"> &middot; {eventDateLabel}</span> : null}
      </p>

      {/* Game odds: moneyline + spread + total (pre-game only — stale after kickoff) */}
      {!compact && phase === 'pre' && (odds ? (
        <div className="rounded-lg p-4 mb-4" style={{ backgroundColor: `${teamColor}0a`, border: `1px solid ${teamColor}18` }}>
          <p className="fs-eyebrow mb-2" style={{ '--tint': teamColor } as React.CSSProperties}>Game Odds &middot; {odds.sportsbook}</p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-fs-muted-2 mb-1">Moneyline</p>
              <div className="space-y-1 text-sm">
                <div className="flex justify-between"><span className="text-fs-muted">{odds.our.abbr}</span><span className="font-mono text-fs-text">{formatPrice(odds.our.moneyline)}</span></div>
                <div className="flex justify-between"><span className="text-fs-muted">{odds.opponent.abbr}</span><span className="font-mono text-fs-text">{formatPrice(odds.opponent.moneyline)}</span></div>
              </div>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-fs-muted-2 mb-1">Spread</p>
              <p className="text-sm text-fs-text font-mono">{odds.spread != null ? `${odds.spread > 0 ? '+' : ''}${odds.spread}` : '—'}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wider text-fs-muted-2 mb-1">Total</p>
              <p className="text-sm text-fs-text font-mono">{odds.overUnder != null ? `${odds.overUnder} O/U` : '—'}</p>
            </div>
          </div>
        </div>
      ) : oddsStatus === 'loading' ? (
        <div className="animate-pulse space-y-2 mb-4">
          <div className="fs-skeleton h-4 w-2/3" />
          <div className="fs-skeleton h-4 w-1/3" />
        </div>
      ) : (
        <p className="text-sm text-fs-muted-2 mb-4">
          {oddsStatus === 'no-game'
            ? 'Odds will appear once this game is posted on the board.'
            : oddsStatus === 'error'
              ? 'Odds are temporarily unavailable — check back soon.'
              : 'Odds not yet posted for this game.'}
        </p>
      ))}

      {/* Fantasy updates for star players */}
      {isNfl && !compact && phase === 'pre' && (
        <div>
          <p className="fs-eyebrow mb-2" style={{ '--tint': teamColor } as React.CSSProperties}>Fantasy Updates</p>
          {fantasyError && !ourStarters && !oppStarters ? (
            <p className="text-sm text-fs-muted">{fantasyError}</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 sm:gap-4 min-w-0">
              {[ourStarters, oppStarters].map((starters, si) => (
                <div key={si} className="rounded-lg p-3" style={{ backgroundColor: `${teamColor}0a`, border: `1px solid ${teamColor}16` }}>
                  <p className="text-xs font-medium mb-2 uppercase tracking-wider" style={{ color: si === 0 ? teamColor : undefined, opacity: si === 0 ? 1 : 0.7 }}>
                    {si === 0 ? teamName : opponentName}
                  </p>
                  {!starters ? (
                    <div className="animate-pulse space-y-2">
                      <div className="fs-skeleton h-7" style={{ backgroundColor: `${teamColor}12` }} />
                      <div className="fs-skeleton h-7" style={{ backgroundColor: `${teamColor}12` }} />
                    </div>
                  ) : starters.length === 0 ? (
                    <p className="text-xs text-fs-muted-2">No outlook data</p>
                  ) : (
                    <div className="space-y-1.5">
                      {starters.map((s) => (
                        <div key={s.pos} className="flex items-baseline justify-between gap-2">
                          <div className="flex items-baseline gap-2 min-w-0">
                            <span className="fs-meta shrink-0">{slotLabel(s.pos)}</span>
                            <span className="text-sm text-fs-text/85 truncate">{s.player ? s.player.name : '—'}</span>
                            {s.player && INJURY_LABEL[s.player.injuryTier] && (
                              <span className="text-[11px] font-bold px-1 py-0.5 rounded shrink-0 text-fs-red bg-fs-red/15" title={s.player.injuryDetail}>
                                {INJURY_LABEL[s.player.injuryTier]}
                              </span>
                            )}
                          </div>
                          {s.player && s.player.projectedPoints > 0 && (
                            <span className="text-xs text-fs-muted shrink-0 tabular-nums fs-mono">{s.player.projectedPoints} FP</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!isModelSport && (
        <PlayerProjections
          projections={(props?.projections ?? null) as ProjectionRow[] | null}
          bookPlayers={(props?.players ?? null) as BookPlayer[] | null}
          bookmaker={props?.bookmaker}
          teams={projectionTeamList}
          teamColor={teamColor}
          loading={props == null}
          matchup={props?.matchup ?? null}
          liveStats={liveStats as Record<string, Record<string, number | null>> | null}
          gameFinal={gameFinal}
          scorecard={anyScorecard}
          closingAt={(() => {
            const at = (ledger as any)?.finalLines?.recordedAt
            if (!at) return null
            try {
              return new Date(at).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })
            } catch { return null }
          })()}
          closingFrozen={(ledger as any)?.finalLines?.frozen ?? false}
        />
      )}

      {noSnapshot && (
        <p className="mt-4 text-sm text-fs-muted-2">
          No pre-game model snapshot was saved for this game, so there is nothing to grade. Snapshots are
          locked automatically when a game page is opened before kickoff.
        </p>
      )}

      {/* Prop Model projections (Python pipeline). Renders as soon as the lineup
          is known (or a run is in flight / done) — previously it required
          non-empty ESPN projections, so a slow/failed /api/props hid the whole
          section including the manual Run button. */}
      {isNfl && !noSnapshot ? <PropTracker version={displayVersion} teamColor={teamColor} /> : null}

      {isModelSport && !noSnapshot && (ourProjected.length > 0 || oppProjected.length > 0 || effectiveLineup.length > 0 || modelLoading || (modelResults?.length ?? 0) > 0 || modelError != null || fantasyError != null) && (
        <div className="mt-4">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <p className="fs-eyebrow" style={{ '--tint': teamColor } as React.CSSProperties}>Prop Model</p>
              {isNfl && (modelResultsV4 || modelResultsV5) ? (
                <div role="group" aria-label="Model version" className="flex gap-1">
                  {(['v3', 'v4', 'v5'] as const).filter((v) => v === 'v3' || (v === 'v4' ? !!modelResultsV4 : !!modelResultsV5)).map((v) => (
                    <button key={v} type="button" aria-pressed={displayVersion === v} onClick={() => setDisplayVersion(v)}
                      title={v === 'v5' ? 'V5 (experimental, pending independent backtest): V4 engine + QB role mixture; probabilities uncalibrated until a calibration map is fitted; no headline picks without calibration' : v === 'v4' ? 'V4 (experimental, pending independent backtest): opportunity x efficiency, distributional probabilities, EV at the DraftKings price' : 'V3: current production model'}
                      className={'text-[10px] px-1.5 py-0.5 rounded border ' + (displayVersion === v ? 'border-fs-gold text-fs-text bg-fs-gold/10' : 'border-fs-line text-fs-muted hover:text-fs-text')}>
                      {v.toUpperCase()}{v !== 'v3' ? ' beta' : ''}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div>
            {modelLoading ? (
              <span className="text-xs font-semibold px-4 py-2 rounded-lg shadow-sm" style={{ backgroundColor: `${teamColor}20`, color: teamColor }}>
                Running…
              </span>
            ) : phase !== 'pre' ? (
              ledger?.pre ? <span className="text-xs text-fs-muted-2">Pre-game snapshot</span> : null
            ) : modelResults && showRefreshButton ? (
              <button
                onClick={runModel}
                className="hover-bright text-xs font-semibold px-4 py-2 rounded-lg text-fs-bg shadow-sm"
                style={{ backgroundColor: teamColor, '--card-color': teamColor } as React.CSSProperties}
              >
                ↻ Refresh (new data)
              </button>
            ) : modelResults ? (
              <span className="text-xs text-fs-muted-2">Current</span>
            ) : (
              <button
                onClick={runModel}
                className="hover-bright text-xs font-semibold px-4 py-2 rounded-lg text-fs-bg shadow-sm"
                style={{ backgroundColor: teamColor, '--card-color': teamColor } as React.CSSProperties}
              >
                ▶ Run model
              </button>
            )}
            </div>
          </div>
          
          <PropTableLegend
            teamColor={teamColor}
            extra={[
              { term: 'Range', meaning: 'The likely range under the projection (25th–75th percentile). Narrow means the model is sure; wide means boom-or-bust.' },
              { term: 'role ±x%', meaning: 'How much the projection was adjusted for a recent role change (more targets, new starter). Shown when the last few games look different.' },
            ]}
          />
          <p className="text-xs text-fs-muted-2 mb-2">
            {phase === 'pre'
              ? 'Our projection per player (recent form × opponent defense × Vegas game script) against the sportsbook line. Lines default to DraftKings — type any line to override.'
              : phase === 'live'
                ? 'Pre-game projections, locked before kickoff, against the live box score.'
                : 'Pre-game projections, locked before kickoff, graded against the final box score.'}
            {modelDataThrough ? <> · Data through {modelDataThrough}</> : null}
            {phase === 'live' ? (
              <>
                {' '}·{' '}
                <span className="font-bold text-fs-red">● LIVE{liveQuarters > 0 ? ` ${periodLabel(sport, liveQuarters)}` : ''}</span>
                {liveStatusLabel ? <span> · {liveStatusLabel}</span> : null}
                {!ledger?.pre ? <span> · locking pre-game snapshot…</span> : null}
                {backupLoading ? <span> · projecting backup…</span> : null}
              </>
            ) : null}
          </p>

          {phase === 'pre' && bestEdges.length > 0 && !modelLoading ? (
            <div className="flex flex-wrap gap-2 mb-3" aria-label="Best edges">
              {bestEdges.map(({ r, p }) => {
                const st = EDGE_STYLES[p.edge.pick]
                return (
                  <span key={`${r.player}-${r.stat}`} className="rounded-lg px-2.5 py-1.5 text-xs" style={{ backgroundColor: `${teamColor}0c`, border: `1px solid ${teamColor}1c` }}>
                    <span className={`font-bold ${st.fg}`}>{st.label} {p.book.line}</span>{' '}
                    <span className="text-fs-text/85">{r.player.split(' ').slice(-1)[0]} {r.stat_label}</span>{' '}
                    <span className="text-fs-muted-2">· proj {r.projection} · {pickConfidencePct(p.edge)}%</span>
                  </span>
                )
              })}
            </div>
          ) : null}

          {scorecard ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3 rounded-lg px-3 py-2 text-xs" style={{ backgroundColor: `${teamColor}0c`, border: `1px solid ${teamColor}1c` }}>
              <span className="text-fs-text font-semibold">
                Picks {scorecard.hits}/{scorecard.picks}
                {scorecard.picks > 0 ? ` (${Math.round((scorecard.hits / scorecard.picks) * 100)}%)` : ''}
              </span>
              {scorecard.pushes > 0 ? <span className="text-fs-muted">{scorecard.pushes} push{scorecard.pushes === 1 ? '' : 'es'}</span> : null}
              <span className="text-fs-muted">{scorecard.graded} projections graded</span>
              {(ledger as any)?.finalLines ? (
                <span className="text-fs-muted-2" title="Picks are graded against the frozen closing lines — the most recent book-line snapshot before the game ended. Lines refresh hourly pre-game.">
                  · closing lines {(() => { try { return new Date((ledger as any).finalLines.recordedAt).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) } catch { return '' } })()}
                  {(ledger as any).finalLines.frozen ? ' (frozen)' : ''}
                </span>
              ) : null}
            </div>
          ) : null}
          {!scorecard && phase === 'pre' && Array.isArray((ledger as any)?.lines) && (ledger as any).lines.length > 0 ? (
            <p className="text-[11px] text-fs-muted-2 mb-2">
              Lines refresh hourly before kickoff · {(ledger as any).lines.length} snapshot{(ledger as any).lines.length === 1 ? '' : 's'} banked — the latest pre-game snapshot before kickoff freezes as the closing lines for grading.
            </p>
          ) : null}

          {lineMovements.length > 0 ? (
            <div
              className="mb-3 rounded-lg px-3 py-2"
              style={{ backgroundColor: `${teamColor}0c`, border: `1px solid ${teamColor}1c` }}
            >
              <p className="text-[11px] font-semibold text-fs-text mb-1">
                Line movement · {(ledger as any).lines.length} captures
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {lineMovements.map(({ player, stat, hist }) => {
                  const first = hist[0].line
                  const last = hist[hist.length - 1].line
                  const delta = Math.round((last - first) * 100) / 100
                  const moved = delta !== 0
                  const vals = hist.map((h) => h.line)
                  return (
                    <span key={`${player}-${stat}`} className="text-[11px] text-fs-muted">
                      {player} {statLabel(stat)}{' '}
                      <span className="font-mono text-fs-text">
                        {vals.length > 4 ? `${first} → … → ${last}` : vals.join(' → ')}
                      </span>
                      {moved ? (
                        <span className={delta > 0 ? 'text-fs-gold' : 'text-fs-turf'}>
                          {' '}({delta > 0 ? '+' : ''}{delta})
                        </span>
                      ) : (
                        <span className="text-fs-muted-2"> (no change)</span>
                      )}
                    </span>
                  )
                })}
              </div>
            </div>
          ) : null}

          {showLive && !gameFinal ? (
            <p className="text-[11px] text-fs-muted-2 mb-2">
              Live column: stat so far, and how far ahead (+) or behind (−) the projection's pace it is.
            </p>
          ) : null}

          {modelLoading ? (
            <div className="animate-pulse space-y-2">
              <div className="fs-skeleton h-7" style={{ backgroundColor: `${teamColor}12` }} />
              <div className="fs-skeleton h-7" style={{ backgroundColor: `${teamColor}12` }} />
            </div>
          ) : modelError ? (
            <div className="rounded-lg p-3 text-sm text-fs-red" style={{ backgroundColor: `${teamColor}08`, border: `1px solid ${teamColor}14` }}>
              {modelError}
            </div>
          ) : modelTeamSections.some((s) => s.groups.length > 0) ? (
            modelTeamSections.filter((s) => s.groups.length > 0).map((section) => (
            <div key={section.abbr} className="overflow-x-auto rounded-lg mb-3" style={{ border: `1px solid ${teamColor}16` }}>
              <div
                className="px-2.5 py-1.5 text-[11px] font-bold uppercase tracking-wider"
                style={{ backgroundColor: `${teamColor}0a`, color: `${teamColor}`, borderBottom: `1px solid ${teamColor}14`, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}
              >
                <span>{section.name}</span>
                <span className="text-[10px] font-medium text-fs-muted-2 normal-case tracking-normal">
                  {section.abbr} · {section.groups.reduce((n, g) => n + g.rows.length, 0)} line{section.groups.reduce((n, g) => n + g.rows.length, 0) === 1 ? '' : 's'}
                </span>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-fs-muted-2" style={{ backgroundColor: `${teamColor}08` }}>
                    <th scope="col" className="text-left px-2.5 py-1.5 font-medium">Player</th>
                    <th scope="col" className="text-left px-2 py-1.5 font-medium">Stat</th>
                    <th scope="col" className="text-right px-2 py-1.5 font-medium" title="Projection, with the likely range (25th–75th percentile) underneath">Proj</th>
                    <th scope="col" className="text-right px-2 py-1.5 font-medium" title="Editable — defaults to the DraftKings line; type any line to override">Line</th>
                    <th scope="col" className="text-right px-2 py-1.5 font-medium">Pick</th>
                    {showLive ? (
                      <th scope="col" className="text-right px-2 py-1.5 font-medium">{gameFinal ? 'Final' : 'Live'}</th>
                    ) : null}
                    <th scope="col" className="text-right px-2.5 py-1.5 font-medium">Conf</th>
                  </tr>
                </thead>
                <tbody>
                  {section.groups.map((group) =>
                    group.rows.map((r, idx) => {
                      const def = defaultLineFor(r)
                      const isFirst = idx === 0
                      const pick = pickFor(r)
                      return (
                        <tr
                          key={`${r.player}-${r.stat}`}
                          className="text-fs-text/75"
                          style={{
                            borderTop: isFirst ? `1px solid ${teamColor}16` : `1px solid ${teamColor}0c`,
                            backgroundColor: isFirst ? `${teamColor}04` : undefined,
                          }}
                        >
                          {isFirst ? (
                            <td
                              rowSpan={group.rows.length}
                              className="px-2.5 py-2 align-top whitespace-nowrap border-r"
                              style={{ borderColor: `${teamColor}10`, backgroundColor: `${teamColor}06` }}
                            >
                              <span className="font-medium text-fs-text/90">{group.player}</span>
                              {(() => {
                                const pos = (props?.projections?.find((x) => x.name === group.player)?.position
                                  ?? effectiveLineup.find((s) => s.effectiveName === group.player)?.slotPos
                                  ?? (Object.values(exitedQbs).some((e) => e.backup === group.player) ? 'QB' : '')) ?? ''
                                if (!pos) return null
                                return (
                                  <span
                                    title="Position"
                                    className="mt-0.5 inline-block px-1.5 py-px rounded text-[10px] font-bold tracking-widest"
                                    style={{ color: teamColor, backgroundColor: `${teamColor}1c` }}
                                  >
                                    {pos}
                                  </span>
                                )
                              })()}
                              {(() => {
                                const isOut = !!exitedQbs[group.player]
                                const isBackup = Object.values(exitedQbs).some((e) => e.backup === group.player)
                                const sub = effectiveLineup.find((s) => s.effectiveName === group.player)?.substituteFor
                                const flag = rosterFlagFor(group.player)
                                if (!isOut && !isBackup && !sub && !flag) return null
                                return (
                                  <span className="mt-0.5 flex flex-wrap gap-1">
                                    {isOut ? (
                                      <span className="px-1.5 py-px rounded text-[10px] font-bold bg-fs-red/15 text-fs-red">EXITED</span>
                                    ) : null}
                                    {isBackup ? (
                                      <span className="px-1.5 py-px rounded text-[10px] font-bold bg-fs-turf/15 text-fs-turf">IN · BACKUP</span>
                                    ) : null}
                                    {sub && !isBackup ? (
                                      <span className="px-1.5 py-px rounded text-[10px] text-fs-gold bg-fs-gold/15" title={`Starting for ${sub} (out)`}>
                                        FOR {sub.split(' ').pop()?.toUpperCase()}
                                      </span>
                                    ) : null}
                                    {flag ? (
                                      <span className="px-1.5 py-px rounded text-[10px] text-fs-muted bg-white/5" title={`${flag.status}${flag.date ? ` · ${flag.date}` : ''}`}>
                                        {flag.status.toUpperCase().slice(0, 4)}
                                      </span>
                                    ) : null}
                                  </span>
                                )
                              })()}
                            </td>
                          ) : null}
                          <td className="px-2 py-1.5 text-fs-muted" title={r.note ?? undefined}>
                            {r.stat_label}
                          </td>
                          <td
                            className="px-2 py-1.5 text-right font-mono tabular-nums text-fs-text"
                            title={[
                              r.p10 != null ? `p10 ${r.p10} · p25 ${r.p25} · p50 ${r.p50} · p75 ${r.p75} · p90 ${r.p90}` : null,
                              r.refused_reason,
                            ].filter(Boolean).join(' · ') || undefined}
                          >
                            {r.projection != null ? r.projection : <span className="text-fs-muted-2" title={r.refused_reason ?? undefined}>n/a</span>}
                            {r.projection != null && (r.p25 != null && r.p75 != null ? (
                              <span className="block text-[10px] text-fs-muted-2">{r.p25}–{r.p75}</span>
                            ) : r.low != null && r.high != null ? (
                              <span className="block text-[10px] text-fs-muted-2">{r.low}–{r.high}</span>
                            ) : null)}
                          </td>
                          <td className="px-2 py-1.5 text-right font-mono tabular-nums text-fs-muted" title={
                            manualLineFor(r.player, r.stat) != null
                              ? `Manual line — clear the field to restore the ${def?.book ?? 'book'} default (${def?.line ?? '—'})`
                              : def
                                ? `${def.book} · over ${def.over ?? '—'} / under ${def.under ?? '—'}${def.books ? ` · ${def.books} book${def.books === 1 ? '' : 's'}` : ''} · type a number to override`
                                : (phase === 'final'
                                  ? 'No pre-game line was locked for this market — type a line to grade one.'
                                  : (!scraperData
                                    ? 'Scrape pending…'
                                    : (r.stat === 'tds' && (props?.projections?.find((x) => x.name === r.player)?.position ?? '') !== 'QB'
                                      ? 'No O/U total-TD line is posted for non-QBs — books only price anytime/first/last TD as odds. Type a line to grade one anyway.'
                                      : 'No scraped line for this market — the books have no O/U posted for this player/stat. Type a line to grade one anyway.')))
                          }>
                            <input
                              type="number"
                              step="0.5"
                              min="0"
                              aria-label={`${r.player} ${r.stat_label} line`}
                              value={manualLines[manualLineKey(r.player, r.stat)] ?? ''}
                              placeholder={def != null ? String(def.line) : '—'}
                              onChange={(e) => {
                                const v = e.target.value
                                const k = manualLineKey(r.player, r.stat)
                                setManualLines((prev) => {
                                  const next = { ...prev }
                                  if (v.trim() === '') delete next[k]
                                  else next[k] = v
                                  return next
                                })
                              }}
                              className="w-20 bg-transparent text-right font-mono tabular-nums px-1 py-0.5 rounded border border-transparent hover:border-fs-line focus:border-fs-gold focus:outline-none placeholder:text-fs-muted"
                            />
                          </td>
                          <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                            {pick ? (() => {
                              const st = EDGE_STYLES[pick.edge.pick]
                              const pct = pickConfidencePct(pick.edge)
                              return (
                                <span
                                  className={`text-[11px] font-bold px-1.5 py-0.5 rounded whitespace-nowrap ${pick.edge.strong ? st.strongBg : st.bg} ${pick.edge.strong ? st.strongFg : st.fg}`}
                                  title={`${st.label} vs ${pick.book.book} ${pick.book.line}: ${pct}% · projection ${pick.edge.edge > 0 ? '+' : ''}${pick.edge.edge.toFixed(1)} ${r.unit} vs line`}
                                >
                                  {st.label} {pct}%
                                </span>
                              )
                            })() : <span className="text-fs-muted-2">—</span>}
                          </td>
                          {showLive ? (
                            <td className="px-2 py-1.5 text-right font-mono tabular-nums" title={
                              liveStatusLabel ? `ESPN box score · ${liveStatusLabel}` : 'ESPN box score'
                            }>
                              {(() => {
                                const lv = liveStats?.[r.player]?.[r.stat]
                                if (lv == null) return <span className="text-fs-muted-2">—</span>
                                if (gameFinal) {
                                  // Post-game: final actual, and whether the pick cashed.
                                  const graded = pick
                                    ? (lv === pick.book.line ? 'PUSH' : (pick.edge.pick === 'over') === (lv > pick.book.line) ? 'HIT' : 'MISS')
                                    : null
                                  return (
                                    <>
                                      <span className="text-fs-text">{lv}</span>
                                      {graded ? (
                                        <span className={`block text-[10px] font-bold ${graded === 'HIT' ? 'text-fs-turf' : graded === 'MISS' ? 'text-fs-red' : 'text-fs-muted'}`}>
                                          {graded}
                                        </span>
                                      ) : null}
                                    </>
                                  )
                                }
                                // Live: accumulated so far + delta vs expected pace
                                // (expected = model × quarters-played/4).
                                const frac = Math.min(Math.max(liveQuarters, 1), 4) / 4
                                const expected = r.projection != null ? r.projection * frac : null
                                const delta = expected != null ? lv - expected : null
                                return (
                                  <>
                                    <span className="text-fs-text">{lv}</span>
                                    {delta != null && (
                                      <span
                                        className={`block text-[10px] tabular-nums ${delta >= 0 ? 'text-fs-turf' : 'text-fs-red'}`}
                                        title={`expected ${expected!.toFixed(1)} by Q${liveQuarters} (model × ${frac.toFixed(2)})`}
                                      >
                                        {delta > 0 ? '+' : ''}{delta.toFixed(1)}
                                      </span>
                                    )}
                                  </>
                                )
                              })()}
                            </td>
                          ) : null}
                          <td className="px-2.5 py-1.5 text-right whitespace-nowrap">
                            <span
                              className={`text-[11px] font-bold px-2 py-0.5 rounded ${confStyle(r.confidence)}`}
                              title={[
                                r.reliability != null ? `reliability ${r.reliability}/100` : null,
                                `${r.n_games} games of history`,
                                r.role_factor != null && Math.abs(r.role_factor - 1) > 0.08 ? `role ${r.role_factor > 1 ? '+' : ''}${((r.role_factor - 1) * 100).toFixed(0)}%` : null,
                                ...(Array.isArray(r.warnings) ? r.warnings : []),
                              ].filter(Boolean).join(' · ')}
                            >
                              {r.confidence.toUpperCase()}
                            </span>
                            {Array.isArray(r.warnings) && r.warnings.length > 0 ? (
                              <span className="ml-1 text-fs-gold" title={r.warnings.join('; ')}>⚠</span>
                            ) : null}
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
            ))
          ) : modelResults && modelResults.length === 0 ? (
            <p className="text-sm text-fs-muted-2">No projections returned.</p>
          ) : null}

          {/* Scraped sportsbook lines — collapsed by default, pre-game only */}
          {phase === 'pre' && (
          <div className="mt-2 rounded-lg overflow-hidden" style={{ border: `1px solid ${teamColor}16` }}>
            <button
              onClick={() => setShowScraper((v) => !v)}
              className="hover-bright w-full flex items-center justify-between gap-2 px-3 py-2 text-xs"
              style={{ backgroundColor: `${teamColor}08`, '--card-color': teamColor } as React.CSSProperties}
            >
              <span className="text-fs-muted">
                {scraperLoading ? (
                  'Scraping lines…'
                ) : scraperData ? (
                  <>Scraped lines · <span className="font-mono text-fs-text">{scraperData.totalProps || 0} props</span> · {Object.keys(scraperData.results || {}).length} books</>
                ) : scraperError ? (
                  <span className="text-fs-red">Scraped lines · failed</span>
                ) : (
                  'Scraped lines'
                )}
              </span>
              <span className="text-fs-muted-2">{showScraper ? '▾' : '▸'}</span>
            </button>
            {showScraper && (
              <div className="px-3 py-2 text-xs" style={{ borderTop: `1px solid ${teamColor}12` }}>
                {scraperLoading ? (
                  <span className="text-fs-muted-2">⏳ Auto-scraping…</span>
                ) : scraperData ? (
                  <>
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-fs-green font-medium">✓ Scraped {scraperData.totalProps || 0} props</span>
                      <span className="text-fs-muted-2">
                        {scraperData.scrapeTime ? new Date(scraperData.scrapeTime).toLocaleTimeString() : ''}
                      </span>
                    </div>
                    {Object.entries(scraperData.results || {}).map(([book, data]: [string, any]) => (
                      <div key={book} className="flex items-center gap-2 mb-1">
                        <span className="font-medium capitalize">{book}:</span>
                        <span>{data.count || 0} props</span>
                        {data.error && (
                          <span className="text-fs-muted-2 truncate" title={data.error}>
                            · {data.error}
                          </span>
                        )}
                        {data.timestamp && (
                          <span className="text-fs-muted-2 ml-auto">
                            {new Date(data.timestamp).toLocaleTimeString()}
                          </span>
                        )}
                      </div>
                    ))}
                    {(scraperData.totalProps ?? 0) === 0 && (
                      <p className="text-fs-muted-2 mt-1">
                        No lines came back — books block datacenter IPs and the free fallback found nothing. Set ODDS_API_KEY for Odds API lines.
                      </p>
                    )}
                  </>
                ) : scraperError ? (
                  <span className="text-fs-red">{scraperError}</span>
                ) : (
                  <span className="text-fs-muted-2">Scraping next game…</span>
                )}
              </div>
            )}
          </div>
          )}
        </div>
      )}
    </div>
  )
}
