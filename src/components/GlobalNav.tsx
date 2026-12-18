'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useSearch } from '@/hooks/useSearch'
import { SearchResults } from './SearchResults'
import { SPORT_THEME } from '@/lib/sportTheme'

const LEAGUE_LINKS = [
  { href: '/nfl', label: 'NFL', color: SPORT_THEME.NFL.accent },
  { href: '/nba', label: 'NBA', color: SPORT_THEME.NBA.accent },
  { href: '/nhl', label: 'NHL', color: SPORT_THEME.NHL.accent },
  { href: '/mlb', label: 'MLB', color: SPORT_THEME.MLB.accent },
  { href: '/f1', label: 'F1', color: SPORT_THEME.F1.accent },
]

const SEARCH_OPT_PREFIX = 'fanspot-header-search-opt'

function DesktopSearch() {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const { teams, players, loading, error } = useSearch(query)
  const boxRef = useRef<HTMLDivElement>(null)
  const count = teams.length + players.length

  useEffect(() => {
    setActiveIndex(-1)
  }, [query])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
      if (e.key === '/' && !(e.target instanceof HTMLInputElement)) {
        e.preventDefault()
        boxRef.current?.querySelector('input')?.focus()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [])

  const showResults = open && query.trim().length >= 2

  return (
    // Sized to leave the 768–1023 band to the ⌕ icon (the nav's ~650px of
    // links plus this box overflowed those viewports at md width); the lg/xl
    // steps widen it back once there is room, 72 full only ≥1280px.
    <div ref={boxRef} className="relative w-48 lg:w-56 xl:w-72">
      <input
        type="search"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (!showResults || count === 0) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setActiveIndex((i) => Math.min(count - 1, i + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActiveIndex((i) => Math.max(0, i - 1))
          } else if (e.key === 'Home') {
            e.preventDefault()
            setActiveIndex(0)
          } else if (e.key === 'End') {
            e.preventDefault()
            setActiveIndex(count - 1)
          } else if (e.key === 'Enter' && activeIndex >= 0) {
            e.preventDefault()
            document.getElementById(`${SEARCH_OPT_PREFIX}-${activeIndex}`)?.click()
          }
        }}
        placeholder="Search teams and players   /"
        aria-label="Search teams and players"
        aria-expanded={showResults}
        aria-controls="fanspot-header-search-results"
        aria-activedescendant={showResults && activeIndex >= 0 ? `${SEARCH_OPT_PREFIX}-${activeIndex}` : undefined}
        role="combobox"
        aria-autocomplete="list"
        className="fs-input !py-1.5 !text-[13px]"
      />
      {showResults && (
        <div id="fanspot-header-search-results" role="listbox" aria-label="Search results" className="absolute right-0 top-full mt-2 w-80 fs-panel-2 !bg-[#131c2b] shadow-2xl z-50 overflow-hidden">
          <p className="sr-only" aria-live="polite" role="status">
            {loading ? 'Searching…' : count > 0 ? `${count} result${count === 1 ? '' : 's'} available` : ''}
          </p>
          <SearchResults
            teams={teams}
            players={players}
            loading={loading}
            error={error}
            activeIndex={activeIndex}
            idPrefix={SEARCH_OPT_PREFIX}
            onNavigate={() => {
              setOpen(false)
              setQuery('')
              setActiveIndex(-1)
            }}
          />
        </div>
      )}
    </div>
  )
}

function isActive(pathname: string, href: string): boolean {
  if (href === '/') return pathname === '/'
  return pathname === href || pathname.startsWith(`${href}/`)
}

export function GlobalNav() {
  const pathname = usePathname()
  const [moreOpen, setMoreOpen] = useState(false)

  const desktopLink = (href: string, label: string, hideBelowLg = false, color?: string) => {
    const active = isActive(pathname, href)
    return (
      <Link
        key={href}
        href={href}
        aria-current={active ? 'page' : undefined}
        className={`fs-nav-link inline-flex items-center gap-1.5 text-[14px] font-medium px-2 lg:px-3 py-1.5 rounded-lg transition-colors ${
          active ? 'fs-nav-link-active' : 'text-fs-muted-2 hover:text-fs-text hover:bg-white/5'
        } ${hideBelowLg ? 'hidden lg:inline-flex' : ''}`}
      >
        {color ? <span aria-hidden="true" className="w-[7px] h-[7px] rounded-full" style={{ background: color }} /> : null}
        {label}
      </Link>
    )
  }

  const tab = (href: string, label: string, icon: string) => {
    const active = isActive(pathname, href)
    return (
      <Link
        key={href}
        href={href}
        aria-current={active ? 'page' : undefined}
        className={`flex flex-col items-center gap-0.5 px-2 py-1.5 min-w-0 flex-1 rounded-lg transition-colors ${
          active ? 'text-fs-text' : 'text-fs-muted-2 hover:text-fs-muted'
        }`}
      >
        <span className="text-lg leading-none" aria-hidden="true">
          {icon}
        </span>
        <span className="text-[11px] font-medium">{label}</span>
      </Link>
    )
  }

  return (
    <>
      {/* Desktop / mobile top bar */}
      <header className="sticky top-0 z-40 border-b border-fs-line bg-[#0c1320]/75 backdrop-blur-xl backdrop-saturate-150">
        <div className="fs-shell px-4 sm:px-6">
          <div className="flex items-center gap-2 sm:gap-3 h-14">
            <Link href="/" className="fs-brand shrink-0 mr-2 inline-flex items-center gap-2" aria-label="Fanspot home">
              <span aria-hidden="true" className="fs-brand-mark" />
              <span className="text-[19px] font-extrabold tracking-[-0.03em]">Fanspot</span>
            </Link>
            <nav className="hidden md:flex items-center gap-0.5" aria-label="Primary">
              {desktopLink('/scores', 'Scores')}
              {desktopLink('/multiview', 'Split')}
              {LEAGUE_LINKS.map((l) => desktopLink(l.href, l.label, false, l.color))}
              {desktopLink('/fantasy', 'Fantasy', true)}
              {desktopLink('/news', 'News', true)}
              {desktopLink('/favorites', 'Saved')}
            </nav>
            <div className="flex-1" />
            <div className="hidden lg:block">
              <DesktopSearch />
            </div>
            <Link
              href="/search"
              className="lg:hidden fs-btn !px-3 shrink-0"
              aria-label="Search teams and players"
            >
              ⌕
            </Link>
            <Link
              href="/favorites"
              className="hidden sm:inline-flex md:hidden fs-btn !px-3 shrink-0"
              aria-label="Favorites"
            >
              ★
            </Link>
          </div>
        </div>
      </header>

      {/* Mobile bottom tab bar */}
      <nav
        className="md:hidden fixed bottom-0 inset-x-0 z-40 border-t border-fs-line bg-[#0c1320]/90 backdrop-blur-xl"
        aria-label="Mobile"
      >
        <div className="flex items-stretch px-1 pb-[env(safe-area-inset-bottom)]">
          {tab('/', 'Home', '⌂')}
          {tab('/scores', 'Scores', '▦')}
          {tab('/news', 'News', '✎')}
          {tab('/favorites', 'Saved', '★')}
          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            aria-expanded={moreOpen}
            className={`flex flex-col items-center gap-0.5 px-2 py-1.5 min-w-0 flex-1 rounded-lg transition-colors ${
              moreOpen ? 'text-fs-text' : 'text-fs-muted-2'
            }`}
          >
            <span className="text-lg leading-none" aria-hidden="true">
              ⋯
            </span>
            <span className="text-[11px] font-medium">More</span>
          </button>
        </div>
        {moreOpen && (
          <div className="border-t border-fs-line px-4 py-3 grid grid-cols-2 gap-1">
            {[{ href: '/multiview', label: 'Split screen' }, ...LEAGUE_LINKS, { href: '/fantasy', label: 'Fantasy' }, { href: '/search', label: 'Search' }].map(
              (l) => (
                <Link
                  key={l.href}
                  href={l.href}
                  onClick={() => setMoreOpen(false)}
                  className="text-[14px] text-fs-muted-2 px-3 py-2.5 rounded-lg hover:bg-white/5 hover:text-fs-text"
                >
                  {l.label}
                </Link>
              ),
            )}
          </div>
        )}
      </nav>
    </>
  )
}
