'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useState } from 'react'
import { matchGame, type StreamMatch, type WatchSport } from '@/lib/streams'
import { StreamPlayer } from './StreamPlayer'

/**
 * Upstream adds a listing around kickoff, so a page opened a moment early can
 * otherwise sit on "No stream listed" for the whole game. Retry an empty or
 * failed lookup every 30s, and refresh a matched one occasionally so a feed
 * that disappears is noticed too.
 */
const EMPTY_RETRY_MS = 30_000
const REFRESH_MS = 5 * 60_000

/**
 * Stream section for a game hub: finds this game's StreamFree listing by
 * matching BOTH team names, then hands the match to the shared player.
 * An optional preselect (from a /watch deep link) jumps a source to the
 * front of the resolution order. No listing → quiet empty state, never an
 * error wall — streams are a bonus, not the page.
 */
export function GameStreamPanel({
  sport,
  awayName,
  homeName,
  preselect,
  autoplay,
  onAvailability,
  variant = 'live',
}: {
  sport: WatchSport
  awayName: string
  homeName: string
  preselect?: { source: string; id: string } | null
  autoplay?: boolean
  /**
   * `replay` is the post-game presentation: never autoplay, never promise a
   * live companion, and stay silent when no recorded feed is listed.
   */
  variant?: 'live' | 'replay'
  /**
   * Reports whether a listing matched. The page uses this to hand the player's
   * column to the statistics when there is nothing to watch — the empty-state
   * panel must not keep owning half the screen.
   */
  onAvailability?: (available: boolean) => void
}) {
  const [matches, setMatches] = useState<StreamMatch[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [choice, setChoice] = useState(0)
  const [playing, setPlaying] = useState(false)
  // Bumping this restarts the loader (the "Refresh listings" button).
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    async function load(initial: boolean) {
      if (initial) {
        setMatches(null)
        setFailed(false)
        setChoice(0)
        setPlaying(false)
      }
      let delay = EMPTY_RETRY_MS
      try {
        const res = await apiFetch(`/api/streams/matches?sport=${sport}&scope=all`, {
          signal: AbortSignal.timeout(25000),
        })
        const body = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(body.message || 'listings failed')
        const hits = (body.matches ?? []).filter((m: StreamMatch) =>
          matchGame(m, awayName, homeName),
        )
        if (cancelled) return
        setMatches(hits)
        setFailed(false)
        onAvailability?.(hits.length > 0)
        delay = hits.length > 0 ? REFRESH_MS : EMPTY_RETRY_MS
      } catch {
        if (cancelled) return
        // A failed refresh keeps the last good listing; only the first load
        // (or a reader-requested retry) surfaces the error state.
        if (initial) {
          setFailed(true)
          onAvailability?.(false)
        }
      }
      if (!cancelled) timer = setTimeout(() => void load(false), delay)
    }

    if (awayName && homeName) void load(true)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [sport, awayName, homeName, onAvailability, reloadKey])

  if (!awayName || !homeName) return null
  if (matches === null && !failed) {
    return <div className="fs-skeleton h-32" aria-hidden="true" />
  }
  if (variant === 'replay') {
    const list = matches ?? []
    // No recorded feed → say nothing. The result already owns this page; a
    // "check back closer to game time" card would be a false promise.
    if (failed || list.length === 0) return null
    const current = list[Math.min(choice, list.length - 1)]
    return (
      <div className="fs-panel p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="fs-title text-lg">Replay</p>
            <p className="fs-meta mt-0.5">
              {current.title} · recorded feed via StreamFree (third-party — expect ads or popups)
            </p>
          </div>
          {!playing && (
            <button type="button" className="fs-btn" onClick={() => setPlaying(true)}>
              ▶ Watch replay
            </button>
          )}
        </div>
        {playing ? (
          <div className="mt-3">
            <StreamPlayer key={current.id} match={current} preselect={preselect} />
          </div>
        ) : (
          <p className="text-sm text-fs-muted mt-2">
            A replay is listed for this game. Replays are third-party and may expire after the event.
          </p>
        )}
      </div>
    )
  }
  if (failed || (matches ?? []).length === 0) {
    return (
      <div className="fs-panel p-5 text-center">
        <p className="fs-title text-lg">No stream listed</p>
        <p className="text-sm text-fs-muted mt-1">
          {failed
            ? 'Stream listings are unreachable right now — retrying automatically.'
            : `Nothing matched ${awayName} vs ${homeName} in the listings right now — retrying automatically.`}
        </p>
        <button type="button" className="fs-btn mt-3" onClick={() => setReloadKey((k) => k + 1)}>
          Refresh listings
        </button>
      </div>
    )
  }

  const list = matches ?? []
  const current = list[Math.min(choice, list.length - 1)]
  return (
    <div className="space-y-3">
      {list.length > 1 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Choose a listing">
          {list.map((m, i) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setChoice(i)}
              className={`fs-chip ${i === Math.min(choice, list.length - 1) ? 'fs-chip-active' : ''}`}
            >
              {m.title}
            </button>
          ))}
        </div>
      )}
      <div className="fs-panel p-4 sm:p-5">
        <p className="fs-meta mb-3">
          {current.title} · via StreamFree (third-party — expect ads or popups)
        </p>
        <StreamPlayer key={current.id} match={current} preselect={preselect} autoplay={autoplay} />
      </div>
    </div>
  )
}
