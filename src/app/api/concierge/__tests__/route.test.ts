import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Prompts the model was sent. Every answer repeats which one it was. */
const prompts: string[] = []
let articles: { title: string; snippet: string }[] = []

beforeEach(() => {
  vi.resetModules()
  prompts.length = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/chat')) {
      prompts.push(JSON.parse(String(init?.body)).messages[1].content)
      return Response.json({ message: { content: `Recap ${prompts.length}` } })
    }
    if (url.includes('/api/news-search')) return Response.json({ articles })
    return new Response('{}', { status: 404 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function ask(over: Record<string, unknown>) {
  const { POST } = await import('../route')
  const res = await POST(new Request('http://x/api/concierge', {
    method: 'POST',
    body: JSON.stringify({ sport: 'NBA', teamId: 'lal', teamAbbreviation: 'LAL', ...over }),
  }))
  return res.json()
}

describe('AI-nalyst', () => {
  it('writes a recap per game, and reuses it only for that game', async () => {
    const recap = (eventId: string) => ask({ pageType: 'past-game', focusAreas: ['Points'], eventId })
    expect((await recap('1')).content).toBe('Recap 1')
    expect((await recap('2')).content).toBe('Recap 2')
    expect(await recap('1')).toEqual({ content: 'Recap 1', fromCache: true })
  })

  it.each([['team', 'Injuries'], ['next-game', 'Injury Report']])('%s page: injury news reaches the prompt', async (pageType, area) => {
    articles = [
      { title: 'Lakers first in the West', snippet: '' },
      { title: 'Lakers update', snippet: 'LeBron James is questionable tonight' },
    ]
    await ask({ pageType, focusAreas: [area] })
    expect(prompts[0]).toContain('questionable tonight')
    expect(prompts[0]).not.toContain('UNAVAILABLE')
    expect(prompts[0]).not.toContain('first in the West')
  })
})
