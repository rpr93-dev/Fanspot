'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import type { Team } from '@/data/teams'
import { F1Badge } from './F1Badge'
import { F1DriverAvatar, F1DriverPortrait, f1TeamColour } from './F1DriverAvatar'
import { ErrorState } from '@/components/feedback'

interface ConstructorData {
  season: string
  teamAbbr: string
  constructor: { position: number; points: number; wins: number; name: string | null } | null
  rounds: {
    round: number
    name: string
    locality: string | null
    date: string
    cars: { code: string | null; name: string; position: string | null; positionText: string | null; points: number; grid: string | null; status: string | null }[]
    points: number
  }[]
}

interface NewsArticle {
  title: string
  url: string
  source: string
  date: string
  snippet: string
}

/**
 * Constructor page: hero in livery colours, championship stats, driver
 * cards linking to driver profiles, per-race both-cars table, and fresh
 * team news.
 */
export function F1TeamPanel({ team }: { team: Team; teamColor: string }) {
  const [standings, setStandings] = useState<any | null>(null)
  const [next, setNext] = useState<any | null>(null)
  const [detail, setDetail] = useState<ConstructorData | null>(null)
  const [news, setNews] = useState<NewsArticle[] | null>(null)
  const [standingsFailed, setStandingsFailed] = useState(false)
  const [detailFailed, setDetailFailed] = useState(false)
  const [newsFailed, setNewsFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const primary = f1TeamColour(team.abbreviation)
  const secondary = team.colors.secondary

  useEffect(() => {
    let cancelled = false
    apiFetch('/api/f1/standings')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`standings ${r.status}`))))
      .then((j) => { if (!cancelled) { setStandings(j); setStandingsFailed(false) } })
      .catch(() => { if (!cancelled) setStandingsFailed(true) })
    apiFetch('/api/f1/schedule')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled && j?.next) setNext(j.next) })
      .catch(() => {})
    apiFetch(`/api/f1/constructor?team=${encodeURIComponent(team.abbreviation)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`constructor ${r.status}`))))
      .then((j) => { if (!cancelled) { setDetail(j); setDetailFailed(false) } })
      .catch(() => { if (!cancelled) setDetailFailed(true) })
    apiFetch(`/api/news-search?team=${encodeURIComponent(team.name)}&sport=f1`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`news ${r.status}`))))
      .then((j) => { if (!cancelled) { setNews(j.articles ?? []); setNewsFailed(false) } })
      .catch(() => { if (!cancelled) setNewsFailed(true) })
    return () => { cancelled = true }
  }, [team.abbreviation, team.name, reloadKey])

  const reload = () => setReloadKey((k) => k + 1)

  const row = (standings?.constructors ?? []).find((c: any) => c.teamAbbr === team.abbreviation)
  const drivers = (standings?.drivers ?? []).filter((d: any) => d.teamAbbr === team.abbreviation)
  const rounds = [...(detail?.rounds ?? [])].sort((a, b) => b.round - a.round)

  return (
    <div className="space-y-8">
      <Link href="/f1" className="fs-meta hover:text-fs-text inline-block">← All of F1</Link>

      {/* Hero in livery colours: big logo, stats, both drivers standing in */}
      <div
        className="relative overflow-hidden rounded-2xl border"
        style={{
          borderColor: `color-mix(in srgb, ${primary} 55%, transparent)`,
          background: `linear-gradient(125deg, color-mix(in srgb, ${primary} 55%, #0c1320) 0%, color-mix(in srgb, ${primary} 20%, #131c2b) 50%, #131c2b 100%)`,
          boxShadow: `0 30px 80px -45px ${primary}`,
        }}
      >
        <span aria-hidden="true" className="absolute -left-24 -top-24 h-80 w-80 rounded-full opacity-35 blur-3xl" style={{ background: primary }} />
        <div className="relative flex flex-col lg:flex-row lg:items-end">
          <div className="flex-1 min-w-0 p-5 sm:p-8">
            <p className="fs-eyebrow mb-4" style={{ '--tint': primary } as React.CSSProperties}>Constructor{detail?.season ? ` · ${detail.season} season` : ''}</p>
            <F1Badge abbr={team.abbreviation} size="xl" />
            <h1 className="fs-title text-4xl sm:text-6xl leading-none mt-4">{team.name}</h1>
            <dl className="grid grid-cols-3 gap-2 sm:gap-3 mt-6 max-w-xl">
              {[
                ['Championship', row?.position != null ? `P${row.position}` : detail?.constructor?.position != null ? `P${detail.constructor.position}` : '–'],
                ['Points', row?.points ?? detail?.constructor?.points ?? '–'],
                ['Wins', row?.wins ?? detail?.constructor?.wins ?? '–'],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl px-3 py-2.5 sm:px-4 sm:py-3 bg-black/25 border border-white/10">
                  <dd className="fs-mono text-xl sm:text-2xl font-bold">{value}</dd>
                  <dt className="fs-meta !text-xs mt-0.5">{label}</dt>
                </div>
              ))}
            </dl>
          </div>
          {drivers.length > 0 ? (
            <div className="flex justify-center gap-0 px-4 lg:pr-8 -mt-2 lg:mt-0">
              {drivers.slice(0, 2).map((d: any) => (
                <F1DriverPortrait
                  key={d.code ?? d.name}
                  code={d.code}
                  name={d.name}
                  colour={primary}
                  className="w-40 sm:w-56 xl:w-64 aspect-square -mx-3"
                />
              ))}
            </div>
          ) : null}
        </div>
        {/* Livery strip */}
        <div aria-hidden="true" className="relative h-1.5 w-full" style={{ background: `linear-gradient(90deg, ${primary} 0%, ${primary} 65%, ${secondary} 65%, ${secondary} 100%)` }} />
      </div>

      {/* Body: drivers/results and news/next-race sit side-by-side on desktop. */}
      <div className="grid gap-6 lg:grid-cols-12 items-start">
        <div className="lg:col-span-7 min-w-0 space-y-8">

      {/* Drivers */}
      <section aria-label="Drivers">
        <div className="flex items-baseline justify-between mb-4">
          <h2 className="fs-title text-xl">Drivers</h2>
          <p className="fs-meta">Tap for race-by-race</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {drivers.map((d: any) => (
            <Link
              key={d.code ?? d.name}
              href={d.code ? `/f1/driver/${encodeURIComponent(d.code)}` : '/f1'}
              className="group relative block overflow-hidden rounded-2xl border p-4 transition hover:-translate-y-0.5 hover:brightness-110"
              style={{
                borderColor: `color-mix(in srgb, ${primary} 45%, transparent)`,
                background: `linear-gradient(135deg, color-mix(in srgb, ${primary} 30%, #131c2b) 0%, #131c2b 70%)`,
              }}
              prefetch={false}
            >
              <div className="flex items-center gap-4">
                <F1DriverAvatar code={d.code} name={d.name} colour={primary} size={64} />
                <span className="min-w-0 flex-1">
                  <span className="fs-title text-lg block truncate group-hover:underline underline-offset-2">{d.name}</span>
                  <span className="fs-meta block">P{d.position} in the championship</span>
                </span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-2 text-center">
                <span className="rounded-lg bg-black/25 py-1.5">
                  <span className="fs-mono font-bold block">{d.points}</span>
                  <span className="fs-meta !text-xs">Points</span>
                </span>
                <span className="rounded-lg bg-black/25 py-1.5">
                  <span className="fs-mono font-bold block">{d.wins}</span>
                  <span className="fs-meta !text-xs">Wins</span>
                </span>
              </div>
            </Link>
          ))}
          {standingsFailed ? (
            <div className="sm:col-span-2">
              <ErrorState message="Couldn't load driver standings." onRetry={reload} />
            </div>
          ) : !standings ? (
            <p className="text-sm text-fs-muted-2">Loading drivers…</p>
          ) : drivers.length === 0 ? (
            <p className="text-sm text-fs-muted-2">No drivers listed for this team yet.</p>
          ) : null}
        </div>
      </section>

      {/* Per-race both-cars table */}
      <section aria-label="Season results">
        <h2 className="fs-title text-xl mb-4">{detail?.season ?? ''} race by race</h2>
        <div className="fs-panel overflow-hidden">
          <ol className="divide-y divide-fs-line">
            {rounds.map((r) => (
              <li key={r.round}>
                <Link href={`/f1/round/${r.round}${detail?.season ? `?season=${detail.season}` : ''}`} className="flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-white/[0.03]" prefetch={false}>
                  <span className="fs-mono text-fs-muted-2 w-8 shrink-0 tabular-nums">R{r.round}</span>
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold block truncate">{r.name}</span>
                    {r.locality ? <span className="fs-meta !text-xs block truncate">{r.locality}</span> : null}
                  </span>
                  <span className="flex items-center gap-2 sm:gap-3 shrink-0">
                    {r.cars.map((c) => {
                      const pos = Number(c.position)
                      const classified = c.positionText === c.position && Number.isFinite(pos)
                      return (
                        <span key={c.code ?? c.name} className="flex items-center gap-1.5" title={`${c.name}: ${classified ? `P${c.position}` : c.positionText ?? c.status ?? '–'}`}>
                          <span className="hidden sm:inline-flex"><F1DriverAvatar code={c.code} name={c.name} colour={primary} size={24} ring={false} /></span>
                          <span className="sm:hidden text-xs text-fs-muted-2">{c.code}</span>
                          <span
                            className="fs-mono text-xs font-bold w-8 text-left"
                            style={{ color: !classified ? '#ff6b57' : pos === 1 ? '#f5c451' : pos <= 3 ? '#d7dde8' : c.points > 0 ? `color-mix(in srgb, ${primary} 60%, white)` : 'var(--color-fs-muted)' }}
                          >
                            {classified ? `P${pos}` : c.positionText ?? '–'}
                          </span>
                        </span>
                      )
                    })}
                  </span>
                  {r.points > 0 ? <span className="fs-mono text-xs font-bold text-fs-gold tabular-nums">+{r.points}</span> : <span className="fs-mono text-xs text-fs-muted-2">–</span>}
                </Link>
              </li>
            ))}
            {detail != null && rounds.length === 0 ? <li className="px-4 py-4 text-sm text-fs-muted-2">No race results this season yet.</li> : null}
            {detailFailed ? (
              <li className="px-4 py-4">
                <ErrorState message="Couldn't load this season's race results." onRetry={reload} />
              </li>
            ) : detail == null ? (
              <li className="px-4 py-4 text-sm text-fs-muted-2">Loading season results…</li>
            ) : null}
          </ol>
        </div>
      </section>
        </div>
        <aside className="lg:col-span-5 min-w-0 space-y-8">

      {/* News */}
      <section aria-label="Team news">
        <h2 className="fs-title text-xl mb-4">Team news</h2>
        {newsFailed ? (
          <ErrorState message="Couldn't load team news." onRetry={reload} />
        ) : news == null ? (
          <div className="fs-panel p-4"><p className="text-sm text-fs-muted-2">Loading news…</p></div>
        ) : news.length === 0 ? (
          <div className="fs-panel p-4"><p className="text-sm text-fs-muted-2">No fresh stories for {team.name} right now.</p></div>
        ) : (
          <div className="grid gap-3">
            {news.map((a) => (
              <a key={a.url} href={a.url} target="_blank" rel="noreferrer" className="fs-panel block p-4 hover:brightness-125 transition">
                <p className="fs-meta mb-1">{a.source} · {a.date ? new Date(a.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''}</p>
                <p className="font-semibold text-sm leading-snug">{a.title}</p>
                {a.snippet ? <p className="text-xs text-fs-muted mt-1 line-clamp-2">{a.snippet}</p> : null}
              </a>
            ))}
          </div>
        )}
      </section>

      {next ? (
        <section aria-label="Next race" className="fs-panel p-4 sm:p-5" style={{ '--tint': primary } as React.CSSProperties}>
          <h2 className="fs-title text-xl mb-1">Next race</h2>
          <p className="text-sm"><span className="font-semibold">{next.name}</span>{' '}
            <span className="text-fs-muted">{next.locality ?? next.country ?? ''} · {new Date(next.startIso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
          </p>
          <Link href={`/f1/round/${next.round}`} className="fs-btn inline-block mt-3" prefetch={false}>Weekend hub →</Link>
        </section>
      ) : null}
        </aside>
      </div>
    </div>
  )
}
