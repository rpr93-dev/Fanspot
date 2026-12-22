import { lookup } from 'node:dns/promises'
import { NextResponse } from 'next/server'
import { XMLParser } from 'fast-xml-parser'
import { invalidParam } from '@/lib/api-validation'
import { checkRateLimit } from '@/lib/rate-limit'

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
})

interface WigoloArticle {
  title: string
  url: string
  snippet: string
  source: string
  content?: string
}

function extractArticleUrl(item: any): string {
  if (item.link && !item.link.includes('news.google.com')) return item.link
  const desc = item.description ?? ''
  const hrefMatch = desc.match(/href="([^"]+)"/)
  if (hrefMatch) return hrefMatch[1].replace(/&amp;/g, '&')
  return item.link ?? '#'
}

function extractSnippet(item: any): string {
  const desc = item.description ?? ''
  const cleaned = desc.replace(/<[^>]+>/g, '').trim()
  return cleaned.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()
}

function getSourceName(item: any): string {
  if (typeof item.source === 'string') return item.source.trim()
  if (item.source?.['#text']) return item.source['#text'].trim()
  return 'Web'
}

function cleanTitle(rawTitle: string | undefined, source: string): string {
  if (!rawTitle) return ''
  let title = rawTitle.trim()
  if (source && source !== 'Web') {
    const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    title = title.replace(new RegExp(`\\s*[-–—]\\s*${escaped}\\.?$`), '')
  }
  return title.replace(/\s+/g, ' ').trim()
}

async function fetchGoogleNews(query: string): Promise<WigoloArticle[]> {
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) return []
    const xml = await res.text()
    const data = parser.parse(xml)
    const items = data?.rss?.channel?.item ?? []
    // A feed with one story parses to an object, not an array.
    return [items].flat().slice(0, 8).map((item: any) => {
      const source = getSourceName(item)
      const title = cleanTitle(item.title, source)
      const snippet = extractSnippet(item)
      return {
        title,
        url: extractArticleUrl(item),
        snippet: snippet === title ? '' : snippet,
        source,
      }
    })
  } catch {
    return []
  }
}

const MAX_CONTENT_BYTES = 512 * 1024

async function readCapped(res: Response): Promise<string | null> {
  const lenHeader = res.headers.get('content-length')
  if (lenHeader && Number(lenHeader) > MAX_CONTENT_BYTES) return null
  const reader = res.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.length
      if (total > MAX_CONTENT_BYTES) return null
      chunks.push(value)
    }
  } catch {
    return null
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(
    chunks.reduce((acc, c) => {
      const merged = new Uint8Array(acc.length + c.length)
      merged.set(acc)
      merged.set(c, acc.length)
      return merged
    }, new Uint8Array(0)),
  )
}

function isPrivateIp(ip: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip)
  if (v4) {
    const [, a, b] = v4.map(Number)
    return (
      a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT, which Tailscale uses
      (a === 198 && (b === 18 || b === 19)) || a >= 224
    )
  }
  const low = ip.toLowerCase()
  return low === '::1' || low === '::' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('::ffff:')
}

/**
 * Article URLs come from Google News RSS, which anyone can poison — never
 * fetch a URL that resolves to loopback / link-local / private space, and check
 * every redirect too, or one could turn this route into an SSRF probe of the internal network.
 */
async function isSafeArticleUrl(raw: string): Promise<boolean> {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '') // [::1] -> ::1
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) return false
  if (isPrivateIp(host)) return false
  try {
    const records = await lookup(host, { all: true })
    if (records.some((r) => isPrivateIp(r.address))) return false
  } catch {
    return false
  }
  return true
}

const MAX_REDIRECTS = 5

/**
 * fetch() that checks every hop, not just the first URL. Null when a hop is
 * unsafe or there are too many.
 * shortcut: the name is resolved again by fetch, so a DNS answer that changes in
 * between gets through; pin the checked address if these links ever stop coming
 * from Google News.
 */
async function fetchArticle(raw: string): Promise<Response | null> {
  const signal = AbortSignal.timeout(8000)
  let url = raw
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await isSafeArticleUrl(url))) return null
    const res = await fetch(url, {
      signal,
      redirect: 'manual',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Fanspot/1.0)' },
    })
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!next) return res
    await res.body?.cancel()
    url = new URL(next, url).href
  }
  return null
}

async function enrichWithContent(articles: WigoloArticle[], maxContent: number): Promise<WigoloArticle[]> {
  const enriched = await Promise.all(
    articles.slice(0, maxContent).map(async (a) => {
      if (a.url && a.url !== '#') {
        try {
          const res = await fetchArticle(a.url)
          if (!res?.ok) return a
          const contentType = res.headers.get('content-type') ?? ''
          if (!contentType.toLowerCase().includes('text/html')) return a
          const html = await readCapped(res)
          if (html == null) return a
          const text = html
            .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
            .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
            .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
            .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&nbsp;/g, ' ')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/\s+/g, ' ')
            .trim()
          return { ...a, content: text.slice(0, 2000) }
        } catch {}
      }
      return a
    }),
  )
  return enriched
}

const MAX_QUERY_LEN = 120

export async function GET(request: Request) {
  // content=true fans out to third-party article fetches — rate-limit it
  // like the other expensive external-fetch routes.
  const limited = checkRateLimit(request, 'wigolo')
  if (limited) return limited

  const { searchParams } = new URL(request.url)
  const q = searchParams.get('q')
  const sport = searchParams.get('sport') ?? ''
  const fetchContent = searchParams.get('content') === 'true'

  if (!q) {
    return NextResponse.json({ error: 'Missing q parameter' }, { status: 400 })
  }
  if (q.length > MAX_QUERY_LEN) {
    return invalidParam(`q must be at most ${MAX_QUERY_LEN} characters`)
  }

  const queries = [
    `${q} ${sport}`,
    q,
  ]

  let allArticles: WigoloArticle[] = []
  for (const query of queries) {
    const results = await fetchGoogleNews(query)
    allArticles.push(...results)
  }

  const seen = new Set<string>()
  const deduped = allArticles.filter((a) => {
    const key = a.url || a.title
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 6)

  const results = fetchContent
    ? await enrichWithContent(deduped, 3)
    : deduped

  return NextResponse.json(
    { results, total: results.length },
    {
      headers: {
        'Cache-Control': 'public, s-maxage=180, stale-while-revalidate=300',
      },
    },
  )
}
