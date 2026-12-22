'use client'

import { useParams } from 'next/navigation'
import { projectionSpan } from './board-config'
import styles from './steals.module.css'

export interface PlayerNews {
  title: string
  url: string
  source: string
  snippet: string
}

export interface PlayerDetail {
  playerId: number
  name: string
  pos: string
  team: string
  bio: {
    age?: number
    yearsExp?: number
    height?: string
    weight?: string
    college?: string
    jersey?: string
    depthChartOrder?: number
  }
  injury: { injured: boolean; status: string }
  projection: { points: number; line: string } | null
  lastSeason: { year?: number; points: number } | null
  market: { adpRank?: number; ownedPct: number; startedPct: number; auctionValue: number }
  vegas: { teamImpliedPoints: number } | null
  /** ESPN season outlook blurb (NBA). */
  outlook?: string
  news: PlayerNews[]
}

export type DetailState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: PlayerDetail }

function Stat({ label, value, alert }: { label: string; value: string; alert?: boolean }) {
  return (
    <div className={styles.detailStat}>
      <span className={styles.lab}>{label}</span>
      <span className={`${styles.val} ${alert ? styles.injured : ''}`}>{value}</span>
    </div>
  )
}

export function DetailPanel({
  state,
  extra,
  hideAuctionStat,
}: {
  state: DetailState
  extra?: React.ReactNode
  /** Set where the caller already shows this figure rescaled, to avoid two prices. */
  hideAuctionStat?: boolean
}) {
  const span = projectionSpan(String(useParams().sport ?? 'nfl'))
  if (state.status === 'loading') {
    return <div className={styles.detail}><p className={styles.detailNote}>Loading player info…</p></div>
  }
  if (state.status === 'error') {
    return <div className={styles.detail}><p className={styles.detailNote}>Couldn&apos;t load player info: {state.message}</p></div>
  }

  const d = state.data
  const b = d.bio
  return (
    <div className={styles.detail} aria-live="polite">
      {extra}

      <div className={styles.detailGrid}>
        {b.age != null && <Stat label="Age" value={String(b.age)} />}
        {b.yearsExp != null && <Stat label="Exp" value={b.yearsExp === 0 ? 'Rookie' : `${b.yearsExp} yr`} />}
        {b.height && <Stat label="Ht" value={b.height} />}
        {b.weight && <Stat label="Wt" value={`${b.weight} lb`} />}
        {b.jersey && <Stat label="No." value={`#${b.jersey}`} />}
        {b.college && <Stat label="College" value={b.college} />}
        {b.depthChartOrder != null && <Stat label="Depth" value={`${d.pos}${b.depthChartOrder}`} />}
        <Stat label="Status" value={d.injury.status} alert={d.injury.injured || d.injury.status !== 'ACTIVE'} />
        <Stat label="Rostered" value={`${d.market.ownedPct}%`} />
        <Stat label="Started" value={`${d.market.startedPct}%`} />
        {!hideAuctionStat && d.market.auctionValue > 0 && (
          <Stat label="Auction" value={`$${d.market.auctionValue}`} />
        )}
        {d.vegas && <Stat label="Team total" value={d.vegas.teamImpliedPoints.toFixed(1)} />}
      </div>

      {d.projection && (
        <p className={styles.detailLine}>
          Projected {span}: <b>{d.projection.points} FP</b>
          {d.projection.line ? ` — ${d.projection.line}` : ''}
          {d.lastSeason ? ` · ${d.lastSeason.points} FP in ${d.lastSeason.year ?? 'the last completed season'}` : ''}
        </p>
      )}

      {d.outlook && <p className={styles.detailLine}>{d.outlook}</p>}

      <p className={styles.newsHead}>Latest news</p>
      {d.news.length === 0 ? (
        <p className={styles.detailNote}>No recent coverage found.</p>
      ) : (
        d.news.map((n) => (
          <a key={n.url} className={styles.newsItem} href={n.url} target="_blank" rel="noopener noreferrer">
            <span className={styles.newsTitle}>{n.title}</span>
            <span className={styles.newsMeta}>{n.source}</span>
          </a>
        ))
      )}
    </div>
  )
}
