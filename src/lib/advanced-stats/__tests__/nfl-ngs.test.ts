import { describe, expect, it } from 'vitest'
import { NoDataError } from '../dataset'
import { crosswalkReducer, ngsColumns, ngsPlayers, ngsReducer, ngsWeeks } from '../nfl-ngs'
import type { NflNgsCategory } from '../types'
import { reduceCsv } from './helpers'

const rows = (category: NflNgsCategory, season = 2026) =>
  reduceCsv(`ngs-${category}.csv`, ngsColumns(category), ngsReducer(category, season))
const find = (category: NflNgsCategory, name: string, week: number | null = null, season = 2026) =>
  ngsPlayers(category, rows(category, season), week, { '00-0034857': '3918298' }).find((p) => p.name === name)

describe('Next Gen Stats', () => {
  it('reads season-to-date and single-week values of the requested season', () => {
    expect(find('passing', 'Trevor Lawrence')!.stats).toMatchObject({ timeToThrow: 2.8807, cpoe: 0.4743, attempts: 403 })
    expect(find('passing', 'Trevor Lawrence', 14)!.stats.cpoe).toBe(-4.2102)
    expect(find('passing', 'Trevor Lawrence', null, 2025)!.stats.cpoe).toBe(-2.4869)
    expect(find('receiving', 'Khalil Shakir')!.stats).toMatchObject({ separation: 4.2924, cushion: 6.6139 })
  })

  it('gives every percentage on the 0-100 scale', () => {
    expect(find('rushing', 'Breece Hall')!.stats).toMatchObject({ rushPctOverExpected: 33.8462, eightPlusDefendersPct: 31.0606 })
  })

  it('keeps values the NFL did not publish as null', () => {
    expect(find('rushing', 'David Johnson', null, 2016)!.stats).toMatchObject({ ryoe: null, ryoePerAttempt: null })
    expect(find('rushing', 'David Johnson', null, 2016)!.ranks.ryoe).toBeNull()
  })

  it('ranks only metrics that have a good direction', () => {
    const { ranks } = find('rushing', 'James Cook')!
    expect(ranks).toMatchObject({ ryoe: 1, efficiency: 1 }) // efficiency: lower is better
    expect(ranks).not.toHaveProperty('timeToLos')
  })

  it('links by id only and leaves everyone else unlinked', () => {
    expect(find('passing', 'Josh Allen')).toMatchObject({ espnId: '3918298', teamId: 'buf' })
    expect(find('passing', 'Trevor Lawrence')!.espnId).toBeNull()
  })

  it('lists the weeks with data, playoffs marked', () => {
    expect(ngsWeeks(rows('passing'))).toEqual([{ week: 14, seasonType: 'REG' }, { week: 15, seasonType: 'REG' }])
    expect(ngsWeeks(rows('passing', 2025))).toEqual([{ week: 19, seasonType: 'POST' }])
  })

  it('reports a season without rows as no data', () => {
    expect(() => rows('passing', 2027)).toThrow(NoDataError)
  })
})

it('drops an ESPN id claimed by two players', () => {
  const ids = crosswalkReducer()
  ids.add({ gsis_id: '00-1', espn_id: '11', last_season: '2026' })
  ids.add({ gsis_id: '00-2', espn_id: '22', last_season: '2026' })
  ids.add({ gsis_id: '00-3', espn_id: '22', last_season: '2026' })
  ids.add({ gsis_id: '00-4', espn_id: '', last_season: '2026' })
  expect(ids.done()).toEqual({ '00-1': '11' })
})
