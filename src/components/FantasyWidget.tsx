'use client'
import { apiFetch } from '@/lib/api-base'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { PlayerHeadshot } from './PlayerHeadshot'
import { nflSeasonUnderway } from '@/lib/season-types'

type InjuryTier = 'healthy' | 'probable' | 'questionable' | 'doubtful' | 'out' | 'severe'

interface StarterPlayer {
  playerId: number
  name: string
  projectedPoints: number
  statLine: string
  depthChartOrder?: number
  percentStarted: number
  injuryTier: InjuryTier
  injuryDetail?: string
  outlook: string
}

interface Starter {
  pos: string
  player: StarterPlayer | null
  contender: { playerId: number; name: string } | null
  unsettled: boolean
  evidence?: 'depth-chart' | 'usage' | 'projection'
  reason: string
}

const INJURY_LABEL: Partial<Record<InjuryTier, string>> = {
  probable: 'Probable',
  questionable: 'Questionable',
  doubtful: 'Doubtful',
  out: 'Out',
  severe: 'Injury watch',
}

/** A team fields one defense, so it has no depth number the way a QB1 does. NBA rows are
 *  the team's top fantasy assets, not depth-chart slots, so they show the position alone. */
function slotLabel(pos: string, sport: string): string {
  if (sport.toUpperCase() === 'NBA') return pos
  return pos === 'D/ST' ? 'D/ST' : `${pos}1`
}

const OUTLOOK_SPORTS = new Set(['NFL', 'NBA'])

export default function FantasyWidget({
  sport,
  teamAbbr,
  teamColor,
}: {
  sport: string
  teamAbbr: string
  teamColor: string
}) {
  const [starters, setStarters] = useState<Starter[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      if (!OUTLOOK_SPORTS.has(sport.toUpperCase())) {
        if (!cancelled) {
          setStarters([])
          setError(`Fantasy outlook for ${teamAbbr} is not available — the pipeline has no ${sport.toUpperCase()} projection data yet.`)
          setLoading(false)
        }
        return
      }
      try {
        const res = await apiFetch(`/api/fantasy/team-outlook/${sport.toLowerCase()}/${teamAbbr.toLowerCase()}`,
          { signal: AbortSignal.timeout(60000) },
        )
        const body = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`)
        if (!cancelled) setStarters(body.starters ?? [])
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [sport, teamAbbr])

  const restOfSeason = sport.toUpperCase() === 'NFL' && nflSeasonUnderway()

  // Lands on the player's own position tab, filtered to this team, with the row opened
  // and the board reskinned to this team's colors.
  function stealsHref(s: Starter): string {
    const q = new URLSearchParams({ pos: s.pos, team: teamAbbr, theme: teamAbbr })
    if (s.player) {
    q.set('player', String(s.player.playerId))
    q.set('name', s.player.name)
  }
    return `/fantasy/${sport.toLowerCase()}?${q.toString()}`
  }

  return (
    <div
      className="fs-panel p-6 flex flex-col"
      style={{ '--tint': teamColor, '--tint-border': `${teamColor}20` } as React.CSSProperties}
    >
      <h2 className="fs-eyebrow mb-1" style={{ '--tint': teamColor } as React.CSSProperties}>Fantasy outlook</h2>
      <p className="fs-meta mb-4">
        {sport.toUpperCase() === 'NBA' ? 'Top fantasy assets by projected value' : `Current starter at each position${restOfSeason ? ', projected for the rest of the season' : ''}`}
      </p>

      {loading && (
        <div className="animate-pulse space-y-3 flex-1">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="fs-skeleton h-14" style={{ backgroundColor: `${teamColor}18` }} />
          ))}
        </div>
      )}

      {error && <p className="text-sm text-fs-muted flex-1 flex items-center justify-center">{error}</p>}

      {!loading && !error && (
        <div className="space-y-2 flex-1">
          {starters.map((s) => (
            <Link
              prefetch={false}
              key={s.player?.playerId ?? s.pos}
              href={stealsHref(s)}
              className="block rounded-lg p-3 pl-3.5 transition hover:brightness-125"
              style={{
                background: `linear-gradient(90deg, ${teamColor}1f, ${teamColor}08 60%)`,
                border: `1px solid ${teamColor}1f`,
                boxShadow: `inset 3px 0 0 ${teamColor}`,
              }}
            >
              <div className="flex items-start gap-3">
              <PlayerHeadshot sport={sport} athleteId={s.player?.playerId ?? null} name={s.player?.name ?? s.pos} size={40} className="mt-0.5" />
              <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="text-xs font-bold shrink-0 rounded px-1.5 py-0.5" style={{ color: `color-mix(in srgb, ${teamColor} 45%, #ffffff)`, backgroundColor: `${teamColor}33` }}>{slotLabel(s.pos, sport)}</span>
                  <span className="text-sm font-medium text-fs-text/85 truncate">
                    {s.player ? s.player.name : '—'}
                  </span>
                  {s.player && INJURY_LABEL[s.player.injuryTier] && (
                    <span
                      className="text-xs font-bold px-1.5 py-0.5 rounded shrink-0 text-fs-red bg-fs-red/15"
                      title={s.player.injuryDetail}
                    >
                      {INJURY_LABEL[s.player.injuryTier]}
                    </span>
                  )}
                </div>
                {s.player && s.player.projectedPoints > 0 && (
                  <span className="text-xs font-semibold text-fs-text/80 shrink-0 tabular-nums">
                    {s.player.projectedPoints} FP
                  </span>
                )}
              </div>

              {s.unsettled ? (
                <p className="text-xs text-fs-gold/90 mt-1 leading-snug">{s.reason}</p>
              ) : s.player ? (
                <p className="text-xs text-fs-muted mt-1 leading-snug line-clamp-2">{s.player.outlook}</p>
              ) : (
                <p className="text-xs text-fs-muted-2 mt-1 leading-snug">{s.reason}</p>
              )}
              </div>
              </div>
            </Link>
          ))}

          {starters.length === 0 && (
            <p className="text-sm text-fs-muted flex-1 flex items-center justify-center">No outlook data</p>
          )}
        </div>
      )}
    </div>
  )
}
