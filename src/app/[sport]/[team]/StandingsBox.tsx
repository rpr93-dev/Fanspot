'use client'

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { getEspnAbbr } from '@/lib/sports-api'

interface StandingsEntry {
  abbr: string
  name: string
  logo: string
  record: string
  conference: string
  division: string
  teamId: string
  points?: string
  playoff?: 'in' | 'play-in'
}

interface DivisionGroup {
  name: string
  teams: StandingsEntry[]
}

interface ConferenceGroup {
  name: string
  divisions: DivisionGroup[]
}

interface StandingsBoxProps {
  standings: ConferenceGroup[]
  teamId: string
  teamAbbr: string
  teamConference: string
  teamColor: string
  sport: string
  loading: boolean
  standingsMessage?: string
}

const SPOT_LABEL = { in: 'Currently in a playoff spot', 'play-in': 'Currently in a play-in spot' }

/** Filled for a playoff spot, a ring for the NBA play-in. */
function SpotDot({ spot, label }: { spot: 'in' | 'play-in'; label?: string }) {
  return (
    <span
      className="h-1.5 w-1.5 rounded-full border border-fs-muted-2"
      style={spot === 'in' ? { backgroundColor: 'var(--color-fs-muted-2)' } : undefined}
      {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}
    />
  )
}

const CITY_PREFIX =
  /^(Los Angeles|Las Vegas|New York|New England|San Francisco|San Diego|Tampa Bay|Green Bay|Kansas City|Oklahoma City|Golden State|New Orleans|Salt Lake City|St\. Louis|Portland|Oklahoma )/

function parseRecord(record: string): { w: number; l: number; pct: number } {
  const parts = record.split('-')
  const w = parseInt(parts[0], 10) || 0
  const l = parseInt(parts[1], 10) || 0
  // Only the NFL's percentage is shown with a third number, where a tie is half a win.
  const ties = parseInt(parts[2], 10) || 0
  const games = w + l + ties
  return { w, l, pct: games > 0 ? (w + ties / 2) / games : 0 }
}

function formatPct(record: string): string {
  const { pct } = parseRecord(record)
  return pct ? pct.toFixed(3).replace(/^0/, '') : '—'
}

function gamesBehind(record: string, leaderRecord: string): string {
  const team = parseRecord(record)
  const leader = parseRecord(leaderRecord)
  const gb = (leader.w - team.w + (team.l - leader.l)) / 2
  if (gb <= 0) return '—'
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(1)
}

export default function StandingsBox({
  standings,
  teamId,
  teamAbbr,
  teamConference,
  teamColor,
  sport,
  loading,
  standingsMessage,
}: StandingsBoxProps) {
  const [showAll, setShowAll] = useState(false)
  const [compact, setCompact] = useState(false)
  const isNhl = sport.toUpperCase() === 'NHL'
  const listRef = useRef<HTMLDivElement>(null)

  const filteredStandings = showAll
    ? standings
    : standings.filter((c) => c.name === teamConference)

  const hasMultipleConferences = standings.some((c) => c.name !== teamConference)

  // Preseason (or a fresh season): every record is 0-0(-0). Say so instead
  // of rendering a wall of zeros that reads as broken data.
  const allZero = standings.length > 0 && standings.every((c) =>
    c.divisions.every((d) => d.teams.every((t) => {
      const { w, l } = parseRecord(t.record)
      return w === 0 && l === 0
    })),
  )

  useEffect(() => {
    setCompact(showAll)
  }, [showAll])

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const check = () => {
      if (el.scrollHeight > el.clientHeight + 1) setCompact(true)
    }
    requestAnimationFrame(check)
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [filteredStandings])

  return (
    <div
      className="fs-panel p-5 sm:p-6 flex flex-col"
      style={{ '--tint': teamColor, '--tint-border': `${teamColor}20` } as React.CSSProperties}
    >
      <div className="flex items-center justify-between mb-4 shrink-0">
        <h2 className="fs-eyebrow" style={{ '--tint': teamColor } as React.CSSProperties}>
          Standings
        </h2>
        {hasMultipleConferences && (
          <button
            onClick={() => setShowAll((v) => !v)}
            className={`fs-chip ${showAll ? 'fs-chip-active' : ''}`}
          >
            {showAll ? 'Filtered' : 'All'}
          </button>
        )}
      </div>
      {allZero && !loading && (
        <p className="fs-meta mb-3 -mt-1">Preseason — every team starts 0-0.</p>
      )}

      {loading ? (
        <div className="animate-pulse space-y-3 flex-1">
          {[...Array(8)].map((_, i) => (
            <div key={i} className="fs-skeleton h-8" style={{ backgroundColor: `${teamColor}14` }} />
          ))}
        </div>
      ) : standingsMessage ? (
        <p className="text-sm text-fs-muted animate-fade-in-up flex-1 flex items-center justify-center">
          {standingsMessage}
        </p>
      ) : filteredStandings.length === 0 ? (
        <p className="text-sm text-fs-muted animate-fade-in flex-1 flex items-center justify-center">
          Standings unavailable
        </p>
      ) : (
        <div
          ref={listRef}
          className="overflow-y-auto min-h-0 pr-1 -mr-1"
          style={{ scrollbarWidth: 'thin' }}
        >
          <div className="animate-fade-in-up space-y-5" style={{ animationDelay: '100ms' }}>
            {filteredStandings.map((conf) => (
              <div key={conf.name}>
                <p className="text-sm font-semibold text-fs-text mb-3 flex items-center gap-2"><span aria-hidden="true" className="w-1 h-4 rounded-full" style={{ background: teamColor }} />{conf.name}</p>
                {conf.divisions.map((div) => {
                  const leaderRecord = div.teams[0]?.record ?? ''
                  return (
                    <div key={div.name} className={compact ? 'mb-2' : 'mb-4'}>
                      <p className="mb-1.5 px-1 text-xs font-medium text-fs-muted-2">
                        {div.name}
                      </p>

                      {/* column header */}
                      <div
                        className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium"
                        style={{ color: 'var(--color-fs-muted)' }}
                      >
                        <span className="w-5 text-center shrink-0">#</span>
                        <span className="w-4 shrink-0" />
                        <span className="flex-1">Team</span>
                        <span className="w-14 text-right shrink-0">{isNhl ? 'W-L-OT' : 'W-L'}</span>
                        {isNhl && <span className="w-8 text-right shrink-0">PTS</span>}
                        {!compact && !isNhl && (
                          <span className="w-10 text-right shrink-0">PCT</span>
                        )}
                        {!compact && !isNhl && (
                          <span className="w-8 text-right shrink-0">GB</span>
                        )}
                      </div>

                      <div className="space-y-px">
                        {div.teams.map((entry, i) => {
                          const isMyTeam = entry.abbr === getEspnAbbr(teamId, teamAbbr)
                          return (
                            <Link
                              prefetch={false}
                              key={entry.abbr}
                              href={`/${sport}/${entry.teamId}`}
                              className={`hover-lift group flex items-center gap-1 rounded-md px-2 ${
                                compact ? 'py-0.5' : 'py-1'
                              } ${isMyTeam ? 'shadow-sm' : ''}`}
                              style={{
                                backgroundColor: isMyTeam ? `${teamColor}26` : 'transparent',
                                border: `1px solid ${isMyTeam ? `${teamColor}4d` : 'transparent'}`,
                                '--card-color': teamColor,
                              } as React.CSSProperties}
                            >
                              {/* rank */}
                              <span
                                className={`w-5 text-center shrink-0 text-[11px] tabular-nums ${
                                  isMyTeam ? 'text-fs-text font-semibold' : 'text-fs-muted-2'
                                }`}
                              >
                                {i + 1}
                              </span>

                              {/* playoff dot */}
                              <span className="w-4 flex justify-center shrink-0">
                                {entry.playoff && <SpotDot spot={entry.playoff} label={SPOT_LABEL[entry.playoff]} />}
                              </span>

                              {/* logo */}
                              <img
                                aria-hidden="true"
                                src={entry.logo}
                                alt=""
                                className="w-3.5 h-3.5 object-contain shrink-0"
                                onError={(e) => {
                                  ;(e.target as HTMLImageElement).style.display = 'none'
                                }}
                              />

                              {/* name */}
                              <span
                                className={`flex-1 truncate text-xs ${
                                  isMyTeam ? 'text-fs-text font-semibold' : 'text-fs-text/70'
                                }`}
                              >
                                {entry.name.replace(CITY_PREFIX, '')}
                              </span>

                              {/* record */}
                              <span
                                className={`w-14 whitespace-nowrap text-right shrink-0 text-xs tabular-nums ${
                                  isMyTeam ? 'text-fs-text font-semibold' : 'text-fs-muted'
                                }`}
                              >
                                {entry.record || '—'}
                              </span>

                              {isNhl && (
                                <span
                                  className={`w-8 text-right shrink-0 text-xs tabular-nums ${
                                    isMyTeam ? 'text-fs-text font-semibold' : 'text-fs-muted'
                                  }`}
                                >
                                  {entry.points ?? '—'}
                                </span>
                              )}
                              {!compact && !isNhl && (
                                <span
                                  className={`w-10 text-right shrink-0 text-xs tabular-nums ${
                                    isMyTeam ? 'text-fs-text' : 'text-fs-muted-2'
                                  }`}
                                >
                                  {entry.record ? formatPct(entry.record) : '—'}
                                </span>
                              )}
                              {!compact && !isNhl && (
                                <span
                                  className={`w-8 text-right shrink-0 text-[11px] tabular-nums ${
                                    isMyTeam ? 'text-fs-text' : 'text-fs-muted-2'
                                  }`}
                                >
                                  {entry.record ? gamesBehind(entry.record, leaderRecord) : '—'}
                                </span>
                              )}
                            </Link>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>
            ))}

            {/* legend */}
            <div className="flex items-center gap-3 px-1 pt-1 text-[11px] text-fs-muted-2">

              <span className="flex items-center gap-1.5">
                <SpotDot spot="in" />
                In a playoff spot now
              </span>
              {sport.toUpperCase() === 'NBA' && (
                <span className="flex items-center gap-1.5">
                  <SpotDot spot="play-in" />
                  Play-in
                </span>
              )}
              {!isNhl && !compact && (
                <span className="flex items-center gap-1">
                  <span className="inline-block h-px w-3 bg-current opacity-40" />
                  GB · games behind
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
