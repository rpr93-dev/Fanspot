'use client'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useRef, useState } from 'react'
import {
  dayLabel,
  relevanceSort,
  shiftDateKey,
  todayKey,
  SPORT_KEYS,
  type NormalizedGame,
  type SportKey,
} from '@/lib/models'
import { sportTheme } from '@/lib/sportTheme'
import { useFavorites } from '@/hooks/useFavorites'
import { useLivePoll } from '@/hooks/useLivePoll'
import { ScoreCard } from './scoreboard/ScoreCard'
import { HorizontalRail } from './HorizontalRail'
import { EmptyState, ErrorState } from './feedback'

const LEAGUE_ORDER: SportKey[] = ['NFL', 'NBA', 'NHL', 'MLB']

interface MultiResponse {
  date: string
  leagues: Record<string, NormalizedGame[]>
  errors?: Record<string, string>
}

function gamesOf(data: MultiResponse | null, sport: SportKey): NormalizedGame[] {
  return data?.leagues?.[sport] ?? []
}

/**
 * Persistent global scoreboard: Yesterday | Today | Tomorrow + date picker,
 * one horizontally-scrollable rail per league. Clicking a game opens its
 * Game Center. Live games poll fast; historical dates are static.
 */
export function GlobalScoreboard({
  initialDateKey,
  sports = LEAGUE_ORDER,
  showDateNav = true,
  layout = 'rail',
}: {
  initialDateKey?: string
  sports?: SportKey[]
  showDateNav?: boolean
  /** 'rail' = compact horizontal scroll (cross-league strip); 'grid' = full standard cards (single-league hubs). */
  layout?: 'rail' | 'grid'
}) {
  const [dateKey, setDateKey] = useState(() => initialDateKey ?? todayKey())
  const [data, setData] = useState<MultiResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const { favoriteAbbrs, hydrated } = useFavorites()
  // Favorites boost ordering only after hydration so the first client
  // render matches SSR (avoids hydration mismatch, then re-sorts).
  const boost = hydrated ? favoriteAbbrs : undefined
  const dataRef = useRef<MultiResponse | null>(null)
  dataRef.current = data
  const dateRef = useRef(dateKey)
  dateRef.current = dateKey
  const sportsKey = sports.join(',')
  const anyLive = SPORT_KEYS.some((s) => gamesOf(data, s).some((g) => g.status.phase === 'live'))

  const load = useCallback(async () => {
    const key = dateRef.current
    try {
      const res = await apiFetch(`/api/scoreboard/multi?date=${key}&sports=${sports.join(',').toLowerCase()}`,
        { cache: 'no-store' },
      )
      if (!res.ok) throw new Error(`Scoreboard returned ${res.status}`)
      const json = (await res.json()) as MultiResponse
      // Drop stale responses from an in-flight date change.
      if (dateRef.current !== key) return
      // Every league failed: that is an outage, not a day without games.
      if (sports.length > 0 && sports.every((s) => json.errors?.[s])) throw new Error('the score feed is not answering')
      setData(json)
      setError(null)
    } catch (err) {
      if (dateRef.current !== key) return
      setError(err instanceof Error ? err.message : 'Failed to load scores')
    } finally {
      if (dateRef.current === key) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sportsKey])

  useLivePoll(
    load,
    () => {
      const d = dataRef.current
      if (!d) return 30_000
      const games = SPORT_KEYS.flatMap((s) => gamesOf(d, s))
      const now = Date.now()
      if (games.some((g) => g.status.phase === 'live')) return 30_000
      // Another day's board only changes while one of its games is still on.
      if (dateRef.current !== todayKey()) return null
      if (
        games.some((g) => {
          const t = new Date(g.date).getTime()
          return Number.isFinite(t) && Math.abs(now - t) < 6 * 60 * 60 * 1000
        })
      ) {
        return 60_000
      }
      return 5 * 60_000
    },
    // `anyLive` restarts a loop that stopped, or shortens one waiting on a slow tick.
    [load, dateKey === todayKey(), anyLive],
  )

  const pickDate = (key: string) => {
    if (key === dateKey) return
    dateRef.current = key
    setDateKey(key)
    setLoading(true)
    setError(null)
    void load()
  }

  const today = todayKey()
  const orderedSports = LEAGUE_ORDER.filter((s) => sports.includes(s))
  const totalLive = orderedSports.reduce(
    (n, s) => n + gamesOf(data, s).filter((g) => g.status.phase === 'live').length,
    0,
  )
  const totalGames = orderedSports.reduce((n, s) => n + gamesOf(data, s).length, 0)

  const toInputValue = (key: string) => `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}`

  return (
    <section aria-label="Scoreboard" aria-busy={loading}>
      {showDateNav && (
        <div className="flex items-center gap-2 mb-3 flex-wrap">
          <div className="flex gap-1 p-1 rounded-full border border-fs-line bg-fs-panel/60" role="group" aria-label="Date">
            {[
              { key: shiftDateKey(today, -1), label: 'Yesterday' },
              { key: today, label: 'Today' },
              { key: shiftDateKey(today, 1), label: 'Tomorrow' },
            ].map((d) => (
              <button
                key={d.key}
                type="button"
                aria-pressed={dateKey === d.key}
                onClick={() => pickDate(d.key)}
                className={`fs-chip ${dateKey === d.key ? 'fs-chip-active' : ''}`}
              >
                {d.label}
              </button>
            ))}
          </div>
          <input
            type="date"
            aria-label="Choose a date"
            className="fs-input !w-auto text-xs"
            value={toInputValue(dateKey)}
            onChange={(e) => {
              const v = e.target.value.replace(/-/g, '')
              if (/^\d{8}$/.test(v)) pickDate(v)
            }}
          />
          {totalLive > 0 && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-fs-red/15 text-fs-red">
              <span className="w-1.5 h-1.5 rounded-full bg-fs-red animate-pulse" aria-hidden="true" />
              {totalLive} live
            </span>
          )}
        </div>
      )}

      {error && data && (
        <div role="status" className="fs-panel px-4 py-2.5 mb-3 flex flex-wrap items-center justify-between gap-3 text-sm text-fs-gold">
          <span>Scores may be stale — retrying might help.</span>
          <button type="button" className="fs-btn" onClick={() => { setLoading(true); void load() }}>Retry</button>
        </div>
      )}

      {loading && (
        <p role="status" className="fs-meta mb-2">
          {data ? 'Updating scores…' : 'Loading scores…'}
        </p>
      )}

      {loading && !data ? (
        // Skeleton matches the layout, so a slow first load reads as "filling
        // in" rather than as an empty board.
        <div
          className={
            layout === 'grid' ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4' : 'flex gap-3 overflow-hidden'
          }
          aria-hidden="true"
        >
          {Array.from({ length: layout === 'grid' ? 3 : 6 }, (_, i) => (
            <div key={i} className={`fs-skeleton h-28 ${layout === 'grid' ? '' : 'w-52 sm:w-56 shrink-0'}`} />
          ))}
        </div>
      ) : error && !data ? (
        <ErrorState message={`Couldn't load scores: ${error}`} onRetry={() => { setLoading(true); void load() }} />
      ) : totalGames === 0 ? (
        <EmptyState title={`No games scheduled for ${dayLabel(dateKey).toLowerCase()}.`} hint="Try another date" />
      ) : (
        <div className="space-y-4">
          {orderedSports.map((sport) => {
            const games = relevanceSort(gamesOf(data, sport), boost)
            if (games.length === 0) return null
            const live = games.filter((g) => g.status.phase === 'live').length
            const theme = sportTheme(sport)
            return (
              <div key={sport}>
                <div className="flex items-center gap-2.5 mb-2">
                  <span className="w-1.5 h-5 rounded-full shrink-0" style={{ background: `linear-gradient(180deg, ${theme.accent}, ${theme.accent2})` }} />
                  <span className="fs-title text-base">{sport}</span>
                  <span className="fs-meta opacity-70">
                    · {games.length} game{games.length === 1 ? '' : 's'}
                  </span>
                  {live > 0 && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-fs-red">
                      <span className="w-1.5 h-1.5 rounded-full bg-fs-red animate-pulse" aria-hidden="true" />
                      {live} live
                    </span>
                  )}
                </div>
                {layout === 'grid' ? (
                  <div
                    className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
                    role="list"
                    aria-label={`${sport} games for ${dayLabel(dateKey)}`}
                  >
                    {games.map((g) => (
                      <div key={g.id} role="listitem">
                        <ScoreCard game={g} className="" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <HorizontalRail ariaLabel={`${sport} games for ${dayLabel(dateKey)}`} navLabel={`${sport} games`}>
                    {games.map((g) => (
                      <div key={g.id} role="listitem">
                        <ScoreCard game={g} />
                      </div>
                    ))}
                  </HorizontalRail>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
