/**
 * Incremental CSV reader: feed it text chunks, it calls `onRow` with only the
 * requested columns. Work per `push` is bounded by the chunk size, so a large
 * file streamed through it never holds the event loop.
 */
export function createCsvReader<C extends string>(
  columns: readonly C[],
  onRow: (row: Record<C, string>) => void,
) {
  let rest = ''
  let slots: (C | null)[] | null = null

  function scan(text: string): number {
    let rowStart = 0
    let fieldStart = 0
    let quoted = false
    let fields: string[] | null = slots ? null : []
    let row: Record<string, string> = {}
    let col = 0
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      // An escaped quote ("") toggles twice, so this also survives those.
      if (c === 34) { quoted = !quoted; continue }
      if (quoted || (c !== 44 && c !== 10)) continue
      if (fields) fields.push(unquote(text.slice(fieldStart, i)))
      else if (slots![col]) row[slots![col]!] = unquote(text.slice(fieldStart, i))
      col++
      fieldStart = i + 1
      if (c !== 10) continue
      if (fields) {
        const header = fields
        const missing = columns.filter((name) => !header.includes(name))
        if (missing.length) throw new Error(`CSV is missing columns: ${missing.join(', ')}`)
        slots = header.map((name) => (columns.includes(name as C) ? (name as C) : null))
        fields = null
      } else if (col === slots!.length) {
        onRow(row as Record<C, string>)
      } else if (i > rowStart) {
        throw new Error(`CSV row has ${col} fields, expected ${slots!.length}`)
      }
      row = {}
      col = 0
      rowStart = i + 1
    }
    return rowStart
  }

  return {
    push(chunk: string) {
      const text = rest + chunk
      rest = text.slice(scan(text))
    },
    end() {
      if (rest.trim()) this.push('\n')
      if (rest.trim()) throw new Error('CSV ended inside a quoted field')
    },
  }
}

function unquote(raw: string): string {
  const s = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  return s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s
}

/** CSV cell → number, with every spelling of "missing" as null. */
export function num(cell: string | undefined): number | null {
  if (cell == null || cell.trim() === '') return null
  const n = Number(cell)
  return Number.isFinite(n) ? n : null
}
