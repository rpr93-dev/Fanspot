'use client'

import { withBasePath } from '@/lib/api-base'
import { F1_DRIVERS, f1Driver, f1DriverByName, type F1DriverInfo } from '@/lib/f1Drivers'
import { teams } from '@/data/teams'

/**
 * Display colour for a constructor: the official 2026 livery colour from the
 * driver grid (brighter and more accurate than some teams.ts primaries, e.g.
 * Red Bull), else the teams.ts primary.
 */
export function f1TeamColour(abbr: string | null | undefined): string {
  const team = abbr ? teams.find((t) => t.sport === 'F1' && t.abbreviation === abbr.toUpperCase()) : undefined
  if (!team) return '#5b6b85'
  return Object.values(F1_DRIVERS).find((d) => d.team === team.name)?.colour ?? team.colors.primary
}

/** Resolve a grid entry from a code, car number or surname (first hit wins). */
export function resolveF1Driver(opts: {
  code?: string | null
  number?: number | string | null
  name?: string | null
}): F1DriverInfo | null {
  return f1Driver(opts.code) ?? f1Driver(opts.number) ?? f1DriverByName(opts.name)
}

function initials(info: F1DriverInfo | null, name?: string | null, code?: string | null): string {
  if (info) return `${info.firstName[0] ?? ''}${info.lastName[0] ?? ''}`
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0][0]}${parts[parts.length - 1][0]}`
  return (code ?? name ?? '?').slice(0, 2)
}

/**
 * Round driver portrait on a team-colour disc. Falls back to initials when
 * the driver has no committed photo (or isn't on the 2026 grid). Decorative:
 * the driver's name is always rendered next to it, so alt is empty.
 */
export function F1DriverAvatar({
  code,
  number,
  name,
  colour,
  size = 36,
  ring = true,
}: {
  code?: string | null
  number?: number | string | null
  name?: string | null
  /** Overrides the grid colour (e.g. the live feed's team colour). */
  colour?: string | null
  size?: number
  ring?: boolean
}) {
  const info = resolveF1Driver({ code, number, name })
  const c = colour || info?.colour || '#5b6b85'
  return (
    <span
      aria-hidden="true"
      className="relative shrink-0 inline-grid place-items-center overflow-hidden rounded-full"
      style={{
        width: size,
        height: size,
        background: `radial-gradient(circle at 50% 30%, color-mix(in srgb, ${c} 85%, white) 0%, ${c} 45%, color-mix(in srgb, ${c} 45%, #0c1320) 100%)`,
        boxShadow: ring ? `0 0 0 2px color-mix(in srgb, ${c} 60%, transparent), 0 4px 14px -4px ${c}` : undefined,
      }}
    >
      {info?.photo ? (
        <img
          src={withBasePath(info.photo)}
          alt=""
          loading="lazy"
          draggable={false}
          className="absolute inset-0 h-full w-full select-none object-cover"
          style={{ objectPosition: '50% 8%', transform: 'scale(1.35) translateY(12%)' }}
        />
      ) : (
        <span className="font-bold text-white" style={{ fontSize: Math.max(10, size * 0.36), textShadow: '0 1px 3px rgba(0,0,0,0.5)' }}>
          {initials(info, name, code)}
        </span>
      )}
    </span>
  )
}

/**
 * Large cut-out portrait for heroes: the transparent PNG stands on a
 * team-colour glow. Initials on a colour disc when there is no photo.
 */
export function F1DriverPortrait({
  code,
  number,
  name,
  colour,
  className = '',
}: {
  code?: string | null
  number?: number | string | null
  name?: string | null
  colour?: string | null
  className?: string
}) {
  const info = resolveF1Driver({ code, number, name })
  const c = colour || info?.colour || '#5b6b85'
  return (
    <div aria-hidden="true" className={`relative shrink-0 ${className}`}>
      <div
        className="absolute inset-x-[6%] bottom-0 top-[12%] rounded-t-full"
        style={{ background: `radial-gradient(circle at 50% 40%, ${c} 0%, color-mix(in srgb, ${c} 55%, transparent) 45%, transparent 72%)`, opacity: 0.9 }}
      />
      {info?.photo ? (
        <img
          src={withBasePath(info.photo)}
          alt=""
          draggable={false}
          className="relative h-full w-full select-none object-contain object-bottom"
          style={{ filter: 'drop-shadow(0 12px 24px rgba(0,0,0,0.45))' }}
        />
      ) : (
        <div className="relative grid h-full w-full place-items-center">
          <span
            className="grid aspect-square w-3/5 place-items-center rounded-full text-4xl font-bold text-white"
            style={{ background: c, boxShadow: `0 10px 40px -10px ${c}` }}
          >
            {initials(info, name, code)}
          </span>
        </div>
      )}
    </div>
  )
}
