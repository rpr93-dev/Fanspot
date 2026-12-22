import Link from 'next/link'
import type { SportKey } from '@/lib/models'
import { sportTheme, type SportTheme } from '@/lib/sportTheme'
import { SportMotif } from './SportMotif'

export interface HeroJump {
  id: string
  label: string
}

/**
 * Each league's hero is its own playing surface, not one recoloured band:
 * mown turf stripes for the NFL, maple planks for the NBA, frosted ice for the
 * NHL, a clay infield arc for MLB and kerb stripes for F1. Layers sit under the
 * motif lines, all in that league's palette.
 */
function surface(t: SportTheme): string {
  const a = t.accent
  const b = t.accent2
  switch (t.motif) {
    case 'gridiron':
      return [
        `repeating-linear-gradient(90deg, color-mix(in srgb, ${b} 10%, transparent) 0 44px, transparent 44px 88px)`,
        `radial-gradient(60rem 22rem at 85% 120%, color-mix(in srgb, ${b} 38%, transparent), transparent 70%)`,
        `linear-gradient(118deg, color-mix(in srgb, ${a} 55%, #0c1320) 0%, color-mix(in srgb, ${a} 22%, #0c1320) 48%, color-mix(in srgb, ${b} 24%, #0c1320) 100%)`,
      ].join(', ')
    case 'hardwood':
      return [
        `repeating-linear-gradient(90deg, rgba(0,0,0,0.12) 0 1px, transparent 1px 64px)`,
        `repeating-linear-gradient(0deg, rgba(255,255,255,0.035) 0 1px, transparent 1px 18px)`,
        `radial-gradient(50rem 26rem at 78% 50%, color-mix(in srgb, ${a} 42%, transparent), transparent 70%)`,
        `linear-gradient(118deg, color-mix(in srgb, ${b} 45%, #0c1320) 0%, color-mix(in srgb, ${a} 30%, #14121a) 55%, #171320 100%)`,
      ].join(', ')
    case 'ice':
      return [
        `radial-gradient(28rem 14rem at 20% 10%, rgba(255,255,255,0.14), transparent 70%)`,
        `radial-gradient(40rem 20rem at 80% 90%, color-mix(in srgb, ${b} 30%, transparent), transparent 70%)`,
        `linear-gradient(118deg, color-mix(in srgb, ${a} 40%, #0c1320) 0%, color-mix(in srgb, ${a} 16%, #101b2c) 50%, color-mix(in srgb, ${b} 26%, #0c1320) 100%)`,
      ].join(', ')
    case 'diamond':
      return [
        `radial-gradient(70% 140% at 100% 100%, color-mix(in srgb, ${b} 42%, transparent) 0 38%, transparent 38.5%)`,
        `radial-gradient(70% 140% at 100% 100%, transparent 0 44%, color-mix(in srgb, ${b} 18%, transparent) 44.5% 46%, transparent 46.5%)`,
        `linear-gradient(118deg, color-mix(in srgb, ${a} 50%, #0c1320) 0%, color-mix(in srgb, ${a} 20%, #0f1624) 55%, #0f1a1a 100%)`,
      ].join(', ')
    case 'circuit':
    default:
      return [
        `repeating-linear-gradient(90deg, ${a} 0 18px, #f1f3f6 18px 36px)`,
        `linear-gradient(118deg, color-mix(in srgb, ${a} 42%, #0c1320) 0%, #12151c 55%, color-mix(in srgb, ${b} 18%, #0c1320) 100%)`,
      ].join(', ')
  }
}

/** Mix a hex colour toward white (SVG stroke attributes want a plain colour). */
function tintToWhite(hex: string, amount: number): string {
  const n = parseInt(hex.replace('#', ''), 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * amount))
  return '#' + ch.map((v) => v.toString(16).padStart(2, '0')).join('')
}

/** F1's kerb stripe is a thin band along the bottom, not a full-bleed fill. */
function surfaceSize(t: SportTheme): string | undefined {
  return t.motif === 'circuit' ? '100% 6px, 100% 100%' : undefined
}

/**
 * League hub hero: big display title on that league's own surface, its
 * signature motif (field/court/rink/diamond/circuit) drawn clearly, the
 * league's facts as chips, an in-page jump nav, and `links` to the league's own pages.
 */
export function SportHero({ sport, jumps, links = [] }: { sport: SportKey; jumps?: HeroJump[]; links?: { href: string; label: string }[] }) {
  const t = sportTheme(sport)
  const facts = t.tagline.split('·').map((s) => s.trim()).filter(Boolean)
  return (
    <header
      className="relative overflow-hidden rounded-2xl mb-9 animate-fade-in"
      style={{
        backgroundImage: surface(t),
        backgroundSize: surfaceSize(t),
        backgroundPosition: t.motif === 'circuit' ? 'left bottom, 0 0' : undefined,
        backgroundRepeat: 'no-repeat',
        boxShadow: `0 30px 70px -40px ${t.accent}, inset 0 0 0 1px color-mix(in srgb, ${t.accent} 35%, transparent)`,
      }}
    >
      <SportMotif
        motif={t.motif}
        color={tintToWhite(t.accent, 0.45)}
        className="pointer-events-none absolute right-0 top-0 h-full w-full sm:w-3/5 opacity-[0.22] sm:opacity-[0.38]"
      />
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 h-full w-1.5"
        style={{ background: `linear-gradient(180deg, ${t.accent}, ${t.accent2})` }}
      />
      <div className="relative px-5 sm:px-9 py-7 sm:py-10">
        <p className="text-sm font-semibold mb-2" style={{ color: `color-mix(in srgb, ${t.accent} 60%, #ffffff)` }}>
          {t.label} league hub
        </p>
        <h1 className="fs-title !text-white text-4xl sm:text-6xl leading-[0.95] max-w-3xl">{t.fullName}</h1>
        <ul className="flex flex-wrap gap-2 mt-4" aria-label={`${t.label} at a glance`}>
          {facts.map((f, i) => (
            <li
              key={f}
              className="text-sm font-medium px-3 py-1 rounded-full text-white/90"
              style={{
                backgroundColor: `color-mix(in srgb, ${i % 2 ? t.accent2 : t.accent} 22%, rgba(8,12,20,0.45))`,
                boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${i % 2 ? t.accent2 : t.accent} 45%, transparent)`,
              }}
            >
              {f}
            </li>
          ))}
        </ul>

        {jumps && jumps.length > 0 && (
          <nav aria-label="Jump to section" className="flex flex-wrap gap-2 mt-6">
            {jumps.map((j) => (
              <a
                key={j.id}
                href={`#${j.id}`}
                className="text-sm font-semibold px-3.5 py-1.5 rounded-lg text-white transition-colors bg-white/10 hover:bg-white/20"
                style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.16)' }}
              >
                {j.label}
              </a>
            ))}
          </nav>
        )}
        {links.length > 0 && (
          <nav aria-label={`More ${t.label} pages`} className="flex flex-wrap gap-x-5 gap-y-2 mt-4">
            {links.map((l) => (
              <Link key={l.href} href={l.href} className="text-sm font-semibold text-white underline decoration-white/40 underline-offset-4 hover:decoration-white">
                {l.label}
              </Link>
            ))}
          </nav>
        )}
      </div>
    </header>
  )
}
