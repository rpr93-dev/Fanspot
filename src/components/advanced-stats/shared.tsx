'use client'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import type { AdvancedMeta, AdvancedSport, MetricDef, RankedValue } from '@/lib/advanced-stats/types'
import { rankText, rankTone } from '@/lib/advanced-stats/view'

const POLL_MS = 5_000

export interface AdvancedError { status: number; message: string }

/**
 * Loads an advanced-stats route and asks again every few seconds while one of
 * its sources is still loading. `data` stays on screen while another `path`
 * loads (`busy`); `error` next to current data means only the re-check failed.
 */
export function useAdvancedStats<T extends AdvancedMeta>(path: string) {
  const [result, setResult] = useState<{ path: string; data: T } | null>(null)
  const [error, setError] = useState<(AdvancedError & { path: string }) | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      let next: T
      try {
        const res = await apiFetch(path)
        const body = await res.json().catch(() => null)
        if (cancelled) return
        if (!res.ok || !body) {
          setError({ path, status: res.status, message: body?.message ?? 'These stats are unavailable right now' })
          return
        }
        next = body as T
      } catch {
        if (!cancelled) setError({ path, status: 0, message: "Couldn't reach Fanspot. Check your connection." })
        return
      }
      setResult({ path, data: next })
      setError(null)
      if (next.sources.some((s) => s.status === 'loading')) timer = setTimeout(load, POLL_MS)
    }
    void load()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [path, attempt])

  const current = result?.path === path
  const ownError = error?.path === path ? error : null
  return {
    data: result?.data ?? null,
    /** Set when there is nothing for this path to show. */
    error: current ? null : ownError,
    recheckFailed: current && ownError != null,
    busy: !current && !ownError,
    retry: useCallback(() => { setError(null); setAttempt((n) => n + 1) }, []),
  }
}

/** Query-string state; null removes a key. Typing replaces the entry, choices add one so Back undoes them. */
export function useQueryState() {
  const params = useSearchParams()
  const set = useCallback((changes: Record<string, string | null>, mode: 'push' | 'replace' = 'push') => {
    const next = new URLSearchParams(window.location.search)
    for (const [k, v] of Object.entries(changes)) {
      if (v == null || v === '') next.delete(k)
      else next.set(k, v)
    }
    const url = `${window.location.pathname}${next.size ? `?${next}` : ''}`
    if (mode === 'push') window.history.pushState(null, '', url)
    else window.history.replaceState(null, '', url)
  }, [])
  return [params, set] as const
}

export const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`)

/** The first metric with a best end; the ones before it only describe style. */
export const mainMetric = (metrics: MetricDef[]): MetricDef | undefined => metrics.find((m) => m.better) ?? metrics[0]

export function AdvancedHeader({ sport, title, children }: { sport: AdvancedSport; title: string; children: React.ReactNode }) {
  const slug = sport.toLowerCase()
  const pathname = usePathname()
  const pages = [
    { href: `/${slug}/next-gen-stats`, label: 'Next Gen Stats' },
    { href: `/${slug}/team-rankings`, label: 'Team rankings' },
  ]
  return (
    <header className="mb-6">
      <Link href={`/${slug}`} className="fs-meta hover:text-fs-text inline-block mb-4">&larr; {sport}</Link>
      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
        <div className="min-w-0">
          <h1 className="fs-title text-3xl sm:text-4xl">{sport} {title}</h1>
          <p className="text-fs-muted-2 mt-2 max-w-[68ch] leading-relaxed">{children}</p>
        </div>
        <nav aria-label={`${sport} advanced stats`} className="flex gap-1">
          {pages.map((p) => {
            const active = pathname?.toLowerCase() === p.href
            return (
              <Link key={p.href} href={p.href} aria-current={active ? 'page' : undefined} className={`fs-tab whitespace-nowrap ${active ? 'fs-tab-active' : ''}`}>
                {p.label}
              </Link>
            )
          })}
        </nav>
      </div>
    </header>
  )
}

export function SelectField({ label, value, onChange, options, className = '' }: {
  label: string
  value: string
  onChange: (value: string) => void
  options: { value: string; label: string }[]
  className?: string
}) {
  return (
    <label className={`grid gap-1 ${className}`}>
      <span className="fs-meta">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className="fs-input !text-sm">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  )
}

/** Rank on a tint: teal towards the top of the league, coral towards the bottom. */
export function RankPill({ value, metric, of, className = '' }: {
  value: Pick<RankedValue, 'rank' | 'tied'> | null | undefined
  metric: Pick<MetricDef, 'key' | 'better'>
  of: number
  className?: string
}) {
  const text = rankText(value)
  if (!text) return <span className={`text-fs-muted-2 ${className}`}><span aria-hidden="true">–</span><span className="sr-only">No rank</span></span>
  const tone = rankTone(value?.rank, of, metric)
  const color = tone > 0 ? 'var(--color-fs-green)' : 'var(--color-fs-red)'
  return (
    <span
      className={`inline-block min-w-[2.6rem] rounded-md px-1.5 py-0.5 text-center font-bold tabular-nums ${className}`}
      style={{ background: `color-mix(in srgb, ${color} ${Math.round(Math.abs(tone) * 34)}%, var(--color-fs-panel-2))` }}
    >
      {text}
    </span>
  )
}

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

/** Old-data, wrong-season and failed-re-check notices. `askedSeason`: the reader chose the season himself. */
export function DataNotices({ data, askedSeason = false, recheckFailed, onRetry, missing = [] }: {
  data: AdvancedMeta
  askedSeason?: boolean
  recheckFailed: boolean
  onRetry: () => void
  missing?: string[]
}) {
  const loading = data.sources.some((s) => s.status === 'loading')
  const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}` : missing[0]
  const notices = [
    data.stale && `The latest update didn't come through. These are the last numbers we have${data.updatedAt ? `, from ${shortDate(data.updatedAt)}` : ''}.`,
    !askedSeason && data.isPreviousSeason && `The new season has no numbers yet, so this is ${data.seasonLabel}.`,
    list && loading && !recheckFailed && `Still loading: ${list}. They will fill in on their own.`,
    list && !loading && `Not available right now: ${list}.`,
  ].filter(Boolean)
  if (!notices.length && !recheckFailed) return null
  return (
    <div role="status" className="fs-panel-2 px-4 py-3 text-sm grid gap-1.5 justify-items-start" style={{ borderColor: 'color-mix(in srgb, var(--color-fs-gold) 45%, transparent)' }}>
      {notices.map((n) => <p key={String(n)}>{n}</p>)}
      {recheckFailed && (
        <p>
          We couldn&apos;t check for the rest of the numbers.{' '}
          <button type="button" onClick={onRetry} className="font-semibold underline underline-offset-2">Try again</button>
        </p>
      )}
    </div>
  )
}

/** Required credit (nflverse is CC BY 4.0: source, licence and a note that we derived the ranks). */
export function SourceNote({ data, className = '' }: { data: AdvancedMeta; className?: string }) {
  const link = 'underline underline-offset-2 hover:text-fs-text'
  return (
    <p className={`fs-meta leading-relaxed ${className}`}>
      {data.attribution}.{' '}
      {data.sport === 'NFL' ? (
        <>
          <a className={link} href="https://github.com/nflverse/nflverse-data" target="_blank" rel="noopener noreferrer">Source</a>,{' '}
          <a className={link} href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">license</a>.
        </>
      ) : (
        <><a className={link} href="https://www.nba.com/stats" target="_blank" rel="noopener noreferrer">Source</a>.</>
      )}{' '}
      Ranks calculated by Fanspot.{data.updatedAt ? ` Updated ${shortDate(data.updatedAt)}.` : ''}
    </p>
  )
}

/** The explanation, unless it only repeats the label ("Targets."). */
export const explains = (m: MetricDef) => m.description !== `${m.label}.`

/** What the sorted column measures, right above the table. */
export function MetricLine({ metric }: { metric: MetricDef }) {
  return (
    <p className="text-sm text-fs-muted-2 max-w-[80ch]">
      <b className="text-fs-text">{metric.label}.</b> {explains(metric) && metric.description}
    </p>
  )
}

export function MetricGuide({ title, metrics, className = '', columns }: { title: string; metrics: MetricDef[]; className?: string; columns: string }) {
  return (
    <section aria-labelledby="metric-guide" className={`fs-panel p-5 sm:p-6 ${className}`}>
      <h2 id="metric-guide" className="fs-title text-lg">{title}</h2>
      <MetricList metrics={metrics} className={`mt-4 ${columns}`} />
    </section>
  )
}

export function MetricList({ metrics, className }: { metrics: MetricDef[]; className: string }) {
  return (
    <dl className={`grid gap-x-8 gap-y-3.5 ${className}`}>
      {metrics.map((m) => (
        <div key={m.label}>
          <dt className="font-semibold">{m.label}{m.short !== m.label && <span className="fs-meta font-normal"> {m.short}</span>}</dt>
          {explains(m) && <dd className="text-sm text-fs-muted-2 mt-0.5">{m.description}</dd>}
        </div>
      ))}
    </dl>
  )
}

/** Header button of a sortable column. */
export function SortButton({ active, dir, onClick, title, children }: {
  active: boolean
  dir: 'asc' | 'desc'
  onClick: () => void
  title?: string
  children: React.ReactNode
}) {
  return (
    <button type="button" onClick={onClick} title={title} className={`w-full text-right leading-tight hover:text-fs-text ${active ? 'text-fs-text font-bold' : 'font-medium'}`}>
      {children}
      {active && <span aria-hidden="true"> {dir === 'asc' ? '↑' : '↓'}</span>}
    </button>
  )
}

/** Scroll container of a wide table: only it scrolls sideways, and its first column stays put. */
export function TableFrame({ label, busy, scrollTo, children }: {
  label: string
  busy: boolean
  /** Column key (`data-col`) to bring into view when it changes. */
  scrollTo: string
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const box = ref.current
    const th = box?.querySelector<HTMLElement>(`[data-col="${CSS.escape(scrollTo)}"]`)
    const first = box?.querySelector<HTMLElement>('thead th')
    if (!box || !th || !first) return
    const left = th.offsetLeft - first.offsetWidth
    if (left < box.scrollLeft || th.offsetLeft + th.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = left
  }, [scrollTo])
  return (
    <div
      ref={ref}
      role="region"
      aria-label={label}
      aria-busy={busy}
      tabIndex={0}
      className={`relative overflow-auto max-h-[75vh] rounded-[14px] border border-fs-line bg-fs-panel transition-opacity ${busy ? 'opacity-50' : ''}`}
    >
      {children}
    </div>
  )
}

/** Width of an element, for charts drawn at real pixel size. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!ref.current) return
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)))
    ro.observe(ref.current)
    return () => ro.disconnect()
  }, [])
  return [ref, width] as const
}

/** About `count` round tick values covering min..max. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  const span = max - min || Math.abs(max) || 1
  const raw = span / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw)!
  const first = Math.floor(min / step)
  const last = Math.ceil(max / step)
  return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)))
}
