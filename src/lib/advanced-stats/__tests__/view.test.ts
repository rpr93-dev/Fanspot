import { describe, expect, it } from 'vitest'
import type { MetricDef, TeamRankingRow } from '../types'
import { defaultDir, formatStat, rankText, rankTone, rowByEspnAbbr, sortByValue, throughText, weekLabel } from '../view'

const metric = (m: Partial<MetricDef>): MetricDef =>
  ({ key: 'x', label: 'X', short: 'X', unit: 'number', decimals: 1, better: 'high', description: '', ...m })

describe('formatStat', () => {
  it('shows a dash for missing values and keeps a real zero', () => {
    expect(formatStat(null, metric({}))).toBe('–')
    expect(formatStat(undefined, metric({}), true)).toBe('–')
    expect(formatStat(0, metric({ unit: 'count', decimals: 0 }))).toBe('0')
  })
  it('signs differences, never a rounded zero', () => {
    expect(formatStat(0.4743, metric({ key: 'cpoe', unit: 'pct' }), true)).toBe('+0.5 pts')
    expect(formatStat(-52.6, metric({ key: 'ryoe', decimals: 0 }))).toBe('−53')
    expect(formatStat(-0.02, metric({ key: 'cpoe' }))).toBe('0.0')
  })
  it('adds units and thousands separators', () => {
    expect(formatStat(63.52, metric({ unit: 'pct' }), true)).toBe('63.5%')
    expect(formatStat(3167, metric({ unit: 'count', decimals: 0 }))).toBe('3,167')
  })
})

describe('ranks', () => {
  it('marks ties', () => {
    expect(rankText({ rank: 3, tied: true })).toBe('T-3')
    expect(rankText({ rank: 1, tied: false })).toBe('1')
    expect(rankText({ rank: null, tied: false })).toBeNull()
  })
  it('tones 1st as best on defense too, and never judges pace or descriptive metrics', () => {
    expect(rankTone(1, 32, metric({ better: 'low' }))).toBe(1)
    expect(rankTone(32, 32, metric({ better: 'low' }))).toBe(-1)
    expect(rankTone(1, 30, metric({ key: 'pace' }))).toBe(0)
    expect(rankTone(1, 30, metric({ better: null }))).toBe(0)
  })
})

describe('sortByValue', () => {
  const rows = [{ name: 'B', v: 2 }, { name: 'None', v: null }, { name: 'C', v: 5 }, { name: 'A', v: 2 }]
  const names = (dir: 'asc' | 'desc') => sortByValue(rows, (r) => r.v, dir).map((r) => r.name)
  it('keeps missing values last both ways and breaks ties by name', () => {
    expect(names('desc')).toEqual(['C', 'A', 'B', 'None'])
    expect(names('asc')).toEqual(['A', 'B', 'C', 'None'])
  })
  it('starts with the best end', () => {
    expect([defaultDir('high'), defaultDir('low'), defaultDir(null)]).toEqual(['desc', 'asc', 'desc'])
  })
})

it('names weeks and the period covered', () => {
  expect(weekLabel(15, 'REG', 2026)).toBe('Week 15')
  expect(weekLabel(22, 'POST', 2025)).toBe('Week 22 (Super Bowl)')
  expect(weekLabel(18, 'POST', 2016)).toBe('Week 18 (wild card)')
  expect(throughText({ seasonLabel: '2026-27', throughWeek: null, throughDate: '2026-12-21' })).toBe('2026-27 season, games through Dec 21, 2026')
})

it('finds teams by the ESPN abbreviation scoreboards use', () => {
  const rows = [{ teamId: 'was', abbreviation: 'WAS' }, { teamId: 'gsw', abbreviation: 'GSW' }, { teamId: 'ne', abbreviation: 'NE' }] as TeamRankingRow[]
  expect(rowByEspnAbbr(rows, 'WSH')?.teamId).toBe('was')
  expect(rowByEspnAbbr(rows, 'NE')?.teamId).toBe('ne')
  expect(rowByEspnAbbr(rows, 'XXX')).toBeUndefined()
})
