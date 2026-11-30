'use client'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { GameStreamPanel } from '@/components/streams/GameStreamPanel'
import { StreamPlayer } from '@/components/streams/StreamPlayer'
import { useRedzone } from '@/components/streams/RedzoneBoard'
import { GameStatusBadge } from '@/components/scoreboard/GameStatusBadge'
import { TeamIdentity } from '@/components/scoreboard/TeamIdentity'
import { EmptyState, ErrorState } from '@/components/feedback'
import { useLivePoll } from '@/hooks/useLivePoll'
import {
  SPORT_SLUGS,
  formatTipoff,
  normalizeEvent,
  normalizeSportKey,
  type NormalizedGame,
} from '@/lib/models'
import { isRedzoneSlot, slotKey, type MultiviewSlot } from '@/lib/multiview'

/**
 * One split-screen tile: live score header + stream, both kept mounted so
 * switching layouts never reloads a playing feed. Pause unmounts just the
 * player (stops its audio) while the score header keeps polling.
 */
export function MultiviewTile({
  slot,
  autoplay,
  paused,
  spotlighted,
  canSpotlight,
  active,
  audioFocused,
  mutedByAudio,
  onSelectActive,
  onSelectAudio,
  onTogglePause,
  onToggleSpotlight,
  onRemove,
  onGame,
}: {
  slot: MultiviewSlot
  autoplay: boolean
  /** The user paused this screen explicitly. */
  paused: boolean
  spotlighted: boolean
  canSpotlight: boolean
  /** This tile supplies the statistics shown beside the board. */
  active?: boolean
  onSelectActive?: () => void
  /** This tile owns the board's audio. */
  audioFocused?: boolean
  /** Another screen owns the audio, so this player is not running. */
  mutedByAudio?: boolean
  onSelectAudio?: () => void
  onTogglePause: () => void
  onToggleSpotlight: () => void
  onRemove: () => void
  /** Fired whenever this tile's live game data refreshes (also on first load). */
  onGame?: (game: NormalizedGame, slot: MultiviewSlot) => void
}) {
  const shared = {
    paused,
    spotlighted,
    canSpotlight,
    autoplay,
    active,
    audioFocused,
    mutedByAudio,
    onSelectActive,
    onSelectAudio,
    onTogglePause,
    onToggleSpotlight,
    onRemove,
    onGame,
  }
  if (isRedzoneSlot(slot)) {
    return <RedzoneTile {...shared} />
  }
  return <GameTile slot={slot} {...shared} />
}

function TileShell({
  label,
  hubHref,
  header,
  controls,
  children,
  active,
}: {
  label: string
  hubHref: string | null
  header: React.ReactNode
  controls: React.ReactNode
  children: React.ReactNode
  active?: boolean
}) {
  return (
    <article
      aria-label={label}
      className={`fs-panel min-w-0 overflow-hidden flex flex-col ${active ? 'ring-1 ring-fs-turf/50' : ''}`}
    >
      <div className="p-3 sm:p-4 border-b border-fs-line space-y-2.5">
        {header}
        <div className="flex flex-wrap items-center gap-1.5">
          {hubHref && (
            <Link href={hubHref} prefetch={false} className="fs-meta hover:text-fs-text underline-offset-2 hover:underline">
              Open Game Center →
            </Link>
          )}
          <span className="flex-1" />
          {controls}
        </div>
      </div>
      <div className="p-3 sm:p-4">{children}</div>
    </article>
  )
}

function TileControls({
  paused,
  spotlighted,
  canSpotlight,
  active,
  audioFocused,
  onSelectActive,
  onSelectAudio,
  onTogglePause,
  onToggleSpotlight,
  onRemove,
  label,
}: {
  paused: boolean
  spotlighted: boolean
  canSpotlight: boolean
  active?: boolean
  audioFocused?: boolean
  onSelectActive?: () => void
  onSelectAudio?: () => void
  onTogglePause: () => void
  onToggleSpotlight: () => void
  onRemove: () => void
  label: string
}) {
  const btn = 'fs-meta px-2 py-1 rounded-md hover:text-fs-text hover:bg-white/5'
  return (
    <>
      {onSelectAudio && (
        <button
          type="button"
          className={`${btn} ${audioFocused ? '!text-fs-turf' : ''}`}
          aria-pressed={!!audioFocused}
          onClick={onSelectAudio}
          title={
            audioFocused
              ? 'This screen owns the audio — press for sound on every screen'
              : 'Play this screen’s audio (third-party embeds can’t be muted individually, so the other screens pause)'
          }
        >
          {audioFocused ? '♪ Audio' : '♪ Mute'}
        </button>
      )}
      {onSelectActive && (
        <button
          type="button"
          className={`${btn} ${active ? '!text-fs-turf' : ''}`}
          aria-pressed={!!active}
          onClick={onSelectActive}
          title={active ? 'Showing this game’s statistics' : 'Show this game’s statistics'}
        >
          {active ? '◉ Stats' : '◎ Stats'}
        </button>
      )}
      {canSpotlight && (
        <button type="button" className={btn} aria-pressed={spotlighted} onClick={onToggleSpotlight} title={spotlighted ? 'Back to grid' : 'Spotlight this game'}>
          {spotlighted ? '◧ Grid' : '◧ Spotlight'}
        </button>
      )}
      <button type="button" className={btn} aria-pressed={paused} onClick={onTogglePause} title={paused ? 'Resume this stream' : 'Pause this stream (stops its audio)'}>
        {paused ? '▶ Resume' : '⏸ Pause'}
      </button>
      <button type="button" className={btn} onClick={onRemove} aria-label={`Remove ${label} from split screen`}>
        ✕ Remove
      </button>
    </>
  )
}

function GameTile({
  slot,
  autoplay,
  paused,
  spotlighted,
  canSpotlight,
  active,
  audioFocused,
  mutedByAudio,
  onSelectActive,
  onSelectAudio,
  onTogglePause,
  onToggleSpotlight,
  onRemove,
  onGame,
}: {
  slot: MultiviewSlot
  autoplay: boolean
  paused: boolean
  spotlighted: boolean
  canSpotlight: boolean
  active?: boolean
  audioFocused?: boolean
  mutedByAudio?: boolean
  onSelectActive?: () => void
  onSelectAudio?: () => void
  onTogglePause: () => void
  onToggleSpotlight: () => void
  onRemove: () => void
  onGame?: (game: NormalizedGame, slot: MultiviewSlot) => void
}) {
  const sportKey = normalizeSportKey(slot.sport)
  const [game, setGame] = useState<NormalizedGame | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(async () => {
    const res = await apiFetch(`/api/game?sport=${slot.sport.toUpperCase()}&eventId=${encodeURIComponent(slot.eventId)}`, {
      cache: 'no-store',
    })
    if (!res.ok) throw new Error(`Game API returned ${res.status}`)
    const json = await res.json()
    const normalized = sportKey ? normalizeEvent(sportKey, json?.game) : null
    if (!normalized) throw new Error('No game data returned')
    // Merge in the summary feed's live score/clock for the header. The
    // scoreboard feed (/api/game) and the summary feed (/api/box-score) are
    // two ESPN endpoints that drift against each other mid-game — this card,
    // the "on the wall" strip and the stats panel must all quote the SAME
    // numbers, so the card adopts the box score the stats panel reads.
    let merged = normalized
    try {
      const boxRes = await apiFetch(
        `/api/box-score?sport=${slot.sport.toUpperCase()}&eventId=${encodeURIComponent(slot.eventId)}`,
        { cache: 'no-store' },
      )
      if (boxRes.ok) {
        const boxJson = await boxRes.json()
        const bs = boxJson?.boxScore
        if (bs) {
          const st = bs.status
          const phase = st?.completed ? 'final' : st?.state === 'in' ? 'live' : normalized.status.phase
          const patch = (side: typeof normalized.away) => {
            const abbr = (side as { abbr?: string }).abbr
            if (!abbr) return side
            const hit = (bs.teams ?? []).find(
              (t: any) => (t.abbreviation ?? '').toUpperCase() === String(abbr).toUpperCase(),
            )
            if (!hit || hit.score?.displayValue == null) return side
            const parsed = Number(hit.score.displayValue)
            return {
              ...side,
              scoreDisplay: String(hit.score.displayValue),
              score: Number.isFinite(parsed) ? parsed : side.score,
            }
          }
          merged = {
            ...normalized,
            away: patch(normalized.away),
            home: patch(normalized.home),
            status: {
              ...normalized.status,
              phase,
              completed: !!st?.completed,
              shortDetail: st?.shortDetail ?? normalized.status.shortDetail,
              detail: st?.detail ?? normalized.status.detail,
            },
          }
        }
      }
    } catch {
      /* header deltas are best-effort; the base game data above stands */
    }
    setGame(merged)
    setFailed(false)
    onGame?.(merged, slot)
  }, [slot, sportKey, onGame])

  useEffect(() => {
    let cancelled = false
    setGame(null)
    setFailed(false)
    load().catch(() => {
      if (!cancelled) setFailed(true)
    })
    return () => {
      cancelled = true
    }
  }, [load])

  useLivePoll(load, () => (game?.status.phase === 'live' ? 15_000 : null), [load, game?.status.phase])

  const label = game ? `${game.away.abbr} at ${game.home.abbr}` : `${slot.sport.toUpperCase()} ${slot.eventId}`
  const hubHref = sportKey ? `/${SPORT_SLUGS[sportKey]}/game/${slot.eventId}` : null
  const key = slotKey(slot)

  return (
    <TileShell
      label={label}
      hubHref={hubHref}
      active={active}
      header={
        failed ? null : !game ? (
          <div className="fs-skeleton h-10" aria-hidden="true" />
        ) : (
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <span className="min-w-0 flex-1">
              <TeamIdentity abbr={game.away.abbr} name={game.away.name} logo={game.away.logo} size="sm" />
            </span>
            <span className="fs-mono text-sm font-bold tabular-nums shrink-0">
              {game.away.scoreDisplay || '–'} – {game.home.scoreDisplay || '–'}
            </span>
            <span className="min-w-0 flex-1 flex justify-end">
              <TeamIdentity abbr={game.home.abbr} name={game.home.name} logo={game.home.logo} size="sm" />
            </span>
            <GameStatusBadge status={game.status} compactLabel={game.status.phase === 'pre' ? formatTipoff(game.date) : undefined} />
          </div>
        )
      }
      controls={
        <TileControls
          paused={paused}
          spotlighted={spotlighted}
          canSpotlight={canSpotlight}
          active={active}
          audioFocused={audioFocused}
          onSelectActive={onSelectActive}
          onSelectAudio={onSelectAudio}
          onTogglePause={onTogglePause}
          onToggleSpotlight={onToggleSpotlight}
          onRemove={onRemove}
          label={label}
        />
      }
    >
      {failed ? (
        <ErrorState message={`Couldn't load ${label}.`} onRetry={() => void load().catch(() => setFailed(true))} />
      ) : !game ? (
        <div className="fs-skeleton h-40" aria-hidden="true" />
      ) : game.status.phase === 'final' ? (
        <div className="rounded-lg border border-fs-line-strong bg-black/25 p-5 text-center">
          <p className="fs-title text-base">Final</p>
          <p className="fs-mono mt-1 text-sm text-fs-muted tabular-nums">
            {game.away.abbr} {game.away.scoreDisplay || '–'} – {game.home.scoreDisplay || '–'} {game.home.abbr}
          </p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {hubHref && (
              <Link href={hubHref} prefetch={false} className="fs-btn">
                Open result →
              </Link>
            )}
            <button type="button" className="fs-btn" onClick={onRemove}>
              Replace screen
            </button>
          </div>
          <p className="fs-meta mt-2">
            Finished games don’t take a watch slot — replace this screen with a live game.
          </p>
        </div>
      ) : mutedByAudio ? (
        <div className="rounded-lg border border-fs-line-strong bg-black/40 p-6 text-center">
          <p className="text-sm text-fs-muted">
            Audio is focused on another screen, so this feed is not playing — the score above keeps
            updating.
          </p>
          <button type="button" className="fs-btn mt-3" onClick={onSelectAudio ?? onTogglePause}>
            ♪ Play this screen&rsquo;s audio
          </button>
        </div>
      ) : paused ? (
        <div className="rounded-lg border border-fs-line-strong bg-black/40 p-6 text-center">
          <p className="text-sm text-fs-muted">Stream paused — scores above keep updating.</p>
          <button type="button" className="fs-btn mt-3" onClick={onTogglePause}>
            ▶ Resume stream
          </button>
        </div>
      ) : (
        <GameStreamPanel
          key={`${key}|${autoplay ? 'auto' : 'manual'}`}
          sport={slot.sport}
          awayName={game.away.name}
          homeName={game.home.name}
          autoplay={autoplay}
        />
      )}
    </TileShell>
  )
}

function RedzoneTile({
  paused,
  spotlighted,
  canSpotlight,
  autoplay,
  active,
  audioFocused,
  mutedByAudio,
  onSelectActive,
  onSelectAudio,
  onTogglePause,
  onToggleSpotlight,
  onRemove,
}: {
  paused: boolean
  spotlighted: boolean
  canSpotlight: boolean
  autoplay: boolean
  active?: boolean
  audioFocused?: boolean
  mutedByAudio?: boolean
  onSelectActive?: () => void
  onSelectAudio?: () => void
  onTogglePause: () => void
  onToggleSpotlight: () => void
  onRemove: () => void
}) {
  const rz = useRedzone()
  const match = rz?.match ?? null
  const live = rz?.live === true && match !== null

  return (
    <TileShell
      label="NFL RedZone"
      hubHref="/nfl/redzone"
      active={active}
      header={
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden="true"
            className="shrink-0 rounded-md px-2 py-1 text-[10px] font-black tracking-wider text-white"
            style={{ backgroundColor: '#E01B2E' }}
          >
            REDZONE
          </span>
          <span className="font-semibold text-sm truncate">NFL RedZone · every Sunday game</span>
          <span className="flex-1" />
          {rz === null ? null : live ? (
            <GameStatusBadge status={{ phase: 'live', completed: false, detail: 'Live', shortDetail: 'LIVE', clock: null, period: null, periodLabel: 'LIVE' }} />
          ) : (
            <span className="fs-meta">Off air</span>
          )}
        </div>
      }
      controls={
        <TileControls
          paused={paused}
          spotlighted={spotlighted}
          canSpotlight={canSpotlight}
          active={active}
          audioFocused={audioFocused}
          onSelectActive={onSelectActive}
          onSelectAudio={onSelectAudio}
          onTogglePause={onTogglePause}
          onToggleSpotlight={onToggleSpotlight}
          onRemove={onRemove}
          label="NFL RedZone"
        />
      }
    >
      {rz === null ? (
        <div className="fs-skeleton h-40" aria-hidden="true" />
      ) : mutedByAudio ? (
        <div className="rounded-lg border border-fs-line-strong bg-black/40 p-6 text-center">
          <p className="text-sm text-fs-muted">
            Audio is focused on another screen, so RedZone is not playing.
          </p>
          <button type="button" className="fs-btn mt-3" onClick={onSelectAudio ?? onTogglePause}>
            ♪ Play this screen&rsquo;s audio
          </button>
        </div>
      ) : paused ? (
        <div className="rounded-lg border border-fs-line-strong bg-black/40 p-6 text-center">
          <p className="text-sm text-fs-muted">RedZone paused.</p>
          <button type="button" className="fs-btn mt-3" onClick={onTogglePause}>
            ▶ Resume stream
          </button>
        </div>
      ) : !live || !match ? (
        <EmptyState title="RedZone is dark right now." hint="It airs Sunday afternoons (~12:00–7:30 PM ET) while games are live — the tile lights up automatically." />
      ) : (
        <div className="fs-panel p-4 sm:p-5">
          <p className="fs-meta mb-3">
            {match.title} · via StreamFree (third-party — expect ads or popups)
          </p>
          <StreamPlayer key={match.id} match={match} autoplay={autoplay} />
        </div>
      )}
    </TileShell>
  )
}
