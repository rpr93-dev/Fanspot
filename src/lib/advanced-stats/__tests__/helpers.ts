import { readFileSync } from 'fs'
import path from 'path'
import { createCsvReader } from '../csv'

export const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')

/** Runs a fixture file through a reducer in small chunks, as a download would arrive. */
export function reduceCsv<C extends string, T>(
  file: string, columns: readonly C[], reducer: { add: (row: Record<C, string>) => void; done: () => T },
): T {
  const text = fixture(file)
  const csv = createCsvReader(columns, reducer.add)
  for (let i = 0; i < text.length; i += 997) csv.push(text.slice(i, i + 997))
  csv.end()
  return reducer.done()
}
