/**
 * Cache policy for POST /api/dk-props (pure, client-safe).
 *
 * The keyless DK module keeps a 30-min disk cache (prop-model/cache/dk) and
 * the route a 60 s in-process one. Both exist for DISPLAY. Nothing that banks
 * prices may be served from them:
 *  - NFL never touches the disk cache (`off`): the NFL pre-game snapshot the
 *    panel saves prices tracker picks directly (odds time = snapshot time),
 *    and the hourly NFL captures feed a registered research experiment whose
 *    capture timing/content must not change — so NFL behaves exactly as it
 *    did while the prod cache directory was unwritable.
 *  - `fresh` requests (line_refresh.py / late-capture banking for NBA/NHL/MLB)
 *    skip the in-process cache and run a live DK fetch (`refresh`: the result
 *    still refreshes the disk cache for panels).
 *  - everything else (panel views of NBA/NHL/MLB) may use both caches.
 */

export type DkDiskCacheMode = 'off' | 'refresh' | 'use'

export function dkDiskCacheMode(sport: string, fresh: boolean): DkDiskCacheMode {
  if (String(sport).toUpperCase() === 'NFL') return 'off'
  return fresh ? 'refresh' : 'use'
}

/** Extra `python -m propmodel.dk_props` flags for a disk-cache mode. */
export function dkDiskCacheArgs(mode: DkDiskCacheMode): string[] {
  if (mode === 'off') return ['--no-cache']
  if (mode === 'refresh') return ['--refresh']
  return []
}

/** Whether a request may be answered from (or join) the in-process cache. */
export function dkMemoryCacheAllowed(fresh: boolean): boolean {
  return !fresh
}
