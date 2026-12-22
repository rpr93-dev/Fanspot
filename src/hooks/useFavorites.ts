'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  loadFavorites,
  saveFavorites,
  toggleFavorite,
  favoriteTeamAbbrs,
  type Favorite,
} from '@/lib/favorites'

/** `storage` events only reach other tabs; this one tells the rest of this page. */
const CHANGED = 'fanspot:favorites-changed'

/**
 * Favorites state synced with localStorage.
 *
 * SSR-safe by construction: the initial state is ALWAYS empty (matching the
 * server render), and stored favorites load in an effect after mount. Reading
 * localStorage during the first client render would diverge from SSR HTML
 * and crash hydration (React #418).
 */
export function useFavorites() {
  const [favorites, setFavorites] = useState<Favorite[]>([])
  const [hydrated, setHydrated] = useState(false)

  useEffect(() => {
    setFavorites(loadFavorites())
    setHydrated(true)
  }, [])

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key == null || e.key.endsWith(':favorites:v1')) setFavorites(loadFavorites())
    }
    const onChanged = (e: Event) => setFavorites((e as CustomEvent<Favorite[]>).detail)
    window.addEventListener('storage', onStorage)
    window.addEventListener(CHANGED, onChanged)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(CHANGED, onChanged)
    }
  }, [])

  const toggle = useCallback((candidate: Favorite) => {
    const next = toggleFavorite(favorites, candidate)
    saveFavorites(next)
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: next }))
  }, [favorites])

  return { favorites, toggle, hydrated, favoriteAbbrs: favoriteTeamAbbrs(favorites) }
}
