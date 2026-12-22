import fs from 'fs/promises'
import path from 'path'

/**
 * Reduced third-party datasets, cached in memory and on disk.
 *
 * Unlike `cacheService` this survives restarts (a deploy must not re-download
 * play-by-play), revalidates with ETags, and serves the last good copy for as
 * long as the source is down. Callers only see `readDataset`.
 */

/** The source is healthy but has nothing for this request (e.g. season not started). */
export class NoDataError extends Error {}

/** The season has data, only this week does not: never a reason to show another season. */
export class NoWeekDataError extends NoDataError {}

export interface Loaded<T> {
  data: T
  etag: string | null
  updatedAt: string | null
}

export interface Dataset<T> {
  /** Unique, filename-safe. Bump its version suffix when the shape of `data` changes. */
  key: string
  ttlMs: number
  /** Returns null when the source is unchanged since `etag`. Must throw rather than return empty data. */
  load(etag: string | null): Promise<Loaded<T> | null>
}

export interface DatasetRead<T> {
  data: T
  updatedAt: string | null
  stale: boolean
}

type Entry = Loaded<unknown> & { checkedAt: number }

const RETRY_MS = 60_000
const NO_DATA_RETRY_MS = 10 * 60_000
/** Older than this, a request waits for the refresh instead of being served old data. */
const MAX_UNCHECKED_MS = 24 * 60 * 60_000
const MAX_IN_MEMORY = 40

const memory = new Map<string, Entry>()
const failures = new Map<string, { at: number; error: Error }>()
const inFlight = new Map<string, Promise<Entry>>()

function fileFor(key: string): string {
  const dir = process.env.ADVANCED_STATS_CACHE_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), '.cache', 'advanced-stats')
  return path.join(dir, `${key}.json`)
}

function remember(key: string, entry: Entry): void {
  memory.delete(key)
  memory.set(key, entry)
  if (memory.size > MAX_IN_MEMORY) memory.delete(memory.keys().next().value!)
}

async function fromDisk(key: string): Promise<Entry | null> {
  try {
    const entry = JSON.parse(await fs.readFile(fileFor(key), 'utf8')) as Entry
    return entry?.data != null && typeof entry.checkedAt === 'number' ? entry : null
  } catch {
    return null
  }
}

async function toDisk(key: string, json: string): Promise<void> {
  const file = fileFor(key)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(tmp, json)
    await fs.rename(tmp, file)
  } catch (err) {
    // Best effort: without a disk copy the next restart just downloads again.
    console.warn('[advanced-stats] cannot write cache file:', err instanceof Error ? err.message : err)
  }
}

function refresh<T>(ds: Dataset<T>, current: Entry | null): Promise<Entry> {
  const running = inFlight.get(ds.key)
  if (running) return running
  const run = (async () => {
    try {
      const loaded = await ds.load(current?.etag ?? null)
      if (!loaded && !current) throw new Error('source reported "unchanged" without a cached copy')
      // Round-tripping also drops references into the (large) parsed source text.
      const json = JSON.stringify({ ...(loaded ?? current!), checkedAt: Date.now() })
      const entry = JSON.parse(json) as Entry
      remember(ds.key, entry)
      failures.delete(ds.key)
      await toDisk(ds.key, json)
      return entry
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      failures.set(ds.key, { at: Date.now(), error })
      if (!(error instanceof NoDataError)) console.warn(`[advanced-stats] ${ds.key} refresh failed:`, error.message)
      throw error
    } finally {
      inFlight.delete(ds.key)
    }
  })()
  inFlight.set(ds.key, run)
  return run
}

/**
 * Fresh or last-good data. With `wait: false` it never waits for the source:
 * null means "nothing cached yet, loading in the background". Throws only when
 * there is no copy to serve.
 */
export async function readDataset<T>(ds: Dataset<T>, opts: { wait: false }): Promise<DatasetRead<T> | null>
export async function readDataset<T>(ds: Dataset<T>): Promise<DatasetRead<T>>
export async function readDataset<T>(ds: Dataset<T>, { wait = true } = {}): Promise<DatasetRead<T> | null> {
  let entry = memory.get(ds.key) ?? null
  if (!entry) {
    entry = await fromDisk(ds.key)
    if (entry) remember(ds.key, entry)
  }
  const read = (e: Entry, stale: boolean) => ({ data: e.data as T, updatedAt: e.updatedAt, stale })

  const age = entry ? Date.now() - entry.checkedAt : Infinity
  if (entry && age < ds.ttlMs) return read(entry, false)

  const failure = failures.get(ds.key)
  if (failure && Date.now() - failure.at < (failure.error instanceof NoDataError ? NO_DATA_RETRY_MS : RETRY_MS)) {
    if (entry) return read(entry, true)
    throw failure.error
  }

  const pending = refresh(ds, entry)
  if (!wait || (entry && age < MAX_UNCHECKED_MS)) {
    pending.catch(() => {}) // logged and remembered in refresh()
    return entry ? read(entry, failure != null) : null
  }
  try {
    return read(await pending, false)
  } catch (err) {
    if (entry) return read(entry, true)
    throw err
  }
}

/** Runs tasks one at a time, so heavy parses and rate-limited hosts are never hit in parallel. */
export function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task)
    tail = run.catch(() => {})
    return run
  }
}

/** Test helper: forget everything held in memory. */
export function resetDatasets(): void {
  memory.clear()
  failures.clear()
  inFlight.clear()
}
