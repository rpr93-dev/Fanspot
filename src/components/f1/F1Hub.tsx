'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { teams } from '@/data/teams'
import { F1Badge } from './F1Badge'
import { F1DriverAvatar, F1DriverPortrait, f1TeamColour } from './F1DriverAvatar'
import { NewsFeed } from '@/components/NewsFeed'
import { SectionHeader, ErrorState, EmptyState } from '@/components/feedback'

interface Round {
  round: number
  name: string
  circuit: string | null
  locality: string | null
  country: string | null
  date: string
  time: string | null
  startIso: string
}

const F1_RED = '#ff2d2d'
const F1_TEAL = '#27f4d2'

/**
 * F1 league hub: championship-leader hero (driver portrait in team colours)
 * beside the live / next-race / season-complete card, both championships as
 * colour-barred tables, constructor cards with both drivers, the clickable
 * calendar (done vs upcoming, next race lit), and F1 news.
 */
export function F1Hub({ teamColor = F1_RED }: { teamColor?: string }) {
  const [schedule, setSchedule] = useState<{ rounds: Round[]; next: Round | null; season?: string } | null>(null)
  const [standings, setStandings] = useState<any | null>(null)
  const [liveKey, setLiveKey] = useState<number | null>(null)
  const [liveName, setLiveName] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [scheduleFailed, setScheduleFailed] = useState(false)
  const [standingsFailed, setStandingsFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    apiFetch('/api/f1/schedule')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`schedule ${r.status}`))))
      .then((j) => { if (!cancelled) { setSchedule(j); setScheduleFailed(false) } })
      .catch(() => { if (!cancelled) setScheduleFailed(true) })
    apiFetch('/api/f1/standings')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`standings ${r.status}`))))
      .then((j) => { if (!cancelled) { setStandings(j); setStandingsFailed(false) } })
      .catch(() => { if (!cancelled) setStandingsFailed(true) })
    apiFetch('/api/f1/live')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!cancelled && j?.state === 'live') {
          setLiveKey(j.sessionKey)
          setLiveName(j.sessionName ?? null)
        }
      })
      .catch(() => {})
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [reloadKey])

  const reload = () => setReloadKey((k) => k + 1)

  const next = schedule?.next ?? null
  const msToNext = next ? Date.parse(next.startIso) - now : NaN
  const constructors = (teams ?? []).filter((t) => t.sport === 'F1')
  const abbrToTeam = new Map(constructors.map((t) => [t.abbreviation, t]))
  const season = schedule?.season ?? String(new Date().getFullYear())
  const rounds = schedule?.rounds ?? []
  const seasonDone = !!schedule && !next && rounds.length > 0 && rounds.every((r) => Date.parse(r.startIso) < now - 3 * 3_600_000)
  const lastRound = rounds.length > 0 ? rounds[rounds.length - 1] : null
  const doneCount = rounds.filter((r) => Date.parse(r.startIso) < now - 3 * 3_600_000).length

  // Between seasons the new calendar is out before the new standings: the table
  // is then last season's final one, and must say so.
  const standingsSeason: string = standings?.season ?? season
  const standingsDone = seasonDone || Number(standingsSeason) < Number(season)

  const drivers: any[] = standings?.drivers ?? []
  const ctors: any[] = standings?.constructors ?? []
  const leader = drivers[0] ?? null
  const second = drivers[1] ?? null
  const topCtor = ctors[0] ?? null
  const maxDriverPts = Math.max(...drivers.map((d) => Number(d.points) || 0), 1)
  const maxCtorPts = Math.max(...ctors.map((c) => Number(c.points) || 0), 1)

  return (
    <div className="space-y-12">
      {/* Hero: championship leader + race status */}
      <section aria-label="Championship and next race" className="grid gap-5 lg:grid-cols-12 items-stretch">
        <div className="lg:col-span-7 min-w-0">
          {leader ? (
            <LeaderCard leader={leader} second={second} season={standingsSeason} seasonDone={standingsDone} />
          ) : standingsFailed ? (
            <ErrorState message="Couldn't load the championship." onRetry={reload} />
          ) : (
            <div className="fs-panel fs-skeleton h-full min-h-[260px]" aria-label="Loading championship" />
          )}
        </div>

        <div className="lg:col-span-5 min-w-0 flex flex-col gap-5">
          {liveKey ? (
            <Link
              href={`/f1/race/${liveKey}`}
              className="flex-1 block p-5 sm:p-7 rounded-2xl border relative overflow-hidden transition hover:brightness-110"
              style={{ borderColor: `${F1_RED}80`, background: `linear-gradient(130deg, ${F1_RED}40 0%, #131c2b 60%)`, boxShadow: `0 20px 60px -30px ${F1_RED}` }}
            >
              <p className="fs-eyebrow mb-2" style={{ '--tint': F1_RED } as React.CSSProperties}>
                Happening now{liveName ? ` · ${liveName}` : ''}
              </p>
              <p className="fs-title text-2xl sm:text-3xl flex items-center gap-3">
                <span aria-hidden="true" className="w-3 h-3 rounded-full animate-pulse" style={{ background: F1_RED, boxShadow: `0 0 12px ${F1_RED}` }} />
                Live timing is on
              </p>
              <p className="text-sm text-fs-muted-2 mt-2">Open the race center for the track map and timing tower →</p>
            </Link>
          ) : next ? (
            <Link
              href={`/f1/round/${next.round}`}
              className="flex-1 block p-5 sm:p-7 rounded-2xl border relative overflow-hidden transition hover:brightness-110"
              style={{ borderColor: `${F1_RED}55`, background: `linear-gradient(140deg, ${F1_RED}30 0%, #131c2b 55%, ${F1_TEAL}14 100%)` }}
            >
              <p className="fs-eyebrow mb-2" style={{ '--tint': teamColor } as React.CSSProperties}>
                Round {next.round} · next race
              </p>
              <h2 className="fs-title text-3xl sm:text-4xl">{next.name}</h2>
              <p className="text-sm text-fs-muted-2 mt-1">
                {next.circuit ?? ''}{next.locality ? ` · ${next.locality}` : ''}{next.country ? `, ${next.country}` : ''}
              </p>
              <p className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1" title={new Date(next.startIso).toString()}>
                <span className="fs-mono text-2xl font-bold" style={{ color: F1_TEAL }}>
                  {!Number.isFinite(msToNext)
                    ? 'Date TBC'
                    : msToNext > 0
                      ? countdown(msToNext)
                      : 'Underway — live timing starting soon'}
                </span>
                <span className="fs-meta fs-mono">
                  {new Date(next.startIso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </span>
              </p>
              <p className="text-sm font-semibold mt-4">Open the weekend hub →</p>
            </Link>
          ) : scheduleFailed ? (
            <ErrorState message="Couldn't load the F1 calendar." onRetry={reload} />
          ) : seasonDone && lastRound ? (
            <Link
              href={`/f1/round/${lastRound.round}`}
              className="flex-1 block p-5 sm:p-7 rounded-2xl border relative overflow-hidden transition hover:brightness-110"
              style={{ borderColor: `${F1_TEAL}45`, background: `linear-gradient(140deg, ${F1_TEAL}22 0%, #131c2b 55%, ${F1_RED}18 100%)` }}
            >
              <p className="fs-eyebrow mb-2" style={{ '--tint': F1_TEAL } as React.CSSProperties}>
                Season complete
              </p>
              <h2 className="fs-title text-2xl sm:text-3xl">All {rounds.length} rounds are in the books</h2>
              <p className="text-sm text-fs-muted-2 mt-2">
                The {season} finale was the {lastRound.name}
                {lastRound.locality ? ` in ${lastRound.locality}` : ''}. See how it finished →
              </p>
            </Link>
          ) : (
            <div className="fs-panel flex-1 p-5 sm:p-6"><p className="text-sm text-fs-muted">Calendar loading…</p></div>
          )}

          {topCtor ? (
            <ConstructorLeadCard row={topCtor} team={abbrToTeam.get(topCtor.teamAbbr)} seasonDone={standingsDone} season={standingsSeason} />
          ) : null}
        </div>
      </section>

      {/* Standings */}
      <section id="standings" aria-label="Championships" className="grid gap-6 lg:grid-cols-12 items-start scroll-mt-20">
        <div className="fs-panel overflow-hidden lg:col-span-7" style={{ '--tint': F1_RED } as React.CSSProperties}>
          <div className="flex items-baseline justify-between px-4 sm:px-5 pt-4 pb-2">
            <h2 className="fs-title text-xl">Drivers&apos; championship</h2>
            <p className="fs-meta hidden sm:block">{standingsSeason !== season ? `${standingsSeason} final` : doneCount > 0 ? `After ${doneCount} of ${rounds.length} rounds` : 'Tap for profile'}</p>
          </div>
          <ol className="pb-2 xl:columns-2 xl:gap-0">
            {drivers.map((d: any) => {
              const c = f1TeamColour(d.teamAbbr)
              const pct = Math.max(3, ((Number(d.points) || 0) / maxDriverPts) * 100)
              const podium = d.position <= 3
              return (
                <li key={d.code ?? d.name} className="break-inside-avoid">
                  <Link
                    href={d.code ? `/f1/driver/${encodeURIComponent(d.code)}` : '/f1'}
                    className="group flex items-center gap-3 px-4 sm:px-5 py-2 text-sm transition-colors hover:bg-white/[0.04]"
                    prefetch={false}
                  >
                    <span
                      className={`fs-mono w-6 shrink-0 text-right font-bold ${podium ? '' : 'text-fs-muted'}`}
                      style={podium ? { color: d.position === 1 ? '#f5c451' : d.position === 2 ? '#d7dde8' : '#e0995e' } : undefined}
                    >
                      {d.position}
                    </span>
                    <F1DriverAvatar code={d.code} name={d.name} size={36} />
                    <span className="flex-1 min-w-0">
                      <span className="flex items-baseline gap-2 min-w-0">
                        <span className="font-semibold truncate group-hover:underline underline-offset-2">{d.name}</span>
                        <span className="fs-meta !text-xs truncate hidden sm:inline xl:hidden 2xl:inline" style={{ color: c }}>{d.team}</span>
                      </span>
                      <span className="mt-1.5 block h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
                        <span
                          className="block h-full rounded-full"
                          style={{ width: `${pct}%`, background: `linear-gradient(90deg, color-mix(in srgb, ${c} 55%, transparent), ${c})`, boxShadow: `0 0 10px -2px ${c}` }}
                        />
                      </span>
                    </span>
                    <span className="w-14 shrink-0 text-right">
                      <span className="fs-mono font-bold block leading-tight">{d.points}</span>
                      <span className="fs-meta !text-[11px] block leading-tight">{d.wins ? `${d.wins} win${d.wins === 1 ? '' : 's'}` : 'pts'}</span>
                    </span>
                  </Link>
                </li>
              )
            })}
            {standingsFailed ? (
              <li className="px-5 py-3 text-sm text-fs-red">Standings unavailable.</li>
            ) : !standings ? (
              <li className="px-5 py-3 text-sm text-fs-muted-2">Loading…</li>
            ) : drivers.length === 0 ? (
              <li className="px-5 py-3 text-sm text-fs-muted-2">Standings not published yet.</li>
            ) : null}
          </ol>
        </div>

        <div className="fs-panel overflow-hidden lg:col-span-5" style={{ '--tint': F1_TEAL } as React.CSSProperties}>
          <div className="flex items-baseline justify-between px-4 sm:px-5 pt-4 pb-2">
            <h2 className="fs-title text-xl">Constructors&apos; championship</h2>
            <p className="fs-meta hidden sm:block">Tap for team</p>
          </div>
          <ol className="pb-2">
            {ctors.map((c: any) => {
              const team = abbrToTeam.get(c.teamAbbr)
              const color = f1TeamColour(c.teamAbbr)
              const href = team ? `/f1/${team.id}` : '/f1'
              const pct = Math.max(3, ((Number(c.points) || 0) / maxCtorPts) * 100)
              return (
                <li key={c.name}>
                  <Link href={href} className="group relative flex items-center gap-3 px-4 sm:px-5 py-2.5 text-sm transition-colors hover:bg-white/[0.04]" prefetch={false}>
                    <span className="fs-mono font-bold w-6 shrink-0 text-right text-fs-muted">{c.position}</span>
                    <span className="relative flex-1 min-w-0 h-9 rounded-lg overflow-hidden bg-white/[0.04]">
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 left-0 rounded-lg"
                        style={{ width: `${pct}%`, background: `linear-gradient(90deg, color-mix(in srgb, ${color} 70%, #0c1320), color-mix(in srgb, ${color} 35%, transparent))` }}
                      />
                      <span className="relative flex h-full items-center gap-2.5 px-2.5 min-w-0">
                        <F1Badge abbr={c.teamAbbr} box="h-5 w-16" />
                        <span className="font-semibold truncate group-hover:underline underline-offset-2" style={{ textShadow: '0 1px 4px rgba(0,0,0,0.6)' }}>{c.name}</span>
                      </span>
                    </span>
                    <span className="fs-mono font-bold w-12 shrink-0 text-right">{c.points}</span>
                  </Link>
                </li>
              )
            })}
            {standingsFailed ? (
              <li className="px-5 py-3 text-sm text-fs-red">Standings unavailable.</li>
            ) : !standings ? (
              <li className="px-5 py-3 text-sm text-fs-muted-2">Loading…</li>
            ) : ctors.length === 0 ? (
              <li className="px-5 py-3 text-sm text-fs-muted-2">Standings not published yet.</li>
            ) : null}
          </ol>
        </div>
      </section>

      {/* Constructors grid: logo + both drivers in livery colours */}
      <section id="constructors" aria-label="Constructors" className="scroll-mt-20">
        <SectionHeader title="The grid" description="Eleven teams, twenty-two drivers. Pick a team for its season." tint={F1_TEAL} />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4">
          {constructors.map((t) => {
            const row = ctors.find((c: any) => c.teamAbbr === t.abbreviation)
            const color = f1TeamColour(t.abbreviation)
            const pair = drivers.filter((d: any) => d.teamAbbr === t.abbreviation).slice(0, 2)
            return (
              <Link
                key={t.id}
                href={`/f1/${t.id}`}
                className="group relative block overflow-hidden rounded-2xl border p-4 transition hover:-translate-y-0.5"
                style={{
                  borderColor: `color-mix(in srgb, ${color} 45%, transparent)`,
                  background: `linear-gradient(135deg, color-mix(in srgb, ${color} 42%, #131c2b) 0%, color-mix(in srgb, ${color} 14%, #131c2b) 55%, #131c2b 100%)`,
                }}
                prefetch={false}
              >
                <span aria-hidden="true" className="absolute -right-10 -top-10 h-40 w-40 rounded-full opacity-40 blur-2xl" style={{ background: color }} />
                <div className="relative flex items-start justify-between gap-3">
                  <F1Badge abbr={t.abbreviation} size="md" />
                  {row ? (
                    <span className="fs-mono text-xs font-bold rounded-full px-2.5 py-1 bg-black/30 shrink-0">P{row.position} · {row.points} pts</span>
                  ) : null}
                </div>
                <p className="relative fs-title text-lg mt-3 truncate">{t.name}</p>
                <div className="relative mt-3 flex items-center gap-3 min-w-0">
                  {pair.length > 0 ? (
                    pair.map((d: any) => (
                      <span key={d.code ?? d.name} className="flex items-center gap-2 min-w-0">
                        <F1DriverAvatar code={d.code} name={d.name} size={34} />
                        <span className="text-sm font-semibold truncate">{(d.name as string).split(' ').slice(-1)[0]}</span>
                      </span>
                    ))
                  ) : (
                    <span className="fs-meta">Tap for the team hub</span>
                  )}
                  <span aria-hidden="true" className="ml-auto text-fs-muted-2 transition-transform group-hover:translate-x-0.5">→</span>
                </div>
              </Link>
            )
          })}
        </div>
      </section>

      {/* Schedule — every round clickable */}
      <section id="calendar" aria-label="Calendar" className="scroll-mt-20">
        <SectionHeader
          title={`${season} calendar`}
          description={`${doneCount} of ${rounds.length || '–'} rounds run. Tap a grand prix for results and sessions.`}
          tint={F1_RED}
        />
        {scheduleFailed ? (
          <ErrorState message="Couldn't load the F1 calendar." onRetry={reload} />
        ) : !schedule ? (
          <div className="fs-panel px-4 py-3 text-sm text-fs-muted-2">Loading calendar…</div>
        ) : rounds.length === 0 ? (
          <EmptyState title="No rounds on the calendar yet" hint="The season schedule will appear here once it's published." />
        ) : (
          <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 2xl:grid-cols-6">
            {rounds.map((r) => {
              const past = Date.parse(r.startIso) < now - 3 * 3_600_000
              const isNext = next?.round === r.round && next?.name === r.name
              const d = new Date(r.startIso)
              const day = d.toLocaleDateString('en-US', { day: '2-digit' })
              const mon = d.toLocaleDateString('en-US', { month: 'short' })
              const accent = isNext ? F1_RED : past ? F1_TEAL : '#6b7d99'
              return (
                <Link
                  key={`${r.round}-${r.name}`}
                  href={`/f1/round/${r.round}`}
                  prefetch={false}
                  className="group relative overflow-hidden rounded-xl border p-3.5 transition-all duration-200 hover:-translate-y-0.5"
                  style={
                    isNext
                      ? { borderColor: `${F1_RED}90`, background: `linear-gradient(140deg, ${F1_RED}38 0%, #131c2b 70%)`, boxShadow: `0 10px 40px -16px ${F1_RED}` }
                      : past
                        ? { borderColor: 'rgba(160,182,220,0.10)', background: `linear-gradient(160deg, ${F1_TEAL}0f, #131c2b 60%)` }
                        : { borderColor: 'rgba(160,182,220,0.16)', background: 'linear-gradient(180deg, #1a2537, #131c2b)' }
                  }
                >
                  <span aria-hidden="true" className="absolute left-0 top-0 h-full w-1" style={{ background: accent, boxShadow: isNext ? `0 0 12px ${F1_RED}` : undefined }} />
                  <div className="flex items-start justify-between gap-3 pl-1.5">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 mb-1.5">
                        <span
                          className="fs-mono text-[11px] font-bold px-1.5 py-0.5 rounded"
                          style={isNext ? { backgroundColor: F1_RED, color: '#fff' } : { backgroundColor: `color-mix(in srgb, ${accent} 18%, transparent)`, color: accent }}
                        >
                          R{r.round}
                        </span>
                        {isNext ? <span className="text-xs font-semibold" style={{ color: F1_RED }}>Next up</span> : null}
                        {past ? <span className="text-xs font-semibold" style={{ color: F1_TEAL }}>✓ Done</span> : null}
                      </div>
                      <p className={`font-bold text-[15px] leading-tight group-hover:underline underline-offset-2 ${past ? 'text-fs-muted-2' : ''}`}>{r.name}</p>
                      <p className="text-xs text-fs-muted mt-1 truncate">
                        {[r.locality, r.country].filter(Boolean).join(', ') || r.circuit}
                      </p>
                    </div>
                    <div className="text-center shrink-0 rounded-lg px-2 py-1" style={{ backgroundColor: `color-mix(in srgb, ${accent} 12%, transparent)` }}>
                      <p className="fs-mono text-lg font-bold leading-none">{day}</p>
                      <p className="text-[11px] text-fs-muted-2">{mon}</p>
                    </div>
                  </div>
                  <div className="flex items-center justify-between mt-2.5 pl-1.5">
                    <span className="fs-mono text-[11px] text-fs-muted">
                      {d.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
                    </span>
                    <span className="text-xs font-semibold group-hover:translate-x-0.5 transition-transform" style={{ color: past ? F1_TEAL : 'var(--color-fs-text)' }}>
                      {past ? 'Results →' : 'Weekend →'}
                    </span>
                  </div>
                </Link>
              )
            })}
          </div>
        )}
      </section>

      {/* League news — same NewsFeed every other hub uses, scoped to F1 */}
      <section id="news" aria-label="F1 news" className="scroll-mt-20">
        <SectionHeader
          eyebrow="Latest"
          title="F1 news"
          description="Headlines from around the paddock, newest first."
          tint={F1_RED}
        />
        <NewsFeed ranking="balanced" limit={12} leagues={['f1']} initialFilter="f1" />
      </section>
    </div>
  )
}

/** Big leader / champion card: portrait cut-out on the team's colour. */
function LeaderCard({ leader, second, season, seasonDone }: { leader: any; second: any; season: string; seasonDone: boolean }) {
  const c = f1TeamColour(leader.teamAbbr)
  const lead = second ? (Number(leader.points) || 0) - (Number(second.points) || 0) : null
  return (
    <Link
      href={leader.code ? `/f1/driver/${encodeURIComponent(leader.code)}` : '/f1'}
      prefetch={false}
      className="group relative flex flex-col-reverse sm:flex-row h-full min-h-[260px] overflow-hidden rounded-2xl border transition hover:brightness-110"
      style={{
        borderColor: `color-mix(in srgb, ${c} 55%, transparent)`,
        background: `linear-gradient(120deg, color-mix(in srgb, ${c} 50%, #0c1320) 0%, color-mix(in srgb, ${c} 18%, #131c2b) 50%, #131c2b 100%)`,
        boxShadow: `0 30px 80px -40px ${c}`,
      }}
    >
      <span aria-hidden="true" className="absolute -left-16 -bottom-24 h-72 w-72 rounded-full opacity-30 blur-3xl" style={{ background: c }} />
      <div className="relative z-10 flex flex-1 flex-col justify-between p-5 sm:p-7 min-w-0">
        <div className="min-w-0">
          <p className="fs-eyebrow mb-2" style={{ '--tint': '#f5c451' } as React.CSSProperties}>
            {seasonDone ? `${season} world champion` : `${season} championship leader`}
          </p>
          <h2 className="fs-title text-3xl sm:text-5xl leading-[1.02]">{leader.name}</h2>
          <div className="mt-3 flex items-center gap-3">
            <F1Badge abbr={leader.teamAbbr} size="lg" />
            <span className="text-sm font-semibold" style={{ color: `color-mix(in srgb, ${c} 70%, white)` }}>{leader.team}</span>
          </div>
        </div>
        <dl className="mt-6 grid grid-cols-3 gap-2 sm:gap-3 max-w-md">
          {[
            ['Points', leader.points],
            ['Wins', leader.wins ?? '–'],
            [seasonDone ? 'Margin' : 'Lead', lead != null ? `+${lead}` : '–'],
          ].map(([label, value]) => (
            <div key={String(label)} className="rounded-xl px-3 py-2.5 bg-black/25 border border-white/10">
              <dd className="fs-mono text-xl sm:text-2xl font-bold">{value}</dd>
              <dt className="fs-meta !text-xs">{label}</dt>
            </div>
          ))}
        </dl>
      </div>
      <F1DriverPortrait
        code={leader.code}
        name={leader.name}
        colour={c}
        className="relative w-48 sm:w-64 lg:w-72 self-center sm:self-end sm:mr-2 aspect-square mt-3 sm:mt-0"
      />
    </Link>
  )
}

/** Constructors' leader strip with logo and both drivers. */
function ConstructorLeadCard({ row, team, seasonDone, season }: { row: any; team: any; seasonDone: boolean; season: string }) {
  const c = f1TeamColour(row.teamAbbr)
  return (
    <Link
      href={team ? `/f1/${team.id}` : '/f1'}
      prefetch={false}
      className="relative block overflow-hidden rounded-2xl border p-5 transition hover:brightness-110"
      style={{
        borderColor: `color-mix(in srgb, ${c} 45%, transparent)`,
        background: `linear-gradient(120deg, color-mix(in srgb, ${c} 30%, #131c2b) 0%, #131c2b 70%)`,
      }}
    >
      <p className="fs-eyebrow mb-3" style={{ '--tint': c } as React.CSSProperties}>
        {seasonDone ? `${season} constructors' champion` : "Leading the constructors'"}
      </p>
      <div className="flex items-center gap-4">
        <F1Badge abbr={row.teamAbbr} size="lg" />
        <span className="min-w-0 flex-1">
          <span className="fs-title text-xl block truncate">{row.name}</span>
          <span className="fs-meta">{row.points} pts{row.wins ? ` · ${row.wins} wins` : ''}</span>
        </span>
      </div>
    </Link>
  )
}

function countdown(ms: number): string {
  const days = Math.floor(ms / 86_400_000)
  const hours = Math.floor((ms % 86_400_000) / 3_600_000)
  const mins = Math.floor((ms % 3_600_000) / 60_000)
  if (days > 0) return `in ${days}d ${hours}h`
  if (hours > 0) return `in ${hours}h ${mins}m`
  return `in ${mins}m`
}
