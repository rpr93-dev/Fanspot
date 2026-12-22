import { describe, expect, it } from 'vitest'
import { createCsvReader, num } from '../csv'

function parse(text: string, columns: string[], chunk = text.length) {
  const rows: Record<string, string>[] = []
  const csv = createCsvReader(columns, (r) => rows.push(r))
  for (let i = 0; i < text.length; i += chunk) csv.push(text.slice(i, i + chunk))
  csv.end()
  return rows
}

describe('createCsvReader', () => {
  const text = 'id,desc,epa\r\n1,"a ""quoted"", play\nover two lines",0.5\r\n2,plain,\r\n3,last,NA'

  it('gives the same rows whatever the chunk size', () => {
    const expected = [
      { desc: 'a "quoted", play\nover two lines', epa: '0.5' },
      { desc: 'plain', epa: '' },
      { desc: 'last', epa: 'NA' },
    ]
    for (const size of [1, 2, 7, 1000]) expect(parse(text, ['desc', 'epa'], size)).toEqual(expected)
  })

  it('fails loudly when the publisher renames a column or truncates the file', () => {
    expect(() => parse(text, ['success'])).toThrow('missing columns: success')
    expect(() => parse('a,b\n1,2\n3', ['a'])).toThrow('fields')
    expect(() => parse('a,b\n1,"2', ['a'])).toThrow()
  })
})

describe('num', () => {
  it('keeps a real zero apart from every spelling of missing', () => {
    expect(num('0')).toBe(0)
    expect(num('-1.5')).toBe(-1.5)
    for (const missing of ['', ' ', 'NA', 'NaN', 'Inf', undefined]) expect(num(missing)).toBeNull()
  })
})
