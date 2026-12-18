/**
 * 2026 F1 grid: driver number, team and official team colour from OpenF1
 * (/v1/drivers, latest session, pulled 2026-12-18), with the official
 * formula1.com driver portrait committed to public/drivers/f1/<code>.png
 * (same convention as the constructor logos in public/logos/f1). Paths are
 * relative to the app; wrap them with withBasePath before rendering.
 * A driver missing here (or with photo: null) falls back to initials; Lindblad
 * and Hirakawa only have formula1.com's placeholder silhouette, so they have none.
 */
export interface F1DriverInfo {
  number: number
  firstName: string
  lastName: string
  team: string
  colour: string
  photo: string | null
}

export const F1_DRIVERS: Record<string, F1DriverInfo> = {
  NOR: { number: 1, firstName: "Lando", lastName: "Norris", team: "McLaren", colour: '#F47600', photo: `/drivers/f1/nor.png` },
  VER: { number: 3, firstName: "Max", lastName: "Verstappen", team: "Red Bull Racing", colour: '#4781D7', photo: `/drivers/f1/ver.png` },
  BOR: { number: 5, firstName: "Gabriel", lastName: "Bortoleto", team: "Audi", colour: '#F50537', photo: `/drivers/f1/bor.png` },
  HAD: { number: 6, firstName: "Isack", lastName: "Hadjar", team: "Red Bull Racing", colour: '#4781D7', photo: `/drivers/f1/had.png` },
  GAS: { number: 10, firstName: "Pierre", lastName: "Gasly", team: "Alpine", colour: '#00A1E8', photo: `/drivers/f1/gas.png` },
  PER: { number: 11, firstName: "Sergio", lastName: "Perez", team: "Cadillac", colour: '#909090', photo: `/drivers/f1/per.png` },
  ANT: { number: 12, firstName: "Kimi", lastName: "Antonelli", team: "Mercedes", colour: '#00D7B6', photo: `/drivers/f1/ant.png` },
  ALO: { number: 14, firstName: "Fernando", lastName: "Alonso", team: "Aston Martin", colour: '#229971', photo: `/drivers/f1/alo.png` },
  LEC: { number: 16, firstName: "Charles", lastName: "Leclerc", team: "Ferrari", colour: '#ED1131', photo: `/drivers/f1/lec.png` },
  STR: { number: 18, firstName: "Lance", lastName: "Stroll", team: "Aston Martin", colour: '#229971', photo: `/drivers/f1/str.png` },
  ALB: { number: 23, firstName: "Alexander", lastName: "Albon", team: "Williams", colour: '#1868DB', photo: `/drivers/f1/alb.png` },
  HUL: { number: 27, firstName: "Nico", lastName: "Hulkenberg", team: "Audi", colour: '#F50537', photo: `/drivers/f1/hul.png` },
  LAW: { number: 30, firstName: "Liam", lastName: "Lawson", team: "Racing Bulls", colour: '#6C98FF', photo: `/drivers/f1/law.png` },
  LIN: { number: 41, firstName: "Arvid", lastName: "Lindblad", team: "Racing Bulls", colour: '#6C98FF', photo: null },
  COL: { number: 43, firstName: "Franco", lastName: "Colapinto", team: "Alpine", colour: '#00A1E8', photo: `/drivers/f1/col.png` },
  HAM: { number: 44, firstName: "Lewis", lastName: "Hamilton", team: "Ferrari", colour: '#ED1131', photo: `/drivers/f1/ham.png` },
  CAM: { number: 51, firstName: "Rafael", lastName: "Camara", team: "Haas F1 Team", colour: '#9C9FA2', photo: null },
  SAI: { number: 55, firstName: "Carlos", lastName: "Sainz", team: "Williams", colour: '#1868DB', photo: `/drivers/f1/sai.png` },
  RUS: { number: 63, firstName: "George", lastName: "Russell", team: "Mercedes", colour: '#00D7B6', photo: `/drivers/f1/rus.png` },
  BOT: { number: 77, firstName: "Valtteri", lastName: "Bottas", team: "Cadillac", colour: '#909090', photo: `/drivers/f1/bot.png` },
  PIA: { number: 81, firstName: "Oscar", lastName: "Piastri", team: "McLaren", colour: '#F47600', photo: `/drivers/f1/pia.png` },
  BEA: { number: 87, firstName: "Oliver", lastName: "Bearman", team: "Haas F1 Team", colour: '#9C9FA2', photo: `/drivers/f1/bea.png` },
  // Raced in 2026 but not on the latest session's grid (standings still list them).
  OCO: { number: 31, firstName: "Esteban", lastName: "Ocon", team: "Haas F1 Team", colour: '#9C9FA2', photo: `/drivers/f1/oco.png` },
  TSU: { number: 22, firstName: "Yuki", lastName: "Tsunoda", team: "Racing Bulls", colour: '#6C98FF', photo: `/drivers/f1/tsu.png` },
  HIR: { number: 0, firstName: "Ryo", lastName: "Hirakawa", team: "Haas F1 Team", colour: '#9C9FA2', photo: null },
}

/** Look up by three-letter code (VER) or car number. */
export function f1Driver(codeOrNumber: string | number | null | undefined): F1DriverInfo | null {
  if (codeOrNumber == null) return null
  const key = String(codeOrNumber).toUpperCase()
  if (F1_DRIVERS[key]) return F1_DRIVERS[key]
  const n = Number(key)
  if (Number.isFinite(n) && n > 0) return Object.values(F1_DRIVERS).find((d) => d.number === n) ?? null
  return null
}

/** Match a driver by surname, e.g. from a Jolpica standings row. */
export function f1DriverByName(name: string | null | undefined): F1DriverInfo | null {
  if (!name) return null
  const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const n = norm(name)
  const hits = Object.values(F1_DRIVERS).filter((d) => n.endsWith(norm(d.lastName)))
  return hits.length === 1 ? hits[0] : null
}
