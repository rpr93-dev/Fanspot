import type { SportKey } from '@/lib/models'
import { teams } from '@/data/teams'

/**
 * Per-sport visual identity. Each league gets its own accent pair, signature
 * motif, and copy so the hubs read as five distinct destinations rather than
 * one recoloured template. `accent` drives the eyebrow dot, section markers,
 * and progress bars; `glow` is the soft page background; `motif` selects the
 * hero SVG.
 */
export interface SportTheme {
  key: SportKey
  label: string
  fullName: string
  /** Primary accent used for markers, links, and chips. */
  accent: string
  /** Secondary livery colour used in gradients and motifs. */
  accent2: string
  /** Very low-alpha wash for the page background glow. */
  glow: string
  /** Short line under the hub title. */
  tagline: string
  /** Noun for the roster of teams ("teams" / "constructors"). */
  teamsNoun: string
  motif: 'gridiron' | 'hardwood' | 'ice' | 'diamond' | 'circuit'
}

const THEMES: Record<SportKey, SportTheme> = {
  NFL: {
    key: 'NFL',
    label: 'NFL',
    fullName: 'National Football League',
    accent: '#5b8cff',
    accent2: '#3ddc84',
    glow: '#5b8cff',
    tagline: '32 teams · 2 conferences · 8 divisions · 18 weeks',
    teamsNoun: 'teams',
    motif: 'gridiron',
  },
  NBA: {
    key: 'NBA',
    label: 'NBA',
    fullName: 'National Basketball Association',
    accent: '#ff7a45',
    accent2: '#ff4d6d',
    glow: '#ff7a45',
    tagline: '30 teams · 2 conferences · 6 divisions · 82 games',
    teamsNoun: 'teams',
    motif: 'hardwood',
  },
  NHL: {
    key: 'NHL',
    label: 'NHL',
    fullName: 'National Hockey League',
    accent: '#4fd1e8',
    accent2: '#8fb3ff',
    glow: '#4fd1e8',
    tagline: '32 teams · 2 conferences · 4 divisions · 82 games',
    teamsNoun: 'teams',
    motif: 'ice',
  },
  MLB: {
    key: 'MLB',
    label: 'MLB',
    fullName: 'Major League Baseball',
    accent: '#ff5d7a',
    accent2: '#e8a76a',
    glow: '#ff5d7a',
    tagline: '30 teams · 2 leagues · 6 divisions · 162 games',
    teamsNoun: 'teams',
    motif: 'diamond',
  },
  F1: {
    key: 'F1',
    label: 'F1',
    fullName: 'Formula 1',
    accent: '#ff2d2d',
    accent2: '#27f4d2',
    glow: '#ff2d2d',
    tagline: `${teams.filter((t) => t.sport === 'F1').length || 11} constructors · ${(teams.filter((t) => t.sport === 'F1').length || 11) * 2} drivers · 24 grands prix`,
    teamsNoun: 'constructors',
    motif: 'circuit',
  },
}

export function sportTheme(sport: string | null | undefined): SportTheme {
  const key = (sport ?? '').toUpperCase() as SportKey
  return THEMES[key] ?? THEMES.NFL
}

export const SPORT_THEME = THEMES
