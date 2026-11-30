import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { GameCard } from '../scoreboard/GameCard'
import { ScoreCard } from '../scoreboard/ScoreCard'
import { formatTipoff, type NormalizedGame } from '@/lib/models'

/**
 * FS-08: a scheduled game is not a 0–0 game, and a card prints its kickoff
 * once. Live 0–0 (kicked off, no score yet) must still show the zeros.
 */
const KICKOFF = '2026-11-21T00:30:00Z'

function basketballGame(overrides: Record<string, unknown> = {}): NormalizedGame {
  return {
    id: '401909311',
    sport: 'NBA',
    date: KICKOFF,
    name: 'Phoenix Suns at Utah Jazz',
    shortName: 'PHX @ UTA',
    weekText: null,
    seasonType: 2,
    venueName: 'Delta Center',
    venueCity: 'Salt Lake City, UT',
    broadcast: 'ESPN',
    status: {
      phase: 'pre',
      completed: false,
      detail: 'Scheduled',
      shortDetail: '7:30 PM',
      clock: null,
      period: null,
      periodLabel: null,
    },
    away: {
      id: '25',
      abbr: 'PHX',
      name: 'Phoenix Suns',
      logo: null,
      homeAway: 'away',
      score: null,
      scoreDisplay: '0',
      winner: null,
      recordSummary: '9-5',
    },
    home: {
      id: '26',
      abbr: 'UTAH',
      name: 'Utah Jazz',
      logo: null,
      homeAway: 'home',
      score: null,
      scoreDisplay: '0',
      winner: null,
      recordSummary: '4-10',
    },
    odds: { spread: null, total: null, homeMoneyline: null, awayMoneyline: null },
    ...overrides,
  } as unknown as NormalizedGame
}

const side = { abbr: 'PHX', score: '0' }

describe('pregame cards', () => {
  it('shows dashes instead of 0–0 before tipoff', () => {
    const html = renderToStaticMarkup(
      <GameCard phase="pre" statusLabel="7:30 PM" away={side} home={{ abbr: 'UTAH', score: '0' }} />,
    )
    expect(html).not.toContain('>0<')
    expect(html).toContain('–')
  })

  it('keeps a real live 0–0 score', () => {
    const html = renderToStaticMarkup(
      <GameCard phase="live" statusLabel="Q1 12:00" away={side} home={{ abbr: 'UTAH', score: '0' }} />,
    )
    expect((html.match(/>0</g) ?? []).length).toBe(2)
  })

  it('prints the kickoff exactly once on a home/scores card', () => {
    const stamp = formatTipoff(KICKOFF)
    const html = renderToStaticMarkup(<ScoreCard game={basketballGame()} />)
    expect(html.split(stamp).length - 1).toBe(1)
  })
})
