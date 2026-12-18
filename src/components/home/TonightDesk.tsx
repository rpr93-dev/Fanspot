'use client'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import {
  relevanceSort,
  shiftDateKey,
  todayKey,
  formatTipoff,
  SPORT_KEYS,
  SPORT_SLUGS,
  type NormalizedGame,
  type SportKey,
} from '@/lib/models'
import { useFavorites } from '@/hooks/useFavorites'
import { useLivePoll } from '@/hooks/useLivePoll'
import { NewsFeed } from '@/components/NewsFeed'
import { ErrorState } from '@/components/feedback'
import { PlayerHeadshot } from '@/components/PlayerHeadshot'
import { AmbientColors } from '@/components/AmbientTheme'
import { SPORT_THEME } from '@/lib/sportTheme'
import { teamAccent } from '@/lib/teamColor'
import { fairChances, type GamePreview, type PreviewTeam } from '@/lib/gamePreview'

/**
 * The home screen. A desk with the day's games on the left, nothing selected
 * in the middle until the reader picks one (a short overview, games worth a
 * look and top stories), and an around-the-league rail on wide screens.
 * Picking a game opens its pregame preview in place — matchup, who's out,
 * players to watch, recent form and team news — with links to the full game
 * hub. Selection and day live in the URL (?game=nba-401910133&date=20261218),
 * so Back and shared links work.
 */

type Standing = {
  abbr: string
  name: string
  logo: string
  conference?: string
  wins: number
  losses: number
  pct: number
  extra?: Record<string, string>
}
type StandingsPayload = { groups?: { name: string; divisions: { name: string; teams: Standing[] }[] }[] }

const TEAM_SPORTS = SPORT_KEYS.filter((s) => s !== 'F1') as SportKey[]
const gameKey = (g: NormalizedGame) => `${SPORT_SLUGS[g.sport]}-${g.id}`
const isFinal = (g: NormalizedGame) => g.status.phase === 'final'
const ml = (n: number | null) => (n == null ? '' : n > 0 ? `+${n}` : `−${Math.abs(n)}`)

function deskHref(params: { date?: string | null; game?: string | null }) {
  const q = new URLSearchParams()
  if (params.date) q.set('date', params.date)
  if (params.game) q.set('game', params.game)
  const s = q.toString()
  return s ? `/?${s}` : '/'
}

function dayLabel(key: string, today: string) {
  const y = +key.slice(0, 4), m = +key.slice(4, 6) - 1, d = +key.slice(6, 8)
  const date = new Date(y, m, d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })
  if (key === today) return `Tonight, ${date.replace(/^\w+, /, '')}`
  if (key === shiftDateKey(today, -1)) return `Yesterday, ${date.replace(/^\w+, /, '')}`
  if (key === shiftDateKey(today, 1)) return `Tomorrow, ${date.replace(/^\w+, /, '')}`
  return date
}

/* -------------------------------------------------------------------------- */

export function TonightDesk() {
  const params = useSearchParams()
  const [today, setToday] = useState<string | null>(null)
  useEffect(() => setToday(todayKey()), [])
  const rawDate = params.get('date')
  const date = rawDate && /^\d{8}$/.test(rawDate) ? rawDate : today
  const selectedKey = params.get('game')
  const [league, setLeague] = useState<SportKey | 'ALL'>('ALL')
  const [games, setGames] = useState<NormalizedGame[] | null>(null)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const { favoriteAbbrs, hydrated } = useFavorites()

  const load = useCallback(async () => {
    if (!date) return
    try {
      const res = await apiFetch(`/api/scoreboard/multi?date=${date}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(String(res.status))
      const json = await res.json()
      setGames(TEAM_SPORTS.flatMap((s) => json?.leagues?.[s] ?? []))
      setLoadedFor(date)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [date])

  useEffect(() => {
    setGames(null)
    void load()
  }, [load])

  useLivePoll(
    load,
    () => (games?.some((g) => g.status.phase === 'live') ? 30_000 : 5 * 60_000),
    [load, games != null],
  )

  const all = useMemo(() => {
    if (!games) return []
    // League blocks in a fixed order; within each, live first then by start.
    return TEAM_SPORTS.flatMap((s) => relevanceSort(games.filter((g) => g.sport === s), hydrated ? favoriteAbbrs : undefined))
  }, [games, hydrated, favoriteAbbrs])
  const leaguesToday = TEAM_SPORTS.filter((s) => all.some((g) => g.sport === s))
  const shown = league === 'ALL' ? all : all.filter((g) => g.sport === league)
  const selected = selectedKey ? all.find((g) => gameKey(g) === selectedKey) ?? null : null

  if (!date || !today) return <div className="fs-skeleton h-96" aria-hidden="true" />

  const slate = (
    <aside className="tn-slate" aria-labelledby="tn-day">
      <div className="flex items-center gap-2 mb-3">
        <Link href={deskHref({ date: shiftDateKey(date, -1) })} className="tn-daybtn" aria-label="Previous day" scroll={false}>
          ‹
        </Link>
        <h1 id="tn-day" className="fs-title text-[1.35rem] flex-1 text-center">
          {dayLabel(date, today)}
        </h1>
        <Link href={deskHref({ date: shiftDateKey(date, 1) })} className="tn-daybtn" aria-label="Next day" scroll={false}>
          ›
        </Link>
      </div>
      {games && leaguesToday.length > 1 && (
        <div className="flex flex-wrap gap-1.5 mb-3" role="group" aria-label="League">
          {(['ALL', ...leaguesToday] as const).map((l) => {
            const n = l === 'ALL' ? all.length : all.filter((g) => g.sport === l).length
            const color = l === 'ALL' ? null : SPORT_THEME[l].accent
            return (
              <button
                key={l}
                type="button"
                aria-pressed={league === l}
                onClick={() => setLeague(l)}
                className={`fs-chip inline-flex items-center gap-1.5 ${league === l ? 'fs-chip-active' : ''}`}
                style={color ? ({ '--tint': color } as React.CSSProperties) : undefined}
              >
                {color && <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full" style={{ background: color }} />}
                {l === 'ALL' ? 'All' : l}
                <span className="opacity-60 tabular-nums">{n}</span>
              </button>
            )
          })}
        </div>
      )}
      {!games ? (
        failed ? (
          <ErrorState message="Couldn't load the games for this day." onRetry={() => void load()} />
        ) : (
          <div className="space-y-2" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((i) => <div key={i} className="fs-skeleton h-[4.6rem]" />)}
          </div>
        )
      ) : shown.length === 0 ? (
        <p className="text-fs-muted-2 py-6">No games on this day. Use the arrows to try another.</p>
      ) : (
        <ol className="tn-games" aria-label="Games">
          {shown.map((g, i) => (
            <li key={gameKey(g)}>
              {league === 'ALL' && (i === 0 || shown[i - 1].sport !== g.sport) && (
                <p className="tn-group" style={{ '--c': SPORT_THEME[g.sport].accent } as React.CSSProperties}>
                  {g.sport}
                </p>
              )}
              <SlateRow game={g} date={date} active={selected?.id === g.id} />
            </li>
          ))}
        </ol>
      )}
    </aside>
  )

  return (
    <div className={`tn-desk ${selected ? 'tn-viewing' : ''}`}>
      {slate}
      <section className="tn-main min-w-0" aria-live="polite">
        {selected ? (
          <GamePreviewPanel key={gameKey(selected)} game={selected} date={date} />
        ) : games && loadedFor === date ? (
          <Overview games={all} date={date} today={today} />
        ) : (
          <div className="fs-skeleton h-64" aria-hidden="true" />
        )}
      </section>
      <aside className="tn-rail" aria-label="Around the league">
        <DeskRail sports={selected ? [selected.sport] : leaguesToday.slice(0, 2)} highlight={selected ? [selected.away.abbr, selected.home.abbr] : []} />
      </aside>
    </div>
  )
}

/* -------------------------------------------------------------------------- */

function SlateRow({ game: g, date, active }: { game: NormalizedGame; date: string; active: boolean }) {
  const live = g.status.phase === 'live'
  const fin = isFinal(g)
  const awayC = teamAccent(g.sport, g.away.abbr) ?? 'transparent'
  const homeC = teamAccent(g.sport, g.home.abbr) ?? 'transparent'
  const when = live
    ? g.status.periodLabel && g.status.clock ? `${g.status.periodLabel} ${g.status.clock}` : 'Live'
    : fin ? 'Final' : formatTipoff(g.date)
  const side = (s: typeof g.away, line: string | null) => (
    <span className="tn-side">
      {s.logo ? <img src={s.logo} alt="" className="w-[22px] h-[22px] object-contain" loading="lazy" /> : <span className="w-[22px]" />}
      <b className={fin && s.winner === false ? 'text-fs-muted-2 font-semibold' : ''}>{s.abbr}</b>
      {!fin && !live && s.recordSummary && <small>{s.recordSummary}</small>}
      <span className="ml-auto tabular-nums">
        {fin || live ? <b className={fin && s.winner === false ? 'text-fs-muted-2' : ''}>{s.scoreDisplay}</b> : <small>{line}</small>}
      </span>
    </span>
  )
  const spread = g.odds?.spread
  const fav = g.odds && g.odds.homeMoneyline != null && g.odds.awayMoneyline != null ? (g.odds.homeMoneyline < g.odds.awayMoneyline ? 'home' : 'away') : null
  const spreadText = spread != null && fav ? `${fav === 'home' ? g.home.abbr : g.away.abbr} −${Math.abs(spread)}` : null
  const totalText = g.odds?.total != null ? `O/U ${g.odds.total}` : null
  return (
    <Link
      href={deskHref({ date, game: gameKey(g) })}
      scroll={false}
      aria-current={active ? 'true' : undefined}
      className={`tn-row ${active ? 'tn-row-active' : ''}`}
      style={{ '--away': awayC, '--home': homeC } as React.CSSProperties}
    >
      <span className={`tn-when ${live ? 'text-fs-red' : fin ? 'text-fs-text' : ''}`}>{when}</span>
      <span className="grid gap-1 min-w-0">
        {side(g.away, spreadText)}
        {side(g.home, totalText)}
      </span>
    </Link>
  )
}

/* -------------------------------------------------------------------------- */

function recordPct(r: string | null) {
  const m = r?.match(/^(\d+)-(\d+)/)
  if (!m) return 0.5
  const w = +m[1], l = +m[2]
  return w + l ? w / (w + l) : 0.5
}

function Overview({ games, date, today }: { games: NormalizedGame[]; date: string; today: string }) {
  const open = games.filter((g) => !isFinal(g))
  const finals = games.filter(isFinal)
  const isToday = date === today
  const score = (g: NormalizedGame) =>
    recordPct(g.away.recordSummary) + recordPct(g.home.recordSummary) - Math.min(Math.abs(g.odds?.spread ?? 15), 15) / 15 + (g.status.phase === 'live' ? 1 : 0)
  const picks = (open.length ? open : games).slice().sort((a, b) => score(b) - score(a)).slice(0, 4)
  const why = (g: NormalizedGame) => {
    const r: string[] = []
    if (g.status.phase === 'live') r.push('on now')
    if (g.odds?.spread != null && Math.abs(g.odds.spread) <= 2.5 && g.sport !== 'NHL' && g.sport !== 'MLB') r.push('the book has it close')
    if (recordPct(g.away.recordSummary) > 0.6 && recordPct(g.home.recordSummary) > 0.6) r.push('two winning teams')
    const s = r.join(', ')
    return s ? s[0].toUpperCase() + s.slice(1) + '.' : ''
  }
  const byLeague = TEAM_SPORTS.filter((s) => games.some((g) => g.sport === s))
    .map((s) => `${games.filter((g) => g.sport === s).length} ${s}`)
    .join(', ')
  return (
    <div className="space-y-5">
      <section className="fs-panel p-5 sm:p-6">
        <h2 className="fs-title text-3xl sm:text-4xl">
          {games.length ? `${games.length} game${games.length === 1 ? '' : 's'} ${isToday ? 'tonight' : 'on this day'}` : 'No games on this day'}
        </h2>
        <p className="text-fs-muted-2 mt-2 max-w-[62ch]">
          {games.length
            ? `${byLeague}${finals.length && open.length ? `. ${finals.length} already final` : ''}. Pick any game to see the matchup, who's out, players to watch and the news.`
            : 'Use the arrows to move to another day.'}
        </p>
      </section>

      {picks.length > 0 && (
        <section className="fs-panel p-5 sm:p-6" aria-labelledby="tn-picks">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="tn-picks" className="fs-title text-xl">{isToday ? 'Worth a look tonight' : 'Worth a look'}</h2>
            <span className="fs-meta">Ranked by records and how close the line is</span>
          </div>
          <ul className="grid gap-3 mt-4 sm:grid-cols-2 2xl:grid-cols-4">
            {picks.map((g) => (
              <li key={gameKey(g)}>
                <Link
                  href={deskHref({ date, game: gameKey(g) })}
                  scroll={false}
                  className="tn-pick"
                  style={{ '--away': teamAccent(g.sport, g.away.abbr) ?? '#8e9cb2', '--home': teamAccent(g.sport, g.home.abbr) ?? '#8e9cb2' } as React.CSSProperties}
                >
                  <span className="flex gap-2">
                    <img src={g.away.logo} alt="" className="w-9 h-9 object-contain" />
                    <img src={g.home.logo} alt="" className="w-9 h-9 object-contain" />
                  </span>
                  <b className="text-[17px] leading-tight">
                    {g.away.name.split(' ').pop()} at {g.home.name.split(' ').pop()}
                  </b>
                  <span className="text-fs-muted-2 text-sm">
                    {g.sport}, {isFinal(g) ? `final ${g.away.scoreDisplay}–${g.home.scoreDisplay}` : g.status.phase === 'live' ? 'live now' : formatTipoff(g.date)}
                  </span>
                  {why(g) && <span className="text-sm text-fs-text/80">{why(g)}</span>}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="fs-panel p-5 sm:p-6" aria-labelledby="tn-stories">
        <div className="flex items-baseline justify-between gap-2 mb-3">
          <h2 id="tn-stories" className="fs-title text-xl">Top stories</h2>
          <Link href="/news" className="fs-meta hover:text-fs-text">All news</Link>
        </div>
        <NewsFeed ranking="balanced" limit={8} layout="list" compact initialFilter="all" />
      </section>
    </div>
  )
}

/* -------------------------------------------------------------------------- */

function useStandings(sport: SportKey | null) {
  const [data, setData] = useState<StandingsPayload | null>(null)
  useEffect(() => {
    if (!sport) return
    let cancelled = false
    apiFetch(`/api/standings-league?sport=${sport}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled) setData(j) })
      .catch(() => { if (!cancelled) setData(null) })
    return () => { cancelled = true }
  }, [sport])
  return data
}

type Row = Standing & { conf: string; rankKey: number }
/** Flattened standings. NHL ranks by points (its pct is null); others by win pct. */
function flatTeams(s: StandingsPayload | null): Row[] {
  return (s?.groups ?? []).flatMap((g) =>
    g.divisions.flatMap((d) =>
      d.teams.map((t) => {
        const pts = Number(t.extra?.points)
        const pct = t.pct ?? (t.wins + t.losses ? t.wins / (t.wins + t.losses) : 0)
        return { ...t, conf: g.name, rankKey: Number.isFinite(pts) && t.pct == null ? pts : pct }
      }),
    ),
  )
}

function GamePreviewPanel({ game: g, date }: { game: NormalizedGame; date: string }) {
  const [preview, setPreview] = useState<GamePreview | null>(null)
  const [failed, setFailed] = useState(false)
  const standings = useStandings(g.sport)
  const awayC = teamAccent(g.sport, g.away.abbr)
  const homeC = teamAccent(g.sport, g.home.abbr)
  const hub = `/${SPORT_SLUGS[g.sport]}/game/${g.id}`

  const load = useCallback(async () => {
    setFailed(false)
    try {
      const res = await apiFetch(`/api/game-preview?sport=${g.sport}&eventId=${g.id}`)
      if (!res.ok) throw new Error(String(res.status))
      setPreview((await res.json()).preview)
    } catch {
      setFailed(true)
    }
  }, [g.sport, g.id])
  useEffect(() => { void load() }, [load])

  const teams = flatTeams(standings)
  const confRank = (abbr: string) => {
    const t = teams.find((x) => x.abbr === abbr)
    if (!t) return null
    const conf = teams.filter((x) => x.conf === t.conf).sort((a, b) => b.rankKey - a.rankKey || b.wins - a.wins)
    return { t, rank: conf.findIndex((x) => x.abbr === abbr) + 1, conf: t.conf }
  }
  const ptByAbbr = (abbr: string): PreviewTeam | undefined => preview?.teams.find((t) => t.abbr === abbr)
  const chance = fairChances(preview?.odds?.awayMoneyline ?? g.odds?.awayMoneyline ?? null, preview?.odds?.homeMoneyline ?? g.odds?.homeMoneyline ?? null)
  const fin = isFinal(g)

  const side = (s: typeof g.away, where: 'away' | 'home') => {
    const info = confRank(s.abbr)
    const pt = ptByAbbr(s.abbr)
    const venueRec = info?.t.extra?.[where === 'home' ? 'Home' : 'Road']
    const right = where === 'home'
    return (
      <div className={`grid gap-3 ${right ? 'sm:justify-items-end sm:text-right' : ''}`}>
        <span className={`flex items-center gap-3 ${right ? 'sm:flex-row-reverse' : ''}`}>
          <img src={s.logo} alt="" className="w-12 h-12 object-contain" />
          <span className="grid">
            <b className="text-xl tracking-tight" style={{ color: (where === 'away' ? awayC : homeC) ?? undefined }}>{s.name}</b>
            <small className="text-fs-muted-2">
              {s.recordSummary}
              {info ? `, ${ordinal(info.rank)} in the ${info.conf.replace(/ern$/, '')}` : ''}
            </small>
          </span>
        </span>
        <dl className={`flex gap-5 ${right ? 'sm:flex-row-reverse' : ''}`}>
          {info?.t.extra?.streak && <Fact k="Streak" v={info.t.extra.streak} />}
          {venueRec && <Fact k={where === 'home' ? 'At home' : 'On the road'} v={venueRec} />}
        </dl>
        {pt && pt.form.length > 0 && (
          <p className={`flex gap-1 ${right ? 'sm:justify-end' : ''}`} aria-label="Last five games, oldest to newest">
            {pt.form.map((f, i) => (
              <span key={i} title={`${f.atVs} ${f.opponent} ${f.score}`} className={`tn-wl ${f.result === 'W' ? 'tn-w' : f.result === 'L' ? 'tn-l' : ''}`}>
                {f.result ?? '–'}
              </span>
            ))}
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <AmbientColors a={awayC} b={homeC} />
      <Link href={deskHref({ date })} scroll={false} className="tn-back fs-meta hover:text-fs-text">‹ All games</Link>

      <section className="fs-panel fs-game-head p-5 sm:p-6" style={{ '--away': awayC ?? 'transparent', '--home': homeC ?? 'transparent' } as React.CSSProperties}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="fs-title text-3xl sm:text-4xl">
              {fin ? `${g.away.name.split(' ').pop()} ${g.away.scoreDisplay}, ${g.home.name.split(' ').pop()} ${g.home.scoreDisplay}` : `${g.away.name.split(' ').pop()} at ${g.home.name.split(' ').pop()}`}
            </h2>
            <p className="text-fs-text/75 mt-2">
              {fin ? 'Final. ' : g.status.phase === 'live' ? `Live, ${g.status.shortDetail ?? ''}. ` : `${formatTipoff(g.date)}. `}
              {g.venueName ? `${g.venueName}${g.venueCity ? `, ${g.venueCity}` : ''}.` : ''}
              {g.broadcast ? ` On ${g.broadcast}.` : ''}
            </p>
          </div>
          {preview?.odds && !fin && (
            <dl className="flex gap-6">
              {preview.odds.details && <Fact k="Line" v={preview.odds.details} big />}
              {preview.odds.overUnder != null && <Fact k="Total" v={String(preview.odds.overUnder)} big />}
              {preview.odds.awayMoneyline != null && <Fact k="Moneyline" v={`${ml(preview.odds.awayMoneyline)} / ${ml(preview.odds.homeMoneyline)}`} big />}
            </dl>
          )}
        </div>
        <div className="flex flex-wrap gap-2 mt-4">
          <Link href={hub} className="fs-btn">{fin ? 'Box score and plays' : g.status.phase === 'live' ? 'Watch and follow live' : 'Open the game hub'}</Link>
        </div>
      </section>

      <section className="fs-panel p-5 sm:p-6" aria-labelledby="tn-matchup">
        <h3 id="tn-matchup" className="fs-title text-xl">The matchup</h3>
        <div className="grid gap-5 sm:grid-cols-2 mt-4">
          {side(g.away, 'away')}
          {side(g.home, 'home')}
        </div>
        {chance && !fin && (
          <div className="mt-5">
            <div className="flex justify-between text-sm font-semibold mb-1.5">
              <span>{g.away.abbr} {Math.round(chance.away * 100)}%</span>
              <span>{g.home.abbr} {Math.round(chance.home * 100)}%</span>
            </div>
            <div className="flex gap-[3px] h-3 rounded-md overflow-hidden" role="img" aria-label={`${g.away.abbr} ${Math.round(chance.away * 100)} percent to win`}>
              <i style={{ width: `${chance.away * 100}%`, background: awayC ?? '#8e9cb2' }} />
              <i style={{ width: `${chance.home * 100}%`, background: homeC ?? '#8e9cb2' }} />
            </div>
            <p className="fs-meta mt-2">Chance to win from {preview?.odds?.provider ?? 'the book'}&apos;s moneylines with the margin taken out.</p>
          </div>
        )}
        {preview?.seriesSummary && <p className="fs-meta mt-3">Season series: {preview.seriesSummary}.</p>}
      </section>

      {failed ? (
        <ErrorState message="Couldn't load the preview for this game." onRetry={() => void load()} />
      ) : !preview ? (
        <div className="fs-skeleton h-48" aria-hidden="true" />
      ) : (
        <>
          <section className="fs-panel p-5 sm:p-6" aria-labelledby="tn-out">
            <h3 id="tn-out" className="fs-title text-xl">Who&apos;s out</h3>
            <div className="grid gap-5 sm:grid-cols-2 mt-3">
              {[g.away, g.home].map((s) => {
                const list = ptByAbbr(s.abbr)?.injuries ?? []
                return (
                  <div key={s.abbr}>
                    <p className="flex items-center gap-2 font-semibold mb-1.5"><img src={s.logo} alt="" className="w-5 h-5 object-contain" />{s.name.split(' ').pop()}</p>
                    {list.length === 0 ? (
                      <p className="text-fs-muted-2 text-sm">Nobody listed.</p>
                    ) : (
                      <ul className="divide-y divide-fs-line">
                        {list.map((p) => (
                          <li key={p.id ?? p.name} className="flex items-center gap-2.5 py-2">
                            <PlayerHeadshot sport={g.sport} athleteId={p.id} name={p.name} size={30} />
                            <span className="min-w-0 flex-1">{p.name}{p.detail ? <small className="text-fs-muted-2"> {p.detail}</small> : null}</span>
                            <span className={`tn-badge ${/out/i.test(p.status) ? 'tn-badge-out' : 'tn-badge-q'}`}>{p.status}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )
              })}
            </div>
          </section>

          <section className="fs-panel p-5 sm:p-6" aria-labelledby="tn-watch">
            <h3 id="tn-watch" className="fs-title text-xl">Players to watch</h3>
            <p className="fs-meta mt-1">Each team&apos;s season leaders who aren&apos;t on the injury list.</p>
            <div className="grid gap-5 sm:grid-cols-2 mt-3">
              {[g.away, g.home].map((s) => {
                const pt = ptByAbbr(s.abbr)
                const out = new Set((pt?.injuries ?? []).filter((p) => /out/i.test(p.status)).map((p) => p.id ?? p.name))
                const seen = new Set<string>()
                const leaders = (pt?.leaders ?? []).filter((l) => !out.has(l.id ?? l.name) && !seen.has(l.id ?? l.name) && seen.add(l.id ?? l.name))
                return (
                  <ul key={s.abbr} className="grid gap-2">
                    {leaders.length === 0 && <li className="text-fs-muted-2 text-sm">No season leaders listed for {s.abbr}.</li>}
                    {leaders.slice(0, 3).map((l) => {
                      const all = (pt?.leaders ?? []).filter((x) => (x.id ?? x.name) === (l.id ?? l.name))
                      return (
                        <li key={l.id ?? l.name} className="fs-panel-2 flex items-center gap-3 p-2.5">
                          <PlayerHeadshot sport={g.sport} athleteId={l.id} name={l.name} size={40} />
                          <span className="min-w-0 flex-1 grid">
                            <b className="truncate">{l.name}</b>
                            <small className="text-fs-muted-2">{s.abbr}</small>
                          </span>
                          <span className="flex gap-3 tabular-nums">
                            {all.map((x) => (
                              <span key={x.category} className="grid text-right leading-tight">
                                <b>{x.value}</b>
                                <small className="text-fs-muted-2">{x.label || x.category}</small>
                              </span>
                            ))}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                )
              })}
            </div>
          </section>

          {preview.news.length > 0 && (
            <section className="fs-panel p-5 sm:p-6" aria-labelledby="tn-news">
              <h3 id="tn-news" className="fs-title text-xl">News before the game</h3>
              <ul className="divide-y divide-fs-line mt-2">
                {preview.news.map((n) => (
                  <li key={n.url} className="py-2.5">
                    <a href={n.url} target="_blank" rel="noopener noreferrer" className="font-semibold hover:underline underline-offset-2">{n.headline}</a>
                    {n.published && <p className="fs-meta">{new Date(n.published).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</p>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="fs-panel p-5 sm:p-6 flex flex-wrap items-center justify-between gap-3">
            <p className="text-fs-muted-2 max-w-[60ch]">
              {fin ? 'The box score, every play and the graded props are in the game hub.' : 'Player props, our projections against the DraftKings line and the stream are in the game hub.'}
            </p>
            <Link href={hub} className="fs-btn">{fin ? 'Open the box score' : 'See the props'}</Link>
          </section>
        </>
      )}
    </div>
  )
}

function Fact({ k, v, big = false }: { k: string; v: string; big?: boolean }) {
  return (
    <div className="grid">
      <dt className="text-fs-muted-2 text-[13px]">{k}</dt>
      <dd className={`font-bold ${big ? 'text-xl' : 'text-[17px]'} tabular-nums`}>{v}</dd>
    </div>
  )
}

function ordinal(n: number) {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}

/* -------------------------------------------------------------------------- */

function DeskRail({ sports, highlight }: { sports: SportKey[]; highlight: string[] }) {
  return (
    <div className="grid gap-5">
      {sports.map((s) => <RailStandings key={s} sport={s} highlight={highlight} />)}
      {sports.length === 1 && (
        <section className="fs-panel p-5" aria-label={`${s1(sports)} headlines`}>
          <div className="flex items-baseline justify-between mb-3">
            <h2 className="fs-title text-lg">{s1(sports)} headlines</h2>
            <Link href={`/${SPORT_SLUGS[sports[0]]}`} className="fs-meta hover:text-fs-text">{s1(sports)} hub</Link>
          </div>
          <NewsFeed ranking="balanced" limit={5} layout="list" compact leagues={[SPORT_SLUGS[sports[0]] as 'nfl']} initialFilter={SPORT_SLUGS[sports[0]] as 'nfl'} />
        </section>
      )}
    </div>
  )
}
const s1 = (sports: SportKey[]) => sports[0]

function RailStandings({ sport, highlight }: { sport: SportKey; highlight: string[] }) {
  const data = useStandings(sport)
  const teams = flatTeams(data)
  if (!teams.length) return null
  const hl = teams.find((t) => highlight.includes(t.abbr))
  const pool = hl ? teams.filter((t) => t.conf === hl.conf) : teams
  const list = pool.slice().sort((a, b) => b.rankKey - a.rankKey || b.wins - a.wins).slice(0, hl ? 10 : 6)
  return (
    <section className="fs-panel p-5">
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="fs-title text-lg">{hl ? `${hl.conf}${sport === 'NFL' ? '' : ' Conference'}` : `${sport} top six`}</h2>
        <Link href={`/${SPORT_SLUGS[sport]}#standings`} className="fs-meta hover:text-fs-text">Standings</Link>
      </div>
      <table className="w-full text-sm tabular-nums">
        <thead>
          <tr className="text-fs-muted-2 text-xs"><th className="text-left font-medium py-1.5">Team</th><th className="text-right font-medium">W</th><th className="text-right font-medium">L</th><th className="text-right font-medium">{sport === 'NHL' ? 'Pts' : 'Pct'}</th></tr>
        </thead>
        <tbody>
          {list.map((t) => {
            const on = highlight.includes(t.abbr)
            return (
              <tr key={t.abbr} className="border-t border-fs-line" style={on ? { background: `color-mix(in srgb, ${teamAccent(sport, t.abbr) ?? '#8e9cb2'} 18%, transparent)` } : undefined}>
                <td className={`py-1.5 ${on ? 'font-semibold' : ''}`}><span className="flex items-center gap-2"><img src={t.logo} alt="" className="w-[18px] h-[18px] object-contain" />{t.name.split(' ').pop()}</span></td>
                <td className="text-right">{t.wins}</td>
                <td className="text-right">{t.losses}</td>
                <td className="text-right">{sport === 'NHL' ? t.extra?.points ?? '–' : t.rankKey.toFixed(3).replace(/^0/, '')}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}
