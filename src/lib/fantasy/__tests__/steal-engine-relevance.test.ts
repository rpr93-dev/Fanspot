import { describe, it, expect } from 'vitest'
import {
  BOARD_SORT_NOTE,
  ROSTER_RELEVANCE_PCT,
  buildStealBoard,
  posPoolSizeFor,
} from '../steal-engine'
import type { FantasyPlayerEnriched } from '@/lib/fantasy-types'

function mkPlayer(over: {
  id: number
  pos?: string
  proj?: number
  adp?: number
  owned: number
}): FantasyPlayerEnriched {
  return {
    id: over.id,
    player: {
      id: over.id,
      fullName: `Player ${over.id}`,
      active: true,
      injured: false,
      injuryStatus: 'ACTIVE',
      ownership: { percentOwned: over.owned },
    },
    normalizedPosition: over.pos ?? 'WR',
    proTeamAbbr: 'PIT',
    pprRank: over.adp ?? 50,
    adpSource: 'espn',
    projection: { points: over.proj ?? 120, stats: {} },
    sleeper: { years_exp: 3 },
  } as unknown as FantasyPlayerEnriched
}

describe('roster-relevance gate is a single exported source of truth', () => {
  it('gates exactly at the exported constant: below it off, at it on', () => {
    const below = mkPlayer({ id: 1, owned: ROSTER_RELEVANCE_PCT - 0.1 })
    const at = mkPlayer({ id: 2, owned: ROSTER_RELEVANCE_PCT })
    const above = mkPlayer({ id: 3, owned: ROSTER_RELEVANCE_PCT + 20 })

    const rows = buildStealBoard([below, at, above], { scoringFormat: 'ppr' })
    const ids = rows.map((r) => r.playerId)

    expect(ids).not.toContain(1)
    expect(ids).toContain(2)
    expect(ids).toContain(3)
  })

  it('posPoolSizeFor counts the same pool the gate applies', () => {
    const players = [
      mkPlayer({ id: 1, owned: ROSTER_RELEVANCE_PCT - 1 }),
      mkPlayer({ id: 2, owned: ROSTER_RELEVANCE_PCT }),
      mkPlayer({ id: 3, owned: 40 }),
    ]
    const config = { scoringFormat: 'ppr' as const }
    const rows = buildStealBoard(players, config)

    for (const row of rows) {
      const source = players.find((p) => p.id === row.playerId)!
      expect(posPoolSizeFor(source, players, config)).toBe(row.posPoolSize)
    }
    // The gated-off player is in neither the board nor the pool count.
    expect(posPoolSizeFor(players[0], players, config)).toBe(rows.length)
    expect(rows.length).toBe(2)
  })
})

describe('board copy describes the real sort key', () => {
  it('footer note names the steal score, not a raw rank subtraction', () => {
    expect(BOARD_SORT_NOTE).toMatch(/steal score/i)
    expect(BOARD_SORT_NOTE.toLowerCase()).not.toMatch(/adp rank − projected rank/)
    expect(BOARD_SORT_NOTE.toLowerCase()).not.toMatch(/gap = adp/)
  })

  it('the sort key the copy describes is the field the board actually sorts by', () => {
    const players = [
      mkPlayer({ id: 1, owned: 60, proj: 300, adp: 3 }),
      mkPlayer({ id: 2, owned: 60, proj: 300, adp: 40 }),
      ...Array.from({ length: 18 }, (_, i) =>
        mkPlayer({ id: 200 + i, owned: 20, proj: 160 - i * 2, adp: 25 + i }),
      ),
    ]
    const rows = buildStealBoard(players, { scoringFormat: 'ppr' })
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1].stealScore).toBeGreaterThanOrEqual(rows[i].stealScore)
    }
  })
})
