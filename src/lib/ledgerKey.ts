/**
 * Leagues share city codes and dates, so NHL and MLB ledger keys end in the
 * sport; NFL and NBA keys never do. Mirrors KEYED_SPORTS in
 * prop-model/propmodel/ledger.py, which explains it.
 */
const KEYED_SPORTS: Record<string, string[]> = {
  NHL: ['saves', 'shots', 'goals'],
  MLB: ['hits', 'total_bases', 'home_runs', 'rbis', 'strikeouts'],
}

/** The sport to name in a ledger request, or undefined when the key omits it. */
export function ledgerSport(sport: unknown): string | undefined {
  const up = String(sport ?? '').toUpperCase()
  return up in KEYED_SPORTS ? up : undefined
}

/** One game's record, also when it was stored before keys carried the sport. */
export function findLedgerGame(games: Record<string, any>, key: string, sport?: string): any | null {
  if (!sport) return games[key] ?? null
  const own = games[`${key}|${sport}`]
  if (own) return own
  const old = games[key]
  const rows = [...(old?.pre?.rows ?? []), ...(old?.lines ?? []).flatMap((s: any) => s?.lines ?? [])]
  return rows.some((r: any) => KEYED_SPORTS[sport].includes(r?.stat)) ? old : null
}
