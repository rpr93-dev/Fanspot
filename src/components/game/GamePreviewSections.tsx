'use client'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { NormalizedGame, SportKey } from '@/lib/models'
import { ErrorState } from '@/components/feedback'
import { PlayerHeadshot } from '@/components/PlayerHeadshot'
import { teamAccent } from '@/lib/teamColor'
import { formatTipoff } from '@/lib/models'
import { AmbientColors } from '@/components/AmbientTheme'
import { fairChances, type GamePreview, type PreviewTeam } from '@/lib/gamePreview'

/**
 * Pregame preview sections shared by the Tonight desk and the game hub's
 * Overview tab before the start: the matchup (records, rank, streak, form,
 * no-vig chance to win), who's out, players to watch and team news. Data from
 * GET /api/game-preview + /api/standings-league; `footer` renders after the
 * sections once the preview has loaded (each host links to its own next step).
 */

type Standing = {
  abbr: string
  name: string
  logo: string
  conference?: string
  wins: number
  losses: number
  pct: number | null
  extra?: Record<string, string>
}
export type StandingsPayload = { groups?: { name: string; divisions: { name: string; teams: Standing[] }[] }[] }

export function useStandings(sport: SportKey | null) {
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

export type Row = Standing & { conf: string; rankKey: number }
/** Flattened standings. NHL ranks by points (its pct is null); others by win pct. */
export function flatTeams(s: StandingsPayload | null): Row[] {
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


/** Fetch the preview for a game; pass null (e.g. once a game has started) to skip. */
export function useGamePreview(g: Pick<NormalizedGame, 'sport' | 'id'> | null) {
  const [preview, setPreview] = useState<GamePreview | null>(null)
  const [failed, setFailed] = useState(false)
  const sport = g?.sport
  const id = g?.id
  const load = useCallback(async () => {
    if (!sport || !id) return
    setFailed(false)
    try {
      const res = await apiFetch(`/api/game-preview?sport=${sport}&eventId=${id}`)
      if (!res.ok) throw new Error(String(res.status))
      setPreview((await res.json()).preview)
    } catch {
      setFailed(true)
    }
  }, [sport, id])
  useEffect(() => { void load() }, [load])
  return { preview, failed, load }
}

export function GamePreviewSections({
  game: g,
  preview,
  failed,
  onRetry,
  afterMatchup,
  footer,
}: {
  game: NormalizedGame
  preview: GamePreview | null
  failed: boolean
  onRetry: () => void
  /** Rendered under the matchup panel. */
  afterMatchup?: ReactNode
  footer?: ReactNode
}) {
  const standings = useStandings(g.sport)
  const awayC = teamAccent(g.sport, g.away.abbr)
  const homeC = teamAccent(g.sport, g.home.abbr)
  const fin = g.status.phase === 'final'
  const teams = flatTeams(standings)
  const confRank = (abbr: string) => {
    const t = teams.find((x) => x.abbr === abbr)
    if (!t) return null
    const conf = teams.filter((x) => x.conf === t.conf).sort((a, b) => b.rankKey - a.rankKey || b.wins - a.wins)
    return { t, rank: conf.findIndex((x) => x.abbr === abbr) + 1, conf: t.conf }
  }
  const ptByAbbr = (abbr: string): PreviewTeam | undefined => preview?.teams.find((t) => t.abbr === abbr)
  const chance = fairChances(preview?.odds?.awayMoneyline ?? g.odds?.awayMoneyline ?? null, preview?.odds?.homeMoneyline ?? g.odds?.homeMoneyline ?? null)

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
              {[s.recordSummary ?? info?.t.extra?.record ?? info?.t.extra?.overall?.split(',')[0] ?? (info ? `${info.t.wins}-${info.t.losses}` : null),
                info ? `${ordinal(info.rank)} in the ${info.conf.replace(/ern$/, '')}` : null].filter(Boolean).join(', ')}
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
    <>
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

      {afterMatchup}

      {failed ? (
        <ErrorState message="Couldn't load the preview for this game." onRetry={onRetry} />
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
              <h3 id="tn-news" className="fs-title text-xl">
                {preview.news.some((n) => n.teamIds.some((t) => preview.teams.some((pt) => pt.teamId === t))) ? 'News before the game' : `Around the ${g.sport}`}
              </h3>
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

          {footer}
        </>
      )}
    </>
  )
}

export function Fact({ k, v, big = false }: { k: string; v: string; big?: boolean }) {
  return (
    <div className="grid">
      <dt className="text-fs-muted-2 text-[13px]">{k}</dt>
      <dd className={`font-bold ${big ? 'text-xl' : 'text-[17px]'} tabular-nums`}>{v}</dd>
    </div>
  )
}

export function ordinal(n: number) {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}


const ml = (n: number | null) => (n == null ? '' : n > 0 ? `+${n}` : `−${Math.abs(n)}`)

/** Headline panel for a game preview: "Away at Home", time and place, the book's numbers. */
export function PreviewHeader({ game: g, preview, actions, as: H = 'h2' }: { game: NormalizedGame; preview: GamePreview | null; actions?: ReactNode; as?: 'h1' | 'h2' }) {
  const awayC = teamAccent(g.sport, g.away.abbr)
  const homeC = teamAccent(g.sport, g.home.abbr)
  const fin = g.status.phase === 'final'
  return (
    <>
      <AmbientColors a={awayC} b={homeC} />
      <section className="fs-panel fs-game-head p-5 sm:p-6" style={{ '--away': awayC ?? 'transparent', '--home': homeC ?? 'transparent' } as React.CSSProperties}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <H className="fs-title text-3xl sm:text-4xl">
              {fin ? `${g.away.name.split(' ').pop()} ${g.away.scoreDisplay}, ${g.home.name.split(' ').pop()} ${g.home.scoreDisplay}` : `${g.away.name.split(' ').pop()} at ${g.home.name.split(' ').pop()}`}
            </H>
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
        {actions && <div className="flex flex-wrap gap-2 mt-4">{actions}</div>}
      </section>

    </>
  )
}
