import { espnFetch } from '@/lib/espn-fetch'

/**
 * One game's raw ESPN summary, shared by the box-score, plays and live-stats
 * routes. An open live tab asks for all of it every 15 s, so tabs watching the
 * same game share one upstream call per HOLD_MS. The hold is shorter than the
 * poll: a page never sees data more than that much older than ESPN's.
 *
 * Kept out of cacheService on purpose. A summary is up to 700 KB of JSON, and
 * that cache would hold 500 of them.
 */
const HOLD_MS = 8_000

const held = new Map<string, { at: number; summary: Promise<any | null> }>()

/** Null when ESPN has no such event. Throws when ESPN fails. `fresh` skips a held copy. */
export function fetchGameSummary(espnPath: string, eventId: string, fresh = false): Promise<any | null> {
  const now = Date.now()
  for (const [k, v] of held) if (now - v.at >= HOLD_MS) held.delete(k)
  const key = `${espnPath}:${eventId}`
  const hit = held.get(key)
  if (hit && !fresh) return hit.summary
  const summary = (async () => {
    const res = await espnFetch(
      `https://site.api.espn.com/apis/site/v2/sports/${espnPath}/summary?event=${encodeURIComponent(eventId)}`,
      { signal: AbortSignal.timeout(15_000) },
    )
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`ESPN summary error ${res.status}`)
    return res.json()
  })()
  held.set(key, { at: now, summary })
  // A failure is never held: the next request tries again.
  summary.catch(() => { if (held.get(key)?.summary === summary) held.delete(key) })
  return summary
}
