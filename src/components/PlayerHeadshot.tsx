'use client'

import { useState } from 'react'

const ESPN_LEAGUE: Record<string, string> = { NFL: 'nfl', NBA: 'nba', NHL: 'nhl', MLB: 'mlb' }

/** ESPN headshot URL for an athlete id, or null when the sport/id can't make one. */
export function espnHeadshotUrl(sport: string, athleteId: string | number | null | undefined): string | null {
  const league = ESPN_LEAGUE[sport.toUpperCase()]
  const id = athleteId == null ? '' : String(athleteId).trim()
  if (!league || !/^\d+$/.test(id)) return null
  return `https://a.espncdn.com/i/headshots/${league}/players/full/${id}.png`
}

function initials(name: string): string {
  const parts = name.replace(/[^\p{L}\s'-]/gu, ' ').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return '?'
  const first = parts[0][0] ?? ''
  const last = parts.length > 1 ? parts[parts.length - 1][0] ?? '' : ''
  return (first + last).toUpperCase()
}

/**
 * Small round player photo from ESPN's headshot CDN. Decorative (alt="") because
 * the player's name is always rendered next to it. With no usable ESPN athlete
 * id, or when the image fails to load, it shows the player's initials on a
 * neutral disc, so a broken image never appears.
 *
 * Props: sport (NFL/NBA/NHL/MLB, any case), athleteId (ESPN id; null → initials),
 * name (for the initials), size (px, default 32), className (extra classes).
 */
export function PlayerHeadshot({
  sport,
  athleteId,
  name,
  size = 32,
  className = '',
}: {
  sport: string
  athleteId: string | number | null | undefined
  name: string
  size?: number
  className?: string
}) {
  const url = espnHeadshotUrl(sport, athleteId)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const showImg = url && failedUrl !== url
  return (
    <span
      aria-hidden="true"
      className={`relative shrink-0 inline-grid place-items-center overflow-hidden rounded-full bg-fs-panel-2 ${className}`}
      style={{ width: size, height: size, boxShadow: 'inset 0 0 0 1px var(--color-fs-line-strong)' }}
    >
      {showImg ? (
        <img
          src={url}
          alt=""
          loading="lazy"
          width={size}
          height={size}
          className="w-full h-full object-cover object-top"
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <span className="font-semibold text-fs-muted-2" style={{ fontSize: Math.max(10, Math.round(size * 0.36)) }}>
          {initials(name)}
        </span>
      )}
    </span>
  )
}
