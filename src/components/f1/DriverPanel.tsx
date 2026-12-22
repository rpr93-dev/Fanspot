'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { teams } from '@/data/teams'
import { F1Badge } from './F1Badge'
import { F1DriverPortrait, f1TeamColour } from './F1DriverAvatar'
import { finishLabel } from '@/lib/f1'
import { f1Driver } from '@/lib/f1Drivers'
import { EmptyState, ErrorState } from '@/components/feedback'

interface DriverData {
  season: string
  code: string
  driver: {
    position: number | null
    points: number
    wins: number
    name: string | null
    number: string | null
    nationality: string | null
    team: string | null
    teamAbbr: string | null
  } | null
  rounds: {
    round: number
    name: string
    locality: string | null
    country: string | null
    date: string
    position: string | null
    positionText: string | null
    points: number
    grid: string | null
    laps: string | null
    status: string | null
    team: string | null
    teamAbbr: string | null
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
 * Driver detail: championship card in constructor colours, per-race results
 * table across the season, and fresh F1 news for the driver.
 */
export function DriverPanel({ code }: { code: string }) {
  const [data, setData] = useState<DriverData | null>(null)
  const [news, setNews] = useState<NewsArticle[] | null>(null)
  const [error, setError] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    setError(false)
    apiFetch(`/api/f1/driver?code=${encodeURIComponent(code)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Driver ${r.status}`))))
      .then((j) => { if (!cancelled) setData(j) })
      .catch(() => { if (!cancelled) setError(true) })
    return () => { cancelled = true }
  }, [code, reloadKey])

  useEffect(() => {
    if (!data?.driver?.name) return
    let cancelled = false
    apiFetch(`/api/news-search?team=${encodeURIComponent(data.driver.name)}&sport=f1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled && j) setNews(j.articles ?? []) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [data?.driver?.name])

  if (error) {
    return (
      <div className="space-y-6">
        <Link href="/f1" className="fs-meta hover:text-fs-text">← All of F1</Link>
        <ErrorState
          message="Couldn't load this driver's profile — try again in a moment."
          onRetry={() => setReloadKey((k) => k + 1)}
        />
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-6">
        <Link href="/f1" className="fs-meta hover:text-fs-text">← All of F1</Link>
        <div className="fs-panel p-6"><p className="text-sm text-fs-muted">Loading driver…</p></div>
      </div>
    )
  }
  if (!data.driver) {
    return (
      <div className="space-y-6">
        <Link href="/f1" className="fs-meta hover:text-fs-text">← All of F1</Link>
        <EmptyState
          title={`No profile found for ${code.toUpperCase()}`}
          hint="Check the driver code, or browse the F1 hub for the full grid."
        />
      </div>
    )
  }

  const teamRecord = teams.find((t) => t.sport === 'F1' && t.abbreviation === data.driver?.teamAbbr)
  const grid = f1Driver(code)
  const primary = grid?.colour ?? f1TeamColour(data.driver?.teamAbbr)
  const name = data.driver?.name ?? code.toUpperCase()
  const rounds = [...(data.rounds ?? [])].sort((a, b) => b.round - a.round)
  const form = [...(data.rounds ?? [])].sort((a, b) => a.round - b.round)
  const podiums = form.filter((r) => /^[123]$/.test(r.position ?? '') && r.positionText === r.position).length
  const carNumber = data.driver?.number ?? (grid ? String(grid.number) : null)

  return (
    <div className="space-y-8">
      <Link href="/f1" className="fs-meta hover:text-fs-text inline-block">← All of F1</Link>

      {/* Hero: cut-out portrait on the team colour */}
      <div
        className="relative overflow-hidden rounded-2xl border"
        style={{
          borderColor: `color-mix(in srgb, ${primary} 55%, transparent)`,
          background: `linear-gradient(120deg, color-mix(in srgb, ${primary} 52%, #0c1320) 0%, color-mix(in srgb, ${primary} 18%, #131c2b) 55%, #131c2b 100%)`,
          boxShadow: `0 30px 80px -45px ${primary}`,
        }}
      >
        {carNumber ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-4 sm:right-[22rem] -top-4 sm:-top-6 select-none text-[9rem] sm:text-[14rem] font-black leading-none"
            style={{ color: 'transparent', WebkitTextStroke: `2px color-mix(in srgb, ${primary} 45%, transparent)` }}
          >
            {carNumber}
          </span>
        ) : null}
        <div className="relative flex flex-col-reverse sm:flex-row sm:items-end">
          <div className="flex-1 min-w-0 p-5 sm:p-8">
            <p className="fs-eyebrow mb-2" style={{ '--tint': primary } as React.CSSProperties}>
              Driver{carNumber ? ` · #${carNumber}` : ''}{data.driver?.nationality ? ` · ${data.driver.nationality}` : ''}
            </p>
            <h1 className="fs-title text-4xl sm:text-6xl leading-[0.98] break-words">{name}</h1>
            {data.driver?.team ? (
              <div className="mt-3 flex items-center gap-3">
                <F1Badge abbr={data.driver?.teamAbbr} size="lg" />
                {teamRecord ? (
                  <Link
                    href={`/f1/${teamRecord.id}`}
                    className="text-sm font-semibold hover:underline"
                    style={{ color: `color-mix(in srgb, ${primary} 65%, white)` }}
                    prefetch={false}
                  >
                    {data.driver.team} →
                  </Link>
                ) : (
                  <span className="text-sm font-semibold">{data.driver.team}</span>
                )}
              </div>
            ) : null}
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3 mt-6 max-w-2xl">
              {[
                ['Championship', data.driver?.position != null ? `P${data.driver.position}` : '–'],
                ['Points', data.driver?.points ?? '–'],
                ['Wins', data.driver?.wins ?? '–'],
                ['Podiums', form.length > 0 ? podiums : '–'],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl px-3 py-2.5 sm:px-4 sm:py-3 bg-black/25 border border-white/10">
                  <dd className="fs-mono text-xl sm:text-2xl font-bold">{value}</dd>
                  <dt className="fs-meta !text-xs mt-0.5">{label}</dt>
                </div>
              ))}
            </dl>
          </div>
          <F1DriverPortrait
            code={code}
            name={data.driver?.name}
            colour={primary}
            className="w-48 sm:w-80 aspect-square self-center sm:self-end sm:mr-6 mt-4 sm:mt-0"
          />
        </div>
        {form.length > 0 ? (
          <div className="relative border-t border-white/10 bg-black/20 px-5 sm:px-8 py-3">
            <p className="fs-meta !text-xs mb-2">Season form, round by round</p>
            <ol className="flex flex-wrap gap-1.5" aria-label="Finishing positions by round">
              {form.map((r) => {
                const pos = Number(r.position)
                const classified = r.positionText === r.position && Number.isFinite(pos)
                const bg = !classified
                  ? '#ff6b57'
                  : pos === 1
                    ? '#f5c451'
                    : pos <= 3
                      ? '#d7dde8'
                      : r.points > 0
                        ? primary
                        : 'rgba(255,255,255,0.08)'
                return (
                  <li
                    key={r.round}
                    title={`R${r.round} ${r.name}: ${classified ? `P${r.position}` : r.positionText ?? r.status ?? '–'}`}
                    className="grid h-7 w-7 place-items-center rounded-md text-[11px] font-bold fs-mono"
                    style={{ background: bg, color: classified && (pos <= 3 || r.points > 0) ? '#0c1320' : '#e8edf5' }}
                  >
                    <span className="sr-only">Round {r.round}: </span>
                    {classified ? pos : r.positionText ?? '–'}
                  </li>
                )
              })}
            </ol>
          </div>
        ) : null}
      </div>

      {/* Body: race-by-race and news sit side-by-side on desktop so the
          driver page reads horizontally instead of one long column. */}
      <div className="grid gap-6 lg:grid-cols-12 items-start">
        <div className="lg:col-span-7 min-w-0 space-y-8">

      {/* Per-race results */}
      <section aria-label="Race by race">
        <h2 className="fs-title text-xl mb-4">{data.season} race by race</h2>
        <div className="fs-panel overflow-hidden" style={{ '--tint': primary } as React.CSSProperties}>
          <ol className="divide-y divide-fs-line">
            {rounds.map((r) => {
              const finished = r.status === 'Finished' || /^\d+$/.test(r.positionText ?? '')
              return (
                <li key={r.round}>
                  <Link
                    href={`/f1/round/${r.round}?season=${data.season}`}
                    className="flex items-center gap-3 px-4 py-2.5 text-sm hover:bg-white/[0.03] transition-colors"
                    prefetch={false}
                  >
                    <span className="fs-mono text-fs-muted-2 w-8 shrink-0 tabular-nums">R{r.round}</span>
                    <span
                      aria-hidden="true"
                      className="w-8 h-8 rounded-lg grid place-items-center text-[11px] font-bold shrink-0"
                      style={{
                        backgroundColor: !finished ? 'rgba(255,107,87,0.18)' : r.position === '1' ? '#f5c451' : Number(r.position) <= 3 ? '#d7dde8' : r.points > 0 ? primary : 'rgba(255,255,255,0.07)',
                        color: !finished ? '#ff6b57' : Number(r.position) <= 3 || r.points > 0 ? '#0c1320' : '#e8edf5',
                      }}
                    >
                      {r.positionText ?? '–'}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="font-semibold block truncate">{r.name}</span>
                      <span className="fs-meta !text-xs">{r.locality ?? r.country ?? ''} · {r.date}</span>
                    </span>
                    {r.points > 0 ? <span className="fs-mono text-xs font-bold text-fs-gold tabular-nums">+{r.points}</span> : null}
                    <span className="fs-mono text-xs text-fs-muted-2 tabular-nums hidden sm:inline w-20 text-right">
                      {r.grid ? `${r.grid === '0' ? 'Pit' : `P${r.grid}`} → ${finishLabel(r.positionText)}` : (r.status ?? '')}
                    </span>
                  </Link>
                </li>
              )
            })}
            {rounds.length === 0 ? <li className="px-4 py-4 text-sm text-fs-muted-2">No race results this season yet.</li> : null}
          </ol>
        </div>
      </section>
        </div>
        <aside className="lg:col-span-5 min-w-0 space-y-8">

      {/* News */}
      <section aria-label="Driver news">
        <h2 className="fs-title text-xl mb-4">Latest news</h2>
        {news == null ? (
          <div className="fs-panel p-4"><p className="text-sm text-fs-muted-2">Loading news…</p></div>
        ) : news.length === 0 ? (
          <div className="fs-panel p-4"><p className="text-sm text-fs-muted-2">No fresh stories for {name} right now.</p></div>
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
        </aside>
      </div>
    </div>
  )
}
