import { teams } from '@/data/teams'

/**
 * Readable team accents for a dark page. Team primaries are often near-black
 * navy; this picks the more saturated of the pair and raises its lightness
 * (keeping saturation) until it clears the background, so a team's colour can
 * light a page, stripe a card, or fill a bar without disappearing.
 */
type RGB = [number, number, number]
const hexRgb = (hex: string): RGB => {
  let h = hex.replace('#', '')
  if (h.length === 3) h = h.replace(/./g, '$&$&')
  const n = parseInt(h || '8e9cb2', 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const toHex = (rgb: number[]) => '#' + rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')
export const luminance = (hex: string) => {
  const [r, g, b] = hexRgb(hex).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const saturation = (hex: string) => {
  const [r, g, b] = hexRgb(hex)
  const mx = Math.max(r, g, b)
  return mx ? (mx - Math.min(r, g, b)) / mx : 0
}
const toHsl = (hex: string): [number, number, number] => {
  const [r, g, b] = hexRgb(hex).map((v) => v / 255)
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2
  if (mx === mn) return [0, 0, l]
  const d = mx - mn
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn)
  const h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h / 6, s, l]
}
const fromHsl = (h: number, s: number, l: number) => {
  const f = (n: number) => {
    const k = (n + h * 12) % 12
    const a = s * Math.min(l, 1 - l)
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return toHex([f(0), f(8), f(4)].map((v) => v * 255))
}

/** Lift a colour until it reads on the navy page. */
export function readable(hex: string, floor = 0.14): string {
  if (!/^#?[0-9a-f]{3,6}$/i.test(hex)) return '#8e9cb2'
  const c = hex.startsWith('#') ? hex : `#${hex}`
  if (luminance(c) >= floor) return c
  const [h, s0, l0] = toHsl(c)
  const s = s0 < 0.08 ? s0 : Math.max(s0, 0.55)
  let l = l0
  for (let i = 0; i < 40 && luminance(fromHsl(h, s, l)) < floor; i++) l += 0.02
  return fromHsl(h, s, l)
}

/** ESPN scoreboard abbreviations that differ from teams.ts. */
const ESPN_ALIAS: Record<string, Record<string, string>> = {
  NBA: { NY: 'NYK', GS: 'GSW', UTAH: 'UTA', SA: 'SAS', WAS: 'WSH', NOP: 'NO', PHO: 'PHX' },
  NHL: { LA: 'LAK', NJ: 'NJD', TB: 'TB', SJ: 'SJ', UTAH: 'UTA', MON: 'MTL', WAS: 'WSH', VEG: 'VGK' },
  NFL: { WSH: 'WAS', LA: 'LAR', JAC: 'JAX', OAK: 'LV' },
  MLB: { OAK: 'ATH', CHW: 'CWS', WAS: 'WSH', AZ: 'ARI' },
}

export function teamColors(sport: string, idOrAbbr: string): { primary: string; secondary: string } | null {
  const sp = sport.toUpperCase()
  const raw = idOrAbbr.toUpperCase()
  const keys = [raw.toLowerCase(), (ESPN_ALIAS[sp]?.[raw] ?? raw).toLowerCase()]
  const t = teams.find(
    (x) => x.sport === sp && keys.some((k) => x.id.toLowerCase() === k || x.abbreviation.toLowerCase() === k),
  )
  return t ? t.colors : null
}

/** The team's accent for dark surfaces, or null when the team is unknown. */
export function teamAccent(sport: string, idOrAbbr: string): string | null {
  const c = teamColors(sport, idOrAbbr)
  if (!c) return null
  const pool = [c.primary, c.secondary].filter((x) => luminance(x) < 0.9)
  if (!pool.length) return readable(c.primary)
  const best = pool.slice().sort((a, b) => saturation(b) - saturation(a))[0]
  return readable(best)
}

/** Second accent: the other team colour when it reads, else a lighter shade. */
export function teamAccent2(sport: string, idOrAbbr: string): string | null {
  const c = teamColors(sport, idOrAbbr)
  const a = teamAccent(sport, idOrAbbr)
  if (!c || !a) return null
  const other = [c.primary, c.secondary].find((x) => readable(x).toLowerCase() !== a.toLowerCase() && luminance(x) < 0.9 && luminance(x) > 0.01)
  return other ? readable(other, 0.1) : a
}
