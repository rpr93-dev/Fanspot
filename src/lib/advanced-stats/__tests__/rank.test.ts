import { describe, expect, it } from 'vitest'
import { rankValues } from '../rank'

const ranks = (values: (number | null)[], better: 'high' | 'low') => rankValues(values, better).map((r) => r.rank)

describe('rankValues', () => {
  it('ranks in the direction the metric asks for', () => {
    expect(ranks([10, 30, 20], 'high')).toEqual([3, 1, 2])
    expect(ranks([10, 30, 20], 'low')).toEqual([1, 3, 2])
  })

  it('shares a rank between ties and skips the next one', () => {
    expect(rankValues([5, 7, 7, 9], 'low')).toEqual([
      { value: 5, rank: 1, tied: false },
      { value: 7, rank: 2, tied: true },
      { value: 7, rank: 2, tied: true },
      { value: 9, rank: 4, tied: false },
    ])
    // 0.1 + 0.2 and 0.3 differ only by floating-point noise.
    expect(ranks([0.1 + 0.2, 0.3], 'high')).toEqual([1, 1])
  })

  it('leaves missing values unranked and out of the count', () => {
    expect(ranks([null, 1, 2], 'low')).toEqual([null, 1, 2])
  })
})
