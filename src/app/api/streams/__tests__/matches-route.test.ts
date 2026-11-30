import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { NEGATIVE_TTL_MS } from '@/lib/cache/cacheService'

/**
 * Regression: StreamFree adds a game to its directory right around kickoff.
 * If the first lookup lands a moment too early, the empty listing must not be
 * pinned for the full five-minute TTL — otherwise a page (or a reload) keeps
 * saying "No stream listed" while the feed is actually live.
 */

const LISTING = {
  stream_key: 'denver-broncos-vs-pittsburgh-steelers',
  name: 'Denver Broncos vs Pittsburgh Steelers',
  category: 'football',
  league: 'NFL',
  match_timestamp: 1795809600,
  iframe: 'https://strmfree.st/embed/football/denver-broncos-vs-pittsburgh-steelers1080p',
  additional_sources: [],
  team1: { name: 'Denver Broncos' },
  team2: { name: 'Pittsburgh Steelers' },
}

const url = 'http://localhost/api/streams/matches?sport=nhl&scope=all'

function upstream(streams: unknown[]) {
  return Promise.resolve(
    new Response(JSON.stringify({ count: streams.length, streams }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  )
}

describe('GET /api/streams/matches empty-listing caching', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('re-fetches an empty listing after the negative TTL instead of five minutes', async () => {
    let streams: unknown[] = []
    const fetchMock = vi.fn(() => upstream(streams))
    vi.stubGlobal('fetch', fetchMock)

    const { GET } = await import('@/app/api/streams/matches/route')

    const first = await (await GET(new NextRequest(url))).json()
    expect(first.matches).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // The game is added upstream a few seconds later.
    streams = [LISTING]

    // Still inside the 15s negative window: the empty result is reused.
    vi.advanceTimersByTime(NEGATIVE_TTL_MS - 1_000)
    const cached = await (await GET(new NextRequest(url))).json()
    expect(cached.matches).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Past the negative window (far inside the 5-minute listing TTL): retry.
    vi.advanceTimersByTime(2_000)
    const refreshed = await (await GET(new NextRequest(url))).json()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(refreshed.matches).toHaveLength(1)
    expect(refreshed.matches[0].title).toBe('Denver Broncos vs Pittsburgh Steelers')

    // A real listing stays cached for the normal window.
    vi.advanceTimersByTime(60_000)
    await (await GET(new NextRequest(url))).json()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
