'use client'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useState } from 'react'
import Link from 'next/link'
import { relevanceSort, todayKey, SPORT_KEYS, SPORT_SLUGS, type NormalizedGame, type SportKey } from '@/lib/models'
import { useFavorites } from '@/hooks/useFavorites'
import { useLivePoll } from '@/hooks/useLivePoll'
import { ScoreCard } from '@/components/scoreboard/ScoreCard'
import { useF1Sessions, F1SessionCard } from '@/components/f1/F1SessionsBoard'
import { RedzoneCard } from '@/components/streams/RedzoneBoard'
import { EmptyState, ErrorState } from '@/components/feedback'
import { groupUpcomingByDay } from '@/lib/upcoming'
import { SPORT_THEME } from '@/lib/sportTheme'

/**
 * The home screen's main column: every game on today's board, grouped by
 * league (live first, then by start time, finals last), with F1 sessions in
 * their own block. Nothing is pre-selected; each card opens its game hub.
 * Same single multi-league fetch and polling cadence as DaySnapshot.
 */
export function TodayBoard() {
  const [games, setGames] = useState<NormalizedGame[] | null>(null)
  const [failed, setFailed] = useState(false)
  const { favoriteAbbrs, hydrated } = useFavorites()
  const boost = hydrated ? favoriteAbbrs : undefined
  const f1 = useF1Sessions()

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/scoreboard/multi?date=${todayKey()}`, { cache: 'no-store' })
      if (!res.ok) throw new Error(`board returned ${res.status}`)
      const json = await res.json()
      setGames(SPORT_KEYS.flatMap((s) => json?.leagues?.[s] ?? []))
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])

  useLivePoll(
    load,
    () => {
      if (!games) return 30_000
      if (games.some((g) => g.status.phase === 'live')) return 30_000
      return 5 * 60_000
    },
    [load, games != null],
  )

  if (!games) {
    if (failed) return <ErrorState message="Couldn't load today's games right now." onRetry={() => void load()} />
    return (
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="fs-skeleton h-28" />
        ))}
      </div>
    )
  }

  const teamGames = games.filter((g) => g.sport !== 'F1')
  const live = teamGames.filter((g) => g.status.phase === 'live').length
  const f1Sessions = (f1 ?? []).filter((s) => s.state === 'live' || s.state === 'upcoming')
  const leagues = (SPORT_KEYS.filter((s) => s !== 'F1') as SportKey[])
    .map((sport) => ({ sport, list: relevanceSort(teamGames.filter((g) => g.sport === sport), boost) }))
    .filter((l) => l.list.length > 0)

  // A quiet day (or the small hours) can leave today's board empty; fall back
  // to what's next so the home screen is never a blank page.
  const upcomingDays =
    leagues.length === 0 ? groupUpcomingByDay(relevanceSort(teamGames.filter((g) => g.status.phase === 'pre'), boost), f1 ?? []) : []

  return (
    <div className="space-y-8">
      <p className="text-fs-muted-2 text-[15px]" aria-live="polite">
        {teamGames.length === 0
          ? 'No league games on the board today.'
          : `${teamGames.length} game${teamGames.length === 1 ? '' : 's'} across ${leagues.map((l) => l.sport).join(', ')}${
              live ? `. ${live} live now` : ''
            }.`}
      </p>

      <RedzoneCard />

      {leagues.map(({ sport, list }) => {
        const theme = SPORT_THEME[sport]
        const liveN = list.filter((g) => g.status.phase === 'live').length
        return (
          <section key={sport} aria-labelledby={`today-${sport}`} style={{ '--tint': theme.accent } as React.CSSProperties}>
            <div className="flex items-baseline justify-between gap-3 mb-3">
              <h2 id={`today-${sport}`} className="fs-title text-2xl flex items-center gap-2.5">
                <span aria-hidden="true" className="w-2.5 h-2.5 rounded-full" style={{ background: theme.accent, boxShadow: `0 0 0 4px ${theme.accent}33` }} />
                {theme.label}
                <span className="text-[15px] font-medium text-fs-muted-2 tracking-normal">
                  {list.length} game{list.length === 1 ? '' : 's'}
                  {liveN ? `, ${liveN} live` : ''}
                </span>
              </h2>
              <Link href={`/${SPORT_SLUGS[sport]}`} className="fs-meta hover:text-fs-text shrink-0">
                {theme.label} hub
              </Link>
            </div>
            <div className="grid gap-3 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {list.map((g) => (
                <ScoreCard key={`${g.sport}:${g.id}`} game={g} className="w-full h-full" />
              ))}
            </div>
          </section>
        )
      })}

      {f1Sessions.length > 0 && (
        <section aria-labelledby="today-f1" style={{ '--tint': SPORT_THEME.F1.accent } as React.CSSProperties}>
          <div className="flex items-baseline justify-between gap-3 mb-3">
            <h2 id="today-f1" className="fs-title text-2xl flex items-center gap-2.5">
              <span aria-hidden="true" className="w-2.5 h-2.5 rounded-full" style={{ background: SPORT_THEME.F1.accent }} />
              Formula 1
            </h2>
            <Link href="/f1" className="fs-meta hover:text-fs-text">
              F1 hub
            </Link>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {f1Sessions.slice(0, 6).map((s) => (
              <F1SessionCard key={s.id} session={s} className="w-full" />
            ))}
          </div>
        </section>
      )}

      {leagues.length === 0 &&
        (upcomingDays.length === 0 ? (
          <EmptyState title="Nothing scheduled in the next few days." />
        ) : (
          <section aria-labelledby="today-next">
            <h2 id="today-next" className="fs-title text-2xl mb-3">
              Coming up
            </h2>
            {upcomingDays.map((day) => (
              <div key={day.key} className="mb-5 last:mb-0">
                <p className="text-sm font-semibold text-fs-muted-2 mb-2">{day.label}</p>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {day.items.map((item) =>
                    item.kind === 'f1' ? (
                      <F1SessionCard key={`f1:${item.session.id}`} session={item.session} className="w-full" />
                    ) : (
                      <ScoreCard key={`${item.game.sport}:${item.game.id}`} game={item.game} className="w-full" />
                    ),
                  )}
                </div>
              </div>
            ))}
          </section>
        ))}
    </div>
  )
}
