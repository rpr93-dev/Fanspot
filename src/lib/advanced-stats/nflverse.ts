import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { createGunzip } from 'zlib'
import { createCsvReader } from './csv'
import { NoDataError, type Dataset, type Loaded } from './dataset'

const RELEASES = 'https://github.com/nflverse/nflverse-data/releases/download/'

export const nflverseUrl = (file: string) => RELEASES + file

/** nflverse republishes a few times a day in season; an unchanged file costs one 304. */
export const NFLVERSE_TTL_MS = 3 * 60 * 60_000

/**
 * A dataset built by streaming one nflverse CSV through a reducer. The file is
 * never held in memory: rows go to `add` as they are decompressed.
 */
export function nflverseDataset<C extends string, T>(opts: {
  key: string
  file: string
  columns: readonly C[]
  timeoutMs?: number
  /** Fresh reducer per load; `done` throws NoDataError when nothing matched. */
  reducer: () => { add: (row: Record<C, string>) => void; done: () => T }
}): Dataset<T> {
  return {
    key: opts.key,
    ttlMs: NFLVERSE_TTL_MS,
    async load(etag): Promise<Loaded<T> | null> {
      const res = await fetch(nflverseUrl(opts.file), {
        headers: etag ? { 'If-None-Match': etag } : {},
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
        cache: 'no-store',
      })
      if (res.status === 304) return null
      if (res.status === 404) throw new NoDataError(`${opts.file} is not published`)
      if (!res.ok || !res.body) throw new Error(`${opts.file}: HTTP ${res.status}`)

      const { add, done } = opts.reducer()
      const csv = createCsvReader(opts.columns, add)
      const consume = async (source: AsyncIterable<Buffer>) => {
        const decoder = new TextDecoder()
        for await (const chunk of source) csv.push(decoder.decode(chunk, { stream: true }))
        csv.push(decoder.decode())
        csv.end()
      }
      const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0])
      if (opts.file.endsWith('.gz')) await pipeline(body, createGunzip(), consume)
      else await pipeline(body, consume)

      const modified = Date.parse(res.headers.get('last-modified') ?? '')
      return {
        data: done(),
        etag: res.headers.get('etag'),
        updatedAt: Number.isFinite(modified) ? new Date(modified).toISOString() : null,
      }
    },
  }
}
