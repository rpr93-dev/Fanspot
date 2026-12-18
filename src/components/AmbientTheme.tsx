'use client'

import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { SPORT_THEME } from '@/lib/sportTheme'
import { teamAccent, teamAccent2 } from '@/lib/teamColor'
import type { SportKey } from '@/lib/models'

/**
 * Lights the page in the colours of what's on screen: the league's palette
 * inside a league, the team's colours on a team page, a mixed palette on
 * cross-sport pages. Writes --amb1/--amb2 and data-league on <html>; the body
 * glow, active nav, tabs, chips and buttons all read from those.
 * A page can override the palette with <AmbientColors /> (e.g. a game page
 * lit in both teams' colours).
 */
const SECTION: Record<string, [string, string]> = {
  '': ['#ff7a45', '#5b8cff'],
  scores: ['#ff7a45', '#5b8cff'],
  multiview: ['#a78bfa', '#4fd1e8'],
  fantasy: ['#f5c451', '#3fcbaf'],
  news: ['#ff7a45', '#4fd1e8'],
  favorites: ['#f5c451', '#ff7a45'],
  search: ['#5b8cff', '#4fd1e8'],
  graph: ['#a78bfa', '#5b8cff'],
}
const LEAGUES = new Set(['nfl', 'nba', 'nhl', 'mlb', 'f1'])
const RESERVED = new Set(['game', 'player', 'redzone', 'round', 'race', 'driver'])

export function paletteFor(pathname: string): { a: string; b: string; league: string } {
  const [first = '', second = ''] = pathname.split('/').filter(Boolean)
  if (LEAGUES.has(first)) {
    const theme = SPORT_THEME[first.toUpperCase() as SportKey]
    if (second && !RESERVED.has(second)) {
      const a = teamAccent(first, second)
      if (a) return { a, b: teamAccent2(first, second) ?? theme.accent2, league: first }
    }
    return { a: theme.accent, b: theme.accent2, league: first }
  }
  const [a, b] = SECTION[first] ?? SECTION['']
  return { a, b, league: '' }
}

function apply(a: string, b: string) {
  const s = document.documentElement.style
  s.setProperty('--amb1', a)
  s.setProperty('--amb2', b)
}

export function AmbientTheme() {
  const pathname = usePathname() ?? '/'
  useEffect(() => {
    const p = paletteFor(pathname)
    apply(p.a, p.b)
    if (p.league) document.documentElement.dataset.league = p.league
    else delete document.documentElement.dataset.league
  }, [pathname])
  return null
}

/** Per-page override, e.g. both teams' colours on a game page. */
export function AmbientColors({ a, b }: { a?: string | null; b?: string | null }) {
  const pathname = usePathname() ?? '/'
  useEffect(() => {
    if (!a) return
    apply(a, b || a)
    return () => {
      const p = paletteFor(pathname)
      apply(p.a, p.b)
    }
  }, [a, b, pathname])
  return null
}
