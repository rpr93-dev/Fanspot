import { describe, it, expect, vi, afterEach } from 'vitest'
import { GET } from '../route'

/** Stat names, categories and values as ESPN's core API sent them on 2026-12-21. */
const cat = (name: string, stats: Record<string, string>) => ({
  name,
  stats: Object.entries(stats).map(([n, displayValue]) => ({ name: n, displayValue })),
})
const CORE = 'http://sports.core.api.espn.com/v2/sports'

function mockEspn(position: string, season: unknown[], past: Record<string, unknown[]> = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input)
    const total = /\/seasons\/(\d+)\/types\/(\d)\/athletes\/\d+\/statistics\/0/.exec(url)
    const body = total
      ? past[`${total[1]}:${total[2]}`] && { splits: { categories: past[`${total[1]}:${total[2]}`] } }
      : url.includes('/statistics?') ? { splits: { categories: season } }
        : url.includes('/statisticslog') ? {
            // The log points at the playoffs (type 3) whenever there was a playoff run.
            entries: [...new Set(Object.keys(past).map((k) => k.split(':')[0]))].map((y) => {
              const type = past[`${y}:3`] ? 3 : 2
              return {
                season: { $ref: `${CORE}/x/leagues/y/seasons/${y}?lang=en` },
                statistics: [{ type: 'total', statistics: { $ref: `${CORE}/x/leagues/y/seasons/${y}/types/${type}/athletes/1/statistics/0?lang=en` } }],
              }
            }),
          }
          : { displayName: 'Player', position: { abbreviation: position }, statisticslog: { $ref: `${CORE}/statisticslog` } }
    return body ? new Response(JSON.stringify(body)) : new Response('{}', { status: 404 })
  }))
}

let id = 1000
async function player(sport: string) {
  // A fresh id per call: the route caches by athlete.
  return (await GET(new Request(`http://x/api/player?sport=${sport}&id=${id++}`))).json()
}
const lead = (json: any) => Object.fromEntries(json.headline.keys.map((k: any) => [k.key, k.value]))

afterEach(() => vi.unstubAllGlobals())

describe('player headline stats', () => {
  it('leads a quarterback with passing yards and touchdowns, without ESPN\'s broken ratings', async () => {
    mockEspn('QB', [cat('passing', {
      avgGain: '7.3', completionPct: '65.2', completions: '289', ESPNQBRating: '4881.0', interceptions: '8',
      passingAttempts: '443', passingTouchdowns: '24', passingYards: '3,441', QBRating: '99.3',
    })])
    const json = await player('NFL')
    expect(lead(json)).toMatchObject({ passingYards: '3,441', passingTouchdowns: '24', QBRating: '99.3' })
    const shown = json.season.categories.flatMap((c: any) => c.stats.map((s: any) => s.key))
    expect(shown).not.toContain('ESPNQBRating')
    expect(shown).not.toContain('avgGain')
  })

  it('reads an NBA guard as a guard, not a goalie', async () => {
    mockEspn('G', [
      cat('defensive', { blocks: '3', steals: '12', avgBlocks: '0.2', avgSteals: '0.8' }),
      cat('general', { avgRebounds: '3.6' }),
      cat('offensive', { avgPoints: '28.9', avgAssists: '4.1' }),
    ])
    const json = await player('NBA')
    expect(json.headline.keys[0]).toMatchObject({ key: 'avgPoints', value: '28.9' })
    expect(json.season.categories.map((c: any) => c.name)).toEqual(['offensive', 'general', 'defensive'])
  })

  it("gives a defender his own sacks and interceptions, not the passing category's", async () => {
    mockEspn('S', [
      cat('general', { gamesPlayed: '10', fumblesForced: '1' }),
      cat('passing', { interceptions: '0', sacks: '0', totalTouchdowns: '1' }),
      cat('defensive', { sacks: '1', soloTackles: '25', assistTackles: '31', passesDefended: '3' }),
      cat('defensiveInterceptions', { interceptions: '2' }),
    ])
    expect(lead(await player('NFL'))).toEqual({
      soloTackles: '25', assistTackles: '31', interceptions: '2', passesDefended: '3', fumblesForced: '1',
    })
  })

  it('covers kickers, goalies, pitchers and catchers', async () => {
    mockEspn('PK', [cat('kicking', { fieldGoalsMade: '15', fieldGoalAttempts: '23' })])
    expect(lead(await player('NFL'))).toMatchObject({ fieldGoalsMade: '15', fieldGoalAttempts: '23' })
    mockEspn('G', [
      cat('defensive', { avgGoalsAgainst: '2.46', savePct: '.910', shutouts: '2' }),
      cat('general', { wins: '8' }),
      cat('rpi', { wins: '8.0' }),
    ])
    expect(lead(await player('NHL'))).toMatchObject({ wins: '8', savePct: '.910', avgGoalsAgainst: '2.46' })
    mockEspn('SP', [cat('batting', { strikeouts: '1' }), cat('pitching', { ERA: '3.53', strikeouts: '98' })])
    expect(lead(await player('MLB'))).toMatchObject({ ERA: '3.53', strikeouts: '98' })
    mockEspn('C', [cat('batting', { avg: '.179', homeRuns: '0', hits: '5' })])
    expect(lead(await player('MLB'))).toMatchObject({ avg: '.179', homeRuns: '0' })
  })

  it('falls back to games played for a lineman', async () => {
    mockEspn('OT', [cat('general', { fumbles: '0', gamesPlayed: '13' }), cat('passing', { teamGamesPlayed: '13' })])
    expect(lead(await player('NFL'))).toEqual({ gamesPlayed: '13' })
  })
})

describe('player past seasons', () => {
  it('shows the regular season even when the log points at the playoffs', async () => {
    mockEspn('C', [cat('offensive', { points: '68' })], {
      '2026:3': [cat('offensive', { goals: '3', points: '10' })],
      '2026:2': [cat('offensive', { goals: '35', points: '97' })],
      '2025:3': [cat('offensive', { goals: '11', points: '33' })],
      '2025:2': [cat('offensive', { goals: '52', points: '106' })],
    })
    const json = await player('NHL')
    expect(json.pastSeasons.map((p: any) => [p.season, p.summary.points])).toEqual([[2026, '97'], [2025, '106']])
    expect(json.careerSums.sums).toMatchObject({ goals: '87', points: '203' })
  })
})
