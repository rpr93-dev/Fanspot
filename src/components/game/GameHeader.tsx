import Link from 'next/link'
import { sportPath } from '@/data/teams'
import { AmbientColors } from '@/components/AmbientTheme'
import { teamAccent } from '@/lib/teamColor'
import { findFanspotTeam, tipoffLabel, type NormalizedGame, type SportKey } from '@/lib/models'
import { GameStatusBadge } from '@/components/scoreboard/GameStatusBadge'
import { TeamIdentity } from '@/components/scoreboard/TeamIdentity'

function teamHref(sport: SportKey, abbr: string): string | null {
  // Feed abbreviations are aliases, not always the canonical team code (ESPN
  // sends "UTAH" for the Jazz), so resolve through the shared team lookup —
  // otherwise one side of the header renders as plain text.
  const t = findFanspotTeam(sport, abbr)
  return t ? `/${sportPath[t.sport]}/${t.id}` : null
}

function Score({ value }: { value: string }) {
  return (
    // Three digits a side do not fit beside the logos on a phone at full size.
    <span className={`fs-mono font-bold tabular-nums sm:text-5xl ${value.length > 2 ? 'text-[1.7rem]' : 'text-4xl'}`}>
      {value || '–'}
    </span>
  )
}

/**
 * Game Center header: away @ home with logos, records, state, clock,
 * venue, broadcast, and pre-game odds context.
 */
export function GameHeader({ game }: { game: NormalizedGame }) {
  const { away, home, status } = game
  const awayHref = teamHref(game.sport, away.abbr)
  const homeHref = teamHref(game.sport, home.abbr)
  const date = new Date(game.date)
  const dateStr = isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })

  const side = (
    side: typeof away,
    href: string | null,
    align: 'left' | 'right',
  ) => (
    <div className={`flex-1 min-w-0 flex flex-col ${align === 'right' ? 'items-end text-right' : 'items-start'}`}>
      {href ? (
        <Link href={href} className="hover:opacity-90 transition-opacity">
          <TeamIdentity abbr={side.abbr} name={side.name} logo={side.logo} size="lg" />
        </Link>
      ) : (
        <TeamIdentity abbr={side.abbr} name={side.name} logo={side.logo} size="lg" />
      )}
      <p className="text-sm text-fs-muted mt-1 truncate max-w-full">{side.name}</p>
      {side.recordSummary && (
        <p className="fs-mono text-xs text-fs-muted-2 tabular-nums">{side.recordSummary}</p>
      )}
    </div>
  )

  const awayColor = teamAccent(game.sport, away.abbr)
  const homeColor = teamAccent(game.sport, home.abbr)

  return (
    <div
      className="fs-panel fs-game-head p-4 sm:p-6"
      style={{ '--away': awayColor ?? 'transparent', '--home': homeColor ?? 'transparent' } as React.CSSProperties}
    >
      {/* Light the whole page in both teams' colours while this game is open. */}
      <AmbientColors a={awayColor} b={homeColor} />
      <h1 className="sr-only">{away.name} at {home.name}</h1>
      <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
        <span className="fs-meta truncate">
          {game.weekText ?? game.sport} · {dateStr}
          {status.phase === 'pre' && game.date ? ` · ${tipoffLabel(game)}` : ''}
        </span>
        <GameStatusBadge status={status} />
      </div>

      <div className="flex items-start justify-between gap-3 sm:gap-6">
        {side(away, awayHref, 'left')}
        <div className="flex items-center gap-2 sm:gap-6 shrink-0 pt-1">
          {/* Scheduled games report 0–0 from the feed; a dash reads as "not
              started", while a live 0–0 still shows real zeros. */}
          <Score value={status.phase === 'pre' ? '' : away.scoreDisplay} />
          <span className="fs-meta" aria-hidden="true">
            {status.phase === 'live' && status.periodLabel && status.clock ? (
              <>
                {/* The badge above carries the clock on phones, where this has no room. */}
                <span className="hidden sm:inline">{`${status.periodLabel} ${status.clock}`}</span>
                <span className="sm:hidden">@</span>
              </>
            ) : (
              '@'
            )}
          </span>
          <Score value={status.phase === 'pre' ? '' : home.scoreDisplay} />
        </div>
        {side(home, homeHref, 'right')}
      </div>

      <div className="mt-4 pt-3 border-t border-fs-line flex flex-wrap gap-x-5 gap-y-1">
        {game.venueName && (
          <span className="text-xs text-fs-muted-2">
            {game.venueName}
            {game.venueCity ? ` · ${game.venueCity}` : ''}
          </span>
        )}
        {game.broadcast && <span className="text-xs text-fs-muted-2">📺 {game.broadcast}</span>}
        {status.phase === 'pre' && game.odds && (game.odds.spread != null || game.odds.total != null) && (
          <span className="fs-mono text-xs text-fs-muted-2 tabular-nums">
            {game.odds.spread != null ? `Spread ${game.odds.spread > 0 ? `+${game.odds.spread}` : game.odds.spread} ` : ''}
            {game.odds.total != null ? `O/U ${game.odds.total}` : ''}
          </span>
        )}
      </div>
    </div>
  )
}
