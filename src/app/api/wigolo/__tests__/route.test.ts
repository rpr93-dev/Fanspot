import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({
  default: {},
  lookup: async (host: string) => [{ address: host === 'tailnet.example' ? '100.112.124.101' : '93.184.216.34', family: 4 }],
}))

const rss = (link: string) =>
  `<rss><channel><item><title>Report: Lakers deal done - ESPN</title><link>${link}</link><source>ESPN</source><description>x</description></item></channel></rss>`
const page = () => new Response('<html><body>secret page</body></html>', { headers: { 'content-type': 'text/html' } })
let link = ''
let redirects: Record<string, string> = {}
const fetched: string[] = []

beforeEach(() => {
  fetched.length = 0
  redirects = {}
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://news.google.com/rss')) return new Response(rss(link))
    fetched.push(url)
    const to = redirects[url]
    if (!to) return page()
    // The platform follows by itself unless told not to.
    if (init?.redirect !== 'manual') { fetched.push(to); return page() }
    return new Response(null, { status: 302, headers: { location: to } })
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function search() {
  const { GET } = await import('../route')
  return (await (await GET(new Request('http://x/api/wigolo?q=lakers&content=true'))).json()).results[0]
}

describe('/api/wigolo', () => {
  it('keeps the part of a headline before its colon', async () => {
    link = 'https://news.example/a'
    expect((await search()).title).toBe('Report: Lakers deal done')
  })

  it('follows a redirect to a public page', async () => {
    link = 'https://news.example/a'
    redirects = { 'https://news.example/a': '/b' }
    expect((await search()).content).toContain('secret page')
    expect(fetched).toEqual(['https://news.example/a', 'https://news.example/b'])
  })

  it.each(['http://127.0.0.1:3010/x', 'http://169.254.169.254/', 'http://tailnet.example/', 'http://[::1]/'])(
    'never follows a redirect to %s', async (inside) => {
      link = 'https://news.example/a'
      redirects = { 'https://news.example/a': inside }
      expect((await search()).content).toBeUndefined()
      expect(fetched).toEqual(['https://news.example/a'])
    })

  it('gives up on a redirect loop', async () => {
    link = 'https://news.example/a'
    redirects = { 'https://news.example/a': 'https://news.example/a' }
    expect((await search()).content).toBeUndefined()
    expect(fetched.length).toBeLessThan(10)
  })
})
