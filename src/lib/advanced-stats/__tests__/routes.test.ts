import { describe, expect, it } from 'vitest'
import { GET as league } from '@/app/api/next-gen-stats/route'
import { GET as player } from '@/app/api/next-gen-stats/player/route'
import { GET as rankings } from '@/app/api/team-rankings/route'
import { NoDataError, NoWeekDataError } from '../dataset'
import { seasonLabel, withSeason } from '../meta'

describe('parameter checks', () => {
  it.each([
    [league, 'sport=mlb'],
    [league, 'sport=nfl&category=drives'],
    [league, 'sport=nfl&week=0'],
    [league, 'sport=nfl&week=1e1'],
    [league, 'sport=nfl&season=2015'],
    [league, 'sport=nfl&season=9999'],
    [league, 'sport=nba&category=rushing'],
    [league, 'sport=nba&week=3'],
    [player, 'sport=nfl'],
    [player, 'sport=nfl&playerId=../1'],
    [rankings, ''],
    [rankings, 'sport=nhl'],
  ])('rejects %o ?%s before any fetch', async (route, query) => {
    const res = await route(new Request(`http://localhost/api?${query}`))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('INVALID_PARAM')
  })
})

describe('withSeason', () => {
  const seasonsTried = async (sport: 'NFL' | 'NBA', now: string, firstWithData: number, requested: number | null = null) =>
    withSeason(sport, requested, async (season) => {
      if (season > firstWithData) throw new NoDataError('not started')
      return season
    }, new Date(now))

  it('uses the season being played in January and the last one in the offseason', async () => {
    expect(await seasonsTried('NFL', '2027-01-15T12:00:00Z', 2026)).toBe(2026)
    expect(await seasonsTried('NFL', '2027-05-15T12:00:00Z', 2026)).toBe(2026)
    expect(await seasonsTried('NFL', '2027-08-20T12:00:00Z', 2026)).toBe(2026) // preseason: no 2027 data yet
    expect(await seasonsTried('NFL', '2027-09-20T12:00:00Z', 2027)).toBe(2027)
    expect(await seasonsTried('NBA', '2027-01-15T12:00:00Z', 2027)).toBe(2027)
    expect(await seasonsTried('NBA', '2027-08-15T12:00:00Z', 2027)).toBe(2027)
    expect(await seasonsTried('NBA', '2027-10-05T12:00:00Z', 2027)).toBe(2027)
  })

  it('never swaps an explicit season, or a missing week, for another season', async () => {
    await expect(seasonsTried('NFL', '2026-12-21T12:00:00Z', 2025, 2026)).rejects.toThrow(NoDataError)
    await expect(withSeason('NFL', null, async (s) => { if (s > 2025) throw new NoWeekDataError('week 16'); return s },
      new Date('2026-12-21T12:00:00Z'))).rejects.toThrow(NoWeekDataError)
  })

  it('labels seasons the way each league does', () => {
    expect(seasonLabel('NFL', 2026)).toBe('2026')
    expect(seasonLabel('NBA', 2027)).toBe('2026-27')
    expect(seasonLabel('NBA', 2000)).toBe('1999-00')
  })
})
