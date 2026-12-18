import { describe, it, expect } from 'vitest'
import { parseGamePreview, fairChances } from '@/lib/gamePreview'

const sum = {
  header: { competitions: [{ competitors: [
    { homeAway: 'home', team: { id: '30', abbreviation: 'CHA' } },
    { homeAway: 'away', team: { id: '25', abbreviation: 'OKC' } },
  ] }] },
  injuries: [{ team: { id: '30' }, injuries: [{ status: 'Out', details: { type: 'Calf' }, athlete: { id: '1', displayName: 'Coby White', headshot: { href: 'h.png' } } }] }],
  leaders: [{ team: { id: '25' }, leaders: [
    { displayName: 'Points', leaders: [{ displayValue: '31.2', mainStat: { label: 'PPG' }, athlete: { id: '2', displayName: 'Shai Gilgeous-Alexander' } }] },
    { displayName: 'Assists', leaders: [] },
  ] }],
  lastFiveGames: [{ team: { id: '25' }, events: [{ gameResult: 'W', opponent: { abbreviation: 'NO' }, atVs: '@', score: '129-123', gameDate: '2026-12-02T01:00Z' }] }],
  pickcenter: [{ provider: { name: 'DraftKings' }, details: 'OKC -4.5', overUnder: 212.5, awayTeamOdds: { moneyLine: -172 }, homeTeamOdds: { moneyLine: 145 } }],
  news: { articles: [
    { headline: 'League story', links: { web: { href: 'a' } }, categories: [{ type: 'team', teamId: 20 }] },
    { headline: 'Thunder story', links: { web: { href: 'b' } }, categories: [{ type: 'team', teamId: 25 }] },
  ] },
}

describe('parseGamePreview', () => {
  const p = parseGamePreview(sum)
  it('maps injuries, leaders and form to the right team', () => {
    const cha = p.teams.find((t) => t.abbr === 'CHA')!
    const okc = p.teams.find((t) => t.abbr === 'OKC')!
    expect(cha.injuries).toEqual([{ id: '1', name: 'Coby White', headshot: 'h.png', status: 'Out', detail: 'Calf' }])
    expect(okc.leaders).toHaveLength(1) // empty category dropped, never invented
    expect(okc.leaders[0]).toMatchObject({ name: 'Shai Gilgeous-Alexander', value: '31.2', label: 'PPG', headshot: null })
    expect(okc.form[0]).toMatchObject({ result: 'W', opponent: 'NO', score: '129-123' })
  })
  it('puts stories about either team first', () => {
    expect(p.news.map((n) => n.headline)).toEqual(['Thunder story', 'League story'])
  })
  it('reads the book line', () => {
    expect(p.odds).toMatchObject({ provider: 'DraftKings', awayMoneyline: -172, homeMoneyline: 145, overUnder: 212.5 })
  })
  it('survives an empty summary', () => {
    expect(parseGamePreview({})).toEqual({ teams: [], odds: null, seriesSummary: null, news: [] })
  })
})

describe('fairChances', () => {
  it('removes the margin', () => {
    const c = fairChances(-172, 145)!
    expect(c.away + c.home).toBeCloseTo(1)
    expect(c.away).toBeGreaterThan(0.6)
  })
  it('returns null without both prices', () => {
    expect(fairChances(null, 120)).toBeNull()
  })
})
