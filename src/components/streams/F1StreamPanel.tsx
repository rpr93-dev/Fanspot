'use client'
import { apiFetch } from '@/lib/api-base'

import { useEffect, useMemo, useState } from 'react'
import {
  isF1Session,
  isGenericF1Channel,
  matchF1Weekend,
  f1SessionScore,
  type StreamMatch,
} from '@/lib/streams'
import { StreamPlayer } from './StreamPlayer'

/**
 * StreamFree adds a session listing close to the session, so a page opened
 * early must keep looking instead of freezing on the empty state. Retry an
 * empty/failed lookup every 30s; refresh a matched one occasionally.
 */
const EMPTY_RETRY_MS = 30_000
const REFRESH_MS = 5 * 60_000

/**
 * Stream panel for a Formula 1 race weekend — the F1 counterpart of the game
 * hub's GameStreamPanel. StreamFree's racing category mixes non-F1 series, so
 * listings are narrowed to F1 sessions and then to this Grand Prix (by GP
 * name / circuit / locality); always-on F1 channels are kept so there is a
 * feed even when no session-specific listing exists. The active session's
 * stream (race, qualifying, practice N, sprint) is ordered first. No listing →
 * a quiet empty state.
 */
export function F1StreamPanel({
  weekTokens,
  activeSession,
  heading = 'Race stream',
  state,
}: {
  /** Significant weekend tokens from the GP name + circuit + locality. */
  weekTokens: string[]
  /** Active session display name (e.g. "Qualifying", "Race"). */
  activeSession?: string | null
  heading?: string
  /** State of the session being shown: finals lead with replay copy. */
  state?: 'upcoming' | 'live' | 'final'
}) {
  const [matches, setMatches] = useState<StreamMatch[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [choice, setChoice] = useState(0)
  const [reloadKey, setReloadKey] = useState(0)
  const tokensKey = weekTokens.join(',')

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    async function load(initial: boolean) {
      if (initial) {
        setMatches(null)
        setFailed(false)
        setChoice(0)
      }
      let delay = EMPTY_RETRY_MS
      try {
        const res = await apiFetch('/api/streams/matches?sport=f1&scope=all', {
          signal: AbortSignal.timeout(25000),
        })
        const body = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(body.message || 'listings failed')
        const hits = (body.matches ?? []).filter(
          (m: StreamMatch) =>
            isF1Session(m.title) &&
            (isGenericF1Channel(m.title) || matchF1Weekend(m.title, weekTokens)),
        )
        if (cancelled) return
        setMatches(hits)
        setFailed(false)
        delay = hits.length > 0 ? REFRESH_MS : EMPTY_RETRY_MS
      } catch {
        if (cancelled) return
        if (initial) setFailed(true)
      }
      if (!cancelled) timer = setTimeout(() => void load(false), delay)
    }

    void load(true)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tokensKey, reloadKey])

  const ordered = useMemo(() => {
    const list = [...(matches ?? [])]
    list.sort(
      (a, b) =>
        f1SessionScore(b.title, activeSession ?? '') - f1SessionScore(a.title, activeSession ?? '') ||
        Number(b.popular) - Number(a.popular) ||
        a.date - b.date,
    )
    return list
  }, [matches, activeSession])

  const final = state === 'final'
  if (matches === null && !failed) {
    return <div className="fs-skeleton h-32" aria-hidden="true" />
  }
  if (failed || ordered.length === 0) {
    return (
      <div className="fs-panel p-5 text-center">
        <p className="fs-title text-lg">{final ? 'No replay available' : 'No stream listed'}</p>
        <p className="text-sm text-fs-muted mt-1">
          {failed
            ? 'Stream listings are unreachable right now — retrying automatically.'
            : final
              ? 'This session has finished and StreamFree has no replay listed for it.'
              : state === 'upcoming'
                ? 'Nothing for this Grand Prix yet — streams appear closer to the session.'
                : 'Nothing for this Grand Prix in the StreamFree listings right now — retrying automatically.'}
        </p>
        <button type="button" className="fs-btn mt-3" onClick={() => setReloadKey((k) => k + 1)}>
          Refresh listings
        </button>
      </div>
    )
  }

  const current = ordered[Math.min(choice, ordered.length - 1)]
  return (
    <div className="space-y-3">
      <p className="fs-eyebrow" style={{ '--tint': '#E10600' } as React.CSSProperties}>
        {final ? 'Replay' : heading}
      </p>
      {ordered.length > 1 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Choose a session stream">
          {ordered.map((m, i) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setChoice(i)}
              className={`fs-chip ${i === Math.min(choice, ordered.length - 1) ? 'fs-chip-active' : ''}`}
            >
              {m.title}
            </button>
          ))}
        </div>
      )}
      <div className="fs-panel p-4 sm:p-5">
        <p className="fs-meta mb-3">
          {current.title} · {final ? 'replay' : 'live feed'} via StreamFree (third-party — expect ads
          or popups)
        </p>
        <StreamPlayer key={current.id} match={current} />
      </div>
    </div>
  )
}
