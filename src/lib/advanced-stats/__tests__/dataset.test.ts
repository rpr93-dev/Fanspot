import { mkdtemp, readdir, rm } from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoDataError, readDataset, resetDatasets, type Dataset, type Loaded } from '../dataset'

const MINUTE = 60_000
let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'advanced-stats-'))
  process.env.ADVANCED_STATS_CACHE_DIR = dir
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T12:00:00Z') })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  resetDatasets()
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete process.env.ADVANCED_STATS_CACHE_DIR
  await rm(dir, { recursive: true, force: true })
})

const loaded = (n: number): Loaded<number[]> => ({ data: [n], etag: `"${n}"`, updatedAt: '2026-12-21T10:00:00.000Z' })
function dataset(load: Dataset<number[]>['load']) {
  const mock = vi.fn(load)
  return { ds: { key: 'numbers', ttlMs: 10 * MINUTE, load: mock }, load: mock }
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

describe('readDataset', () => {
  it('loads once for simultaneous readers and then serves from cache', async () => {
    const { ds, load } = dataset(async () => loaded(1))
    const reads = await Promise.all([readDataset(ds), readDataset(ds), readDataset(ds)])
    expect(reads.map((r) => r.data)).toEqual([[1], [1], [1]])
    await readDataset(ds)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('survives a restart without downloading again', async () => {
    const { ds, load } = dataset(async () => loaded(1))
    await readDataset(ds)
    resetDatasets()
    expect((await readDataset(ds)).data).toEqual([1])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('revalidates with the etag and keeps the data when it is unchanged', async () => {
    const { ds, load } = dataset(async (etag) => (etag ? null : loaded(1)))
    await readDataset(ds)
    later(11 * MINUTE)
    await readDataset(ds)
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    expect(load).toHaveBeenLastCalledWith('"1"')
    expect(await readDataset(ds)).toMatchObject({ data: [1], stale: false })
  })

  it('keeps serving the last good copy, marked stale, while the source is down', async () => {
    let up = true
    const { ds, load } = dataset(async () => { if (!up) throw new Error('HTTP 503'); return loaded(1) })
    await readDataset(ds)
    up = false
    later(3 * 24 * 60 * MINUTE)
    expect(await readDataset(ds)).toMatchObject({ data: [1], stale: true })
    // Straight after a failure the source is left alone.
    await readDataset(ds)
    expect(load).toHaveBeenCalledTimes(2)
    up = true
    later(2 * MINUTE)
    expect(await readDataset(ds)).toMatchObject({ data: [1], stale: false })
  })

  it('never stores a failed or empty load', async () => {
    const { ds } = dataset(async () => { throw new NoDataError('season not started') })
    await expect(readDataset(ds)).rejects.toThrow(NoDataError)
    expect(await readdir(dir)).toEqual([])
  })

  it('does not wait for the source with wait: false', async () => {
    let finish = (_: Loaded<number[]>) => {}
    const { ds } = dataset(() => new Promise((resolve) => { finish = resolve }))
    expect(await readDataset(ds, { wait: false })).toBeNull()
    finish(loaded(1))
    await vi.waitFor(async () => expect((await readDataset(ds, { wait: false }))?.data).toEqual([1]))
  })
})
