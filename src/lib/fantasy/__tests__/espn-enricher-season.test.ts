import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { buildMatchContext } from '@/lib/fantasy/player-matching-engine'
import { enrichFromEspn } from '@/lib/fantasy/enrichers/espn-enricher'
import { buildAuctionBoard, DEFAULT_AUCTION_SETTINGS } from '@/lib/fantasy/auction-engine'
import type { CanonicalPlayer } from '@/lib/fantasy/player-types'
import type { FantasyPlayerEnriched } from '@/lib/fantasy-types'

/**
 * Regression: the auction board's top price was a free agent. ESPN had no 2026
 * projection for him, so the enricher used his 2025 one, a full-season number set
 * against everyone else's rest-of-season one. Figures below are ESPN's, 2026-12-21.
 */
const canon = (espnId: number, fullName: string): CanonicalPlayer => ({
  sleeperId: `s-${espnId}`,
  espnId,
  fullName,
  firstName: fullName.split(' ')[0],
  lastName: fullName.split(' ').slice(1).join(' '),
  position: 'RB',
  team: 'DET',
  rookie: false,
  active: true,
})

const raw = (id: number, fullName: string, stats: unknown[]) => ({
  id,
  player: { id, fullName, firstName: '', lastName: '', defaultPositionId: 2, proTeamId: 8, active: true, stats },
})

const stat = (seasonId: number, statSplitTypeId: number, scoringPeriodId: number, appliedTotal: number, statSourceId = 1) =>
  ({ seasonId, statSourceId, statSplitTypeId, scoringPeriodId, appliedTotal, stats: {} })

async function enrich(rows: ReturnType<typeof raw>[], season: number) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ players: rows }) })))
  const players = rows.map((r) => canon(r.id, r.player.fullName))
  const ctx = buildMatchContext({
    players,
    bySleeperId: new Map(players.map((p) => [p.sleeperId, p])),
    byEspnId: new Map(players.map((p) => [p.espnId as number, p])),
    byGsisId: new Map(),
    byPfrId: new Map(),
  } as unknown as Parameters<typeof buildMatchContext>[0])
  return (await enrichFromEspn(ctx, season)).projections
}

describe('enrichFromEspn projection season', () => {
  let projections: Awaited<ReturnType<typeof enrich>>
  beforeAll(async () => {
    projections = await enrich([
      raw(1, 'Nick Chubb', [stat(2025, 0, 0, 107.5), stat(2025, 1, 1, 8.3), stat(2026, 0, 0, 0, 0)]),
      raw(2, 'Jahmyr Gibbs', [stat(2026, 0, 0, 63.7), stat(2025, 0, 0, 256.9)]),
      raw(3, 'Bench Back', [stat(2026, 0, 0, 10)]),
      raw(4, 'Joe Burrow', [
        stat(2026, 0, 0, 58.7), stat(2026, 1, 16, 19.5), stat(2026, 1, 17, 20.4),
        stat(2025, 1, 16, 17.1), stat(2026, 1, 15, 16.2, 0),
      ]),
    ], 2026)
  })
  afterAll(() => vi.unstubAllGlobals())

  it('never prices a player off an earlier season', () => {
    expect(projections.get('s-1')?.projection.points).toBe(0)
    expect(projections.get('s-2')?.projection.points).toBe(63.7)

    const board = buildAuctionBoard(
      [...projections.values()].map((e) => ({
        id: e.espnPlayerId,
        player: { fullName: e.fullName },
        normalizedPosition: 'RB',
        projection: e.projection,
      }) as unknown as FantasyPlayerEnriched),
      DEFAULT_AUCTION_SETTINGS,
    )
    expect(board.rows.map((r) => r.name)).toEqual(['Jahmyr Gibbs', 'Joe Burrow'])
  })

  it('still hands the prop model the older projection', () => {
    expect(projections.get('s-1')?.modelProjection.points).toBe(107.5)
    expect(projections.get('s-2')?.modelProjection.points).toBe(63.7)
  })

  it("keeps this season's weekly projections apart from the season figure", () => {
    expect(projections.get('s-4')?.projection.points).toBe(58.7)
    expect(projections.get('s-4')?.projection.weekly).toEqual({ 16: 19.5, 17: 20.4 })
  })
})
