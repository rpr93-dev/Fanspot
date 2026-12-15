import { describe, it, expect } from 'vitest'
import { dkDiskCacheArgs, dkDiskCacheMode, dkMemoryCacheAllowed } from '../dkPropsCache'

describe('dk-props cache policy', () => {
  it('NFL never reads or writes the disk cache, fresh or not (unchanged NFL captures + pre snapshots)', () => {
    for (const sport of ['NFL', 'nfl']) {
      expect(dkDiskCacheMode(sport, false)).toBe('off')
      expect(dkDiskCacheMode(sport, true)).toBe('off')
    }
    expect(dkDiskCacheArgs('off')).toEqual(['--no-cache'])
  })

  it('fresh (banked) requests are live pulls that skip the in-process cache', () => {
    for (const sport of ['nba', 'NHL', 'mlb']) expect(dkDiskCacheMode(sport, true)).toBe('refresh')
    expect(dkDiskCacheArgs('refresh')).toEqual(['--refresh'])
    expect(dkMemoryCacheAllowed(true)).toBe(false)
  })

  it('panel views of NBA/NHL/MLB may use both caches', () => {
    expect(dkDiskCacheMode('nba', false)).toBe('use')
    expect(dkDiskCacheArgs('use')).toEqual([])
    expect(dkMemoryCacheAllowed(false)).toBe(true)
  })
})
