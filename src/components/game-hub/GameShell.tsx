'use client'

import { useEffect, type ReactNode } from 'react'
import { useGameHubPrefs } from '@/hooks/useGameHubPrefs'
import type { GameHubMode, GameHubShell } from '@/lib/gameHub'
import { GameHubWorkspace } from './GameHubWorkspace'
import { ShellToggle } from './ShellToggle'

/**
 * Game Hub shell host. Owns the persisted prefs (single source of truth) and
 * renders either the original two-column layout or the Watch/Command/Multiview
 * redesign, with the New / Classic toggle visible on both.
 *
 * The stream and the data nodes are passed in, so each shell lays out the exact
 * same elements — nothing is duplicated between the old and new
 * implementations, and the pre-game data cannot diverge.
 */
export function GameShell({
  phase = 'live',
  hasStream,
  stream,
  children,
  commandPlays,
  commandBox,
  commandStats,
  live,
  onShellMode,
}: {
  /** The game's stream block (or null when the sport has no stream). */
  stream: ReactNode
  /** The data column: tab nav + panels for this game. */
  children: ReactNode
  /** Command mode panels — only the v2 workspace places them. */
  commandPlays?: ReactNode
  commandBox?: ReactNode
  commandStats?: ReactNode
  live?: boolean
  /** Drives which layout is appropriate: the live workspace only serves a live game. */
  phase?: 'pre' | 'live' | 'final'
  hasStream: boolean
  /**
   * Reports the active shell + workspace mode so the page can react (the v2
   * Watch companion opens on the game overview until a tab is picked).
   */
  onShellMode?: (state: { shell: GameHubShell; mode: GameHubMode }) => void
}) {
  const { prefs, patch, reset } = useGameHubPrefs()

  useEffect(() => {
    onShellMode?.({ shell: prefs.shell, mode: prefs.mode })
  }, [prefs.shell, prefs.mode, onShellMode])

  // Pre/final games are data-first: the live workspace (player, split ratios,
  // "live companion column") only makes sense while a game is being played.
  if (phase !== 'live') {
    return <div className="space-y-3">{children}</div>
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-end gap-2">
        <ShellToggle shell={prefs.shell} onShell={(s) => patch({ shell: s })} />
      </div>

      {prefs.shell === 'v2' ? (
        <GameHubWorkspace
          prefs={prefs}
          patch={patch}
          reset={reset}
          hasStream={hasStream}
          stream={stream}
          column={children}
          commandPlays={commandPlays}
          commandBox={commandBox}
          commandStats={commandStats}
          live={live}
        />
      ) : (
        <div
          className={
            hasStream ? 'grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start' : ''
          }
        >
          {/* Kept mounted (hidden) when no listing matched, so the panel can
              report a listing that appears later and the layout can expand
              back to two columns. */}
          <div className={hasStream ? 'min-w-0 lg:sticky lg:top-20' : 'hidden'}>{stream}</div>
          {children}
        </div>
      )}
    </div>
  )
}
