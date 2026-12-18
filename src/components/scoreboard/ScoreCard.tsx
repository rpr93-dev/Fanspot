import { SPORT_SLUGS, formatTipoff, type NormalizedGame } from '@/lib/models'
import { sportTheme } from '@/lib/sportTheme'
import { GameCard, type GameCardPhase } from './GameCard'
import { teamAccent } from '@/lib/teamColor'

/**
 * One game in a scoreboard rail or grid. Adapter over the shared GameCard so
 * every league (except F1) renders the same standard card. Links to the Game
 * Center; live games get a subtle red ring via the card.
 */
export function ScoreCard({ game, className = 'w-52 sm:w-56 shrink-0' }: { game: NormalizedGame; className?: string }) {
  const href = `/${SPORT_SLUGS[game.sport]}/game/${game.id}`
  const isLive = game.status.phase === 'live'
  const liveLabel = game.status.periodLabel && game.status.clock
    ? `${game.status.periodLabel} · ${game.status.clock}`
    : game.status.shortDetail || undefined

  // Broadcast names are read, not scanned — let them wrap instead of cutting
  // off ("NBA TV / ESPN Deportes" is the point of the line).
  const footer =
    game.status.phase === 'pre' ? (
      // Kickoff already rides in the status pill; the footer carries only the
      // broadcast so a card never prints the start time three times.
      game.broadcast ? <p className="fs-meta leading-snug">{game.broadcast}</p> : null
    ) : isLive && game.broadcast ? (
      <p className="fs-meta leading-snug">{game.broadcast}</p>
    ) : null

  return (
    <GameCard
      href={href}
      meta={game.status.phase === 'live' || !game.weekText ? game.sport : `${game.sport} · ${game.weekText}`}
      phase={game.status.phase as GameCardPhase}
      statusLabel={game.status.phase === 'pre' ? formatTipoff(game.date) : liveLabel}
      away={{
        abbr: game.away.abbr,
        name: game.away.name,
        logo: game.away.logo,
        score: game.away.scoreDisplay,
        winner: game.away.winner,
        record: game.away.recordSummary,
        color: teamAccent(game.sport, game.away.abbr),
      }}
      home={{
        abbr: game.home.abbr,
        name: game.home.name,
        logo: game.home.logo,
        score: game.home.scoreDisplay,
        winner: game.home.winner,
        record: game.home.recordSummary,
        color: teamAccent(game.sport, game.home.abbr),
      }}
      footer={footer}
      accent={sportTheme(game.sport).accent}
      className={className}
    />
  )
}
