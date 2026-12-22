'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { teams } from '@/data/teams'
import { F1DriverAvatar } from './F1DriverAvatar'
import { SessionLive } from './SessionLive'
import { F1StreamPanel } from '@/components/streams/F1StreamPanel'
import { formatGap, formatLocalDate, formatLocalDateTime, sessionSlug, sessionState } from '@/lib/f1'
import { f1WeekTokens } from '@/lib/streams'
import { ErrorState } from '@/components/feedback'

interface RaceSessionTime {
  name: string
  date: string
  time: string | null
}

interface WeekendSession {
  key: number
  name: string
  type: string
  location: string
  dateStart: string
  dateEnd: string
  state: 'upcoming' | 'live' | 'final'
  result: {
    position: string | number | null
    driverNumber: number
    laps: number | null
    points: number | null
    gapToLeader: string | number | (string | number | null)[] | null
    dnf: boolean
    dns: boolean
    dsq: boolean
  }[]
}

interface WeekendData {
  season: string
  round: number | null
  race: {
    round: number
    name: string
    circuit: string | null
    locality: string | null
    country: string | null
    date: string
    time: string | null
    sessions?: RaceSessionTime[]
  } | null
  meeting: { key: number; name: string; location: string; country: string | null; circuit: string | null; dateStart: string } | null
  sessions: WeekendSession[]
  drivers: { number: number; acronym: string; firstName: string; lastName: string; team: string; teamAbbr: string | null; colour: string }[]
}

const SESSION_ORDER = ['Race', 'Qualifying', 'Sprint', 'Sprint Qualifying', 'Practice 3', 'Practice 2', 'Practice 1']

function sessionRank(name: string): number {
  const i = SESSION_ORDER.indexOf(name)
  return i === -1 ? 99 : i
}

function fmtDate(iso: string): string {
  return formatLocalDateTime(iso) || iso
}

/**
 * Whole Grand Prix weekend as a two-column dashboard (same shape as the team
 * game hub): the race stream on the left, session tabs + the live track map,
 * tower and classification on the right. When OpenF1 has no meeting for the
 * round (far-future races, or its API is locked during a live session) the
 * session tabs fall back to Jolpica's practice/qualifying/race schedule so the
 * weekend — and its stream — still come up.
 */
export function WeekendView({
  round,
  season,
  initialSession,
}: {
  round: string
  season?: string
  /** `?session=qualifying` — the session a card deep-linked to. */
  initialSession?: string
}) {
  const router = useRouter()
  const [data, setData] = useState<WeekendData | null>(null)
  const [error, setError] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [activeKey, setActiveKey] = useState<number | null>(null)
  // Per-session fallback: if the weekend payload missed a finished session's
  // classification, backfill it from the single-session endpoint on demand.
  const [backfill, setBackfill] = useState<Record<number, { result: WeekendSession['result']; drivers: WeekendData['drivers'] }>>({})

  useEffect(() => {
    let cancelled = false
    setError(false)
    // No season: the API picks the current one (which is not always this calendar year).
    apiFetch(`/api/f1/weekend?${season ? `season=${encodeURIComponent(season)}&` : ''}round=${encodeURIComponent(round)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Weekend ${r.status}`))))
      .then((j) => {
        if (!cancelled) setData(j)
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [round, season, reloadKey])

  // OpenF1 sessions when available, else Jolpica's weekend schedule.
  const baseSessions: WeekendSession[] = useMemo(() => {
    if ((data?.sessions?.length ?? 0) > 0) return data!.sessions
    const sched = data?.race?.sessions ?? []
    return sched.map((s, i) => {
      const start = `${s.date}T${s.time ?? '00:00:00Z'}`
      const end = new Date(Date.parse(start) + 3_600_000).toISOString()
      return {
        key: -(i + 1),
        name: s.name,
        type: s.name,
        location: data?.race?.locality ?? '',
        dateStart: start,
        dateEnd: end,
        state: sessionState(start, end),
        result: [],
      }
    })
  }, [data])

  const ordered = useMemo(
    () => [...baseSessions].sort((a, b) => sessionRank(a.name) - sessionRank(b.name)),
    [baseSessions],
  )

  // A deep link (`?session=qualifying`) wins over the live/race default, so a
  // session card opens its own session instead of the Race tab.
  const linkedSlug = (initialSession ?? '').trim().toLowerCase()
  useEffect(() => {
    if (ordered.length === 0) {
      setActiveKey(null)
      return
    }
    setActiveKey((prev) => {
      if (prev != null && ordered.some((s) => s.key === prev)) return prev
      const linked = linkedSlug ? ordered.find((s) => sessionSlug(s.name) === linkedSlug) : undefined
      const live = ordered.find((s) => s.state === 'live')
      const race = ordered.find((s) => s.name === 'Race')
      const lastFinal = [...ordered].reverse().find((s) => s.state === 'final')
      return (linked ?? live ?? race ?? lastFinal ?? ordered[0]).key
    })
  }, [ordered, linkedSlug])

  /** Select a session and keep it in the URL, so a reload reopens it. */
  const selectSession = (key: number) => {
    setActiveKey(key)
    const picked = ordered.find((s) => s.key === key)
    if (!picked) return
    router.replace(`/f1/round/${round}?${season ? `season=${season}&` : ''}session=${sessionSlug(picked.name)}`, { scroll: false })
  }

  const activeRaw = ordered.find((s) => s.key === activeKey) ?? null
  const active = useMemo(() => {
    if (!activeRaw) return null
    const bf = backfill[activeRaw.key]
    return bf ? { ...activeRaw, result: bf.result } : activeRaw
  }, [activeRaw, backfill])

  const driverByNumber = useMemo(() => {
    const map = new Map((data?.drivers ?? []).map((d) => [d.number, d]))
    for (const bf of Object.values(backfill)) {
      for (const d of bf.drivers) if (!map.has(d.number)) map.set(d.number, d)
    }
    return map
  }, [data, backfill])

  // Backfill a finished session whose classification came back empty.
  useEffect(() => {
    if (!activeRaw || activeRaw.key < 0 || activeRaw.state !== 'final' || activeRaw.result.length > 0) return
    if (backfill[activeRaw.key]) return
    let cancelled = false
    apiFetch(`/api/f1/session?session_key=${encodeURIComponent(String(activeRaw.key))}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled || !j) return
        const result = (Array.isArray(j.result) ? j.result : []).map((row: any) => ({
          position: row.position,
          driverNumber: row.driverNumber,
          laps: row.laps ?? null,
          points: row.points ?? null,
          gapToLeader: Array.isArray(row.gapToLeader) ? row.gapToLeader[row.gapToLeader.length - 1] : (row.gapToLeader ?? null),
          dnf: row.dnf === true,
          dns: row.dns === true,
          dsq: row.dsq === true,
        }))
        if (result.length > 0) {
          setBackfill((prev) => ({ ...prev, [activeRaw.key]: { result, drivers: j.drivers ?? [] } }))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeRaw, backfill])

  if (error) {
    return (
      <div className="space-y-6">
        <Link href="/f1" className="fs-meta hover:text-fs-text">← All of F1</Link>
        <ErrorState
          message="Couldn't load this Grand Prix weekend — it may not be published yet."
          onRetry={() => setReloadKey((k) => k + 1)}
        />
      </div>
    )
  }
  if (!data) {
    return (
      <div className="space-y-6">
        <Link href="/f1" className="fs-meta hover:text-fs-text">← All of F1</Link>
        <h1 className="fs-title text-3xl sm:text-5xl">{round ? `Round ${round}` : 'Grand Prix weekend'}</h1>
        <div className="fs-panel p-6"><p className="text-sm text-fs-muted">Loading Grand Prix weekend…</p></div>
      </div>
    )
  }

  const title = data.race?.name ?? data.meeting?.name ?? `Round ${round}`
  const nLive = ordered.filter((s) => s.state === 'live').length
  const nFinal = ordered.filter((s) => s.state === 'final').length
  // The race's own start in the reader's timezone. The hero used to print the
  // feed's raw UTC stamp ("2026-11-22 · 04:00:00Z") while the session list
  // beside it showed "Sat, Nov 21, 11:00 PM" for the same moment.
  const raceStartLabel = data.race
    ? data.race.time
      ? formatLocalDateTime(
          data.race.time.includes('T') ? data.race.time : `${data.race.date}T${data.race.time}`,
        )
      : formatLocalDate(`${data.race.date}T12:00:00`)
    : ''
  const weekTokens = f1WeekTokens([
    data.race?.name,
    data.race?.circuit,
    data.race?.locality,
    data.race?.country,
    data.meeting?.name,
    data.meeting?.location,
  ])

  return (
    <div className="space-y-5">
      <Link href="/f1" className="fs-meta hover:text-fs-text inline-block">← All of F1</Link>

      {/* Weekend hero */}
      <div
        className="rounded-2xl border p-5 sm:p-7 relative overflow-hidden"
        style={{ borderColor: '#ff2d2d55', background: 'linear-gradient(135deg, #ff2d2d33 0%, #131c2b 55%, #27f4d214 100%)' }}
      >
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none"
          style={{ background: 'radial-gradient(600px 220px at 85% 0%, #27f4d222, transparent 70%)' }}
        />
        <div className="relative">
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="fs-mono text-xs font-bold px-2 py-0.5 rounded tabular-nums" style={{ backgroundColor: '#ff2d2d', color: '#fff' }}>
              {data.round != null ? `Round ${data.round}` : 'Grand prix'}
            </span>
            <span className="fs-meta">{data.season} season</span>
            {nLive > 0 ? (
              <span className="text-[11px] font-bold px-2 py-0.5 rounded text-white bg-fs-red animate-pulse">● Live now</span>
            ) : nFinal === ordered.length && ordered.length > 0 ? (
              <span className="text-xs font-semibold px-2 py-0.5 rounded" style={{ color: '#27f4d2', background: '#27f4d21f' }}>✓ Weekend complete</span>
            ) : null}
          </div>
          <h1 className="fs-title text-3xl sm:text-5xl">{title}</h1>
          <p className="text-sm text-fs-muted mt-2">
            {[data.race?.circuit ?? data.meeting?.circuit, data.race?.locality ?? data.meeting?.location, data.race?.country ?? data.meeting?.country].filter(Boolean).join(' · ')}
          </p>
          <p className="fs-mono text-xs text-fs-muted mt-1 tabular-nums">
            {raceStartLabel ? `${raceStartLabel} · ` : ''}
            {ordered.length > 0 ? `${ordered.length} sessions${nFinal > 0 ? ` · ${nFinal} final` : ''}` : 'Date TBC'}
          </p>
        </div>
      </div>

      {/* Two-column hub: stream | session data */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] xl:grid-cols-[minmax(0,1fr)_minmax(0,30rem)] lg:items-start">
        <div className="min-w-0 lg:sticky lg:top-20">
          <F1StreamPanel weekTokens={weekTokens} activeSession={active?.name} state={active?.state} />
        </div>

        <div className="min-w-0 space-y-4">
          {ordered.length === 0 ? (
            <div className="fs-panel p-6">
              <p className="text-sm text-fs-muted">
                Session times for this Grand Prix aren&apos;t published yet — check back closer to the event.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-1 rounded-full border border-fs-line bg-white/[0.03] p-1" role="tablist" aria-label="Weekend sessions">
                {ordered.map((s, i) => {
                  const isActive = s.key === active?.key
                  return (
                    <button
                      key={s.key}
                      role="tab"
                      id={`weekend-tab-${s.key}`}
                      aria-controls="weekend-session-panel"
                      aria-selected={isActive}
                      tabIndex={isActive ? 0 : -1}
                      onClick={() => selectSession(s.key)}
                      onKeyDown={(e) => {
                        const last = ordered.length - 1
                        let next = -1
                        if (e.key === 'ArrowRight') next = i === last ? 0 : i + 1
                        else if (e.key === 'ArrowLeft') next = i === 0 ? last : i - 1
                        else if (e.key === 'Home') next = 0
                        else if (e.key === 'End') next = last
                        if (next >= 0) {
                          e.preventDefault()
                          selectSession(ordered[next].key)
                          requestAnimationFrame(() => document.getElementById(`weekend-tab-${ordered[next].key}`)?.focus())
                        }
                      }}
                      className={`fs-tab !px-3.5 ${isActive ? 'fs-tab-active' : ''}`}
                    >
                      <span
                        aria-hidden="true"
                        className="inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle"
                        style={{
                          backgroundColor: s.state === 'live' ? '#ff2d2d' : s.state === 'final' ? '#27f4d2' : 'transparent',
                          border: s.state === 'upcoming' ? '1px solid #5e6c63' : undefined,
                          boxShadow: s.state === 'live' ? '0 0 6px #ff2d2d' : undefined,
                        }}
                      />
                      {s.name}
                    </button>
                  )
                })}
              </div>

              {active ? (
                <div role="tabpanel" id="weekend-session-panel" aria-labelledby={`weekend-tab-${active.key}`}>
                  <SessionPanel session={active} driverByNumber={driverByNumber} />
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function SessionPanel({
  session,
  driverByNumber,
}: {
  session: WeekendSession
  driverByNumber: Map<number, WeekendData['drivers'][number]>
}) {
  const rows = [...(session.result ?? [])].sort((a, b) => (Number(a.position) || 999) - (Number(b.position) || 999))
  // Embed the live map for sessions we can key (OpenF1) or that are live now
  // (the bridge reports the live session regardless of key).
  const showLive = session.state === 'live'
  return (
    <section aria-label={session.name} className="fs-panel overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 px-4 sm:px-5 pt-4 pb-2">
        <h2 className="fs-title text-xl flex-1">{session.name}</h2>
        <span
          className={`text-xs font-semibold px-2 py-0.5 rounded ${
            session.state === 'live' ? 'text-white bg-fs-red animate-pulse' : session.state === 'final' ? 'text-fs-muted bg-white/10' : 'text-fs-gold bg-fs-gold/15'
          }`}
        >
          {session.state === 'live' ? '● Live' : session.state === 'final' ? 'Final' : 'Upcoming'}
        </span>
        <span className="fs-mono text-xs text-fs-muted tabular-nums">{fmtDate(session.dateStart)}</span>
        {session.key >= 0 ? (
          <Link href={`/f1/race/${session.key}`} className="fs-btn" prefetch={false}>
            {session.state === 'live' ? 'Open live timing →' : session.state === 'final' ? 'Race center →' : 'Session hub →'}
          </Link>
        ) : null}
      </div>

      {showLive ? (
        <div className="px-4 sm:px-5 pb-4">
          <SessionLive
            sessionKey={session.key >= 0 ? String(session.key) : undefined}
            state={session.state}
            startsAt={session.dateStart}
          />
        </div>
      ) : null}

      {rows.length > 0 ? (
        <div className="border-t border-fs-line">
          <p className="fs-meta px-4 sm:px-5 pt-3">
            {session.state === 'final' ? 'Final classification' : 'Classification'}
          </p>
          <div className="fs-scroll-x">
          <table className="w-full text-sm">
            <thead>
              <tr className="fs-meta !text-xs text-left border-b border-fs-line">
                <th scope="col" className="font-medium pl-4 sm:pl-5 pr-2 py-2 w-14">Pos</th>
                <th scope="col" className="font-medium py-2 pr-2">Driver</th>
                <th scope="col" className="font-medium py-2 pr-2 hidden md:table-cell">Team</th>
                <th scope="col" className="font-medium py-2 pr-2 text-right">Gap</th>
                <th scope="col" className="font-medium py-2 pl-2 pr-4 sm:pr-5 text-right">Pts</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-fs-line">
              {rows.map((r) => {
                const d = driverByNumber.get(r.driverNumber)
                const status = r.dsq ? 'DSQ' : r.dns ? 'DNS' : r.dnf ? 'DNF' : null
                const pos = Number(r.position)
                const posColor = pos === 1 ? 'text-fs-gold' : pos === 2 ? 'text-fs-text' : pos === 3 ? 'text-[#cd7f32]' : 'text-fs-muted'
                const tid = teams.find((t) => t.sport === 'F1' && t.abbreviation === d?.teamAbbr)?.id
                return (
                  <tr key={r.driverNumber} className="hover:bg-white/[0.025] transition-colors">
                    <td className="pl-4 sm:pl-5 pr-2 py-2 relative">
                      <span aria-hidden="true" className="absolute left-0 top-0 bottom-0 w-[3px]" style={{ backgroundColor: d?.colour ?? '#333' }} />
                      <span className={`fs-mono font-black text-base tabular-nums ${posColor}`}>{r.position ?? '–'}</span>
                    </td>
                    <td className="py-2 pr-2">
                      <div className="flex items-center gap-3 min-w-0">
                        <F1DriverAvatar code={d?.acronym} number={r.driverNumber} name={d?.lastName} colour={d?.colour} size={32} />
                        <span className="min-w-0">
                          {d ? (
                            <Link href={`/f1/driver/${encodeURIComponent(d.acronym)}`} className="font-bold text-[13px] hover:underline" prefetch={false}>
                              {d.acronym}
                            </Link>
                          ) : (
                            <span className="font-bold text-[13px]">#{r.driverNumber}</span>
                          )}{' '}
                          {status ? <span className="text-xs font-semibold text-fs-red">{status}</span> : null}
                          <span className="block text-fs-muted-2 text-xs truncate">
                            {d ? `${d.firstName} ${d.lastName}` : 'Classification pending'}
                            <span className="md:hidden">{d?.teamAbbr ? ` · ${d.teamAbbr}` : ''}</span>
                          </span>
                        </span>
                      </div>
                    </td>
                    <td className="py-2 pr-2 hidden md:table-cell">
                      {d?.team ? (
                        tid ? (
                          <Link href={`/f1/${tid}`} className="text-fs-muted text-[13px] hover:text-fs-text hover:underline truncate block max-w-40" prefetch={false}>
                            {d.team}
                          </Link>
                        ) : (
                          <span className="text-fs-muted text-[13px] truncate block max-w-40">{d.team}</span>
                        )
                      ) : (
                        <span className="text-fs-muted-2 text-xs">–</span>
                      )}
                    </td>
                    <td className="py-2 pr-2 text-right fs-mono text-xs text-fs-muted tabular-nums whitespace-nowrap">
                      {formatGap(r.gapToLeader)}
                    </td>
                    <td className="py-2 pl-2 pr-4 sm:pr-5 text-right fs-mono text-xs font-bold tabular-nums">
                      {r.points != null && Number(r.points) > 0 ? <span className="text-fs-gold">{r.points}</span> : <span className="text-fs-muted-2 font-normal">–</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      ) : rows.length === 0 ? (
        <p className="px-4 sm:px-5 pb-5 text-sm text-fs-muted-2">
          {session.state === 'upcoming'
            ? `Lights out ${fmtDate(session.dateStart)}. Live timing opens at the session start.`
            : session.state === 'final'
              ? 'Final classification isn’t available yet.'
              : 'Timing data pending for this session.'}
        </p>
      ) : null}
    </section>
  )
}
