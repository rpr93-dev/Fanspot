'use client'

import styles from './steals.module.css'

export interface PlayerNews {
  title: string
  url: string
  source: string
  snippet: string
}

export interface PlayerDetailDrivers {
  injuryTier?: string
  injuryDetail?: string
  injurySource?: string
  injuryDesignationKnown?: boolean
  injuryChecked?: boolean
  confidenceDriver?: string
  posPoolSize?: number
  depthChartOrder?: number
}

export interface PlayerDetail {
  playerId: number
  name: string
  pos: string
  team: string
  drivers?: PlayerDetailDrivers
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

/**
 * Human-readable WHY lines from the board-computed driver fields the player route
 * forwards. Pure presentation: every figure comes from the API, nothing is computed here.
 */
function driverLines(d: PlayerDetail): string[] {
  const g = d.drivers
  if (!g) return []
  const lines: string[] = []

  if (g.injuryTier === 'healthy' || g.injuryTier === 'out' || g.injuryTier === 'doubtful' ||
      g.injuryTier === 'questionable' || g.injuryTier === 'probable' || g.injuryTier === 'severe') {
    if (g.injuryDesignationKnown === false) {
      lines.push('Injury: no provider reported a status — absence of a tag is not a clearance.')
    } else {
      const detail = g.injuryDetail ? ` — ${g.injuryDetail}` : ''
      const verify = g.injuryChecked ? ' · headlines cross-checked' : ''
      lines.push(`Injury: ${g.injuryTier}${detail} (source: ${g.injurySource ?? 'espn'}${verify}).`)
    }
  }

  if (g.confidenceDriver) {
    lines.push(`Confidence rests on: ${g.confidenceDriver.toLowerCase()}.`)
  }

  if (g.posPoolSize != null && g.posPoolSize > 0) {
    lines.push(`Ranks are measured within a pool of ${g.posPoolSize} ${d.pos}s passing the board's roster-share gate.`)
  }

  if (g.depthChartOrder != null) {
    lines.push(`Depth chart: ${d.pos}${g.depthChartOrder} on ${d.team}.`)
  }

  return lines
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
  if (state.status === 'loading') {
    return <div className={styles.detail}><p className={styles.detailNote}>Loading player info…</p></div>
  }
  if (state.status === 'error') {
    return <div className={styles.detail}><p className={styles.detailNote}>Couldn&apos;t load player info: {state.message}</p></div>
  }

  const d = state.data
  const b = d.bio
  return (
    <div className={styles.detail}>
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
          Projected <b>{d.projection.points} FP</b>
          {d.projection.line ? ` — ${d.projection.line}` : ''}
          {d.lastSeason ? ` · ${d.lastSeason.points} FP in ${d.lastSeason.year ?? 'the last completed season'}` : ''}
        </p>
      )}

      {driverLines(d).length > 0 && (
        <>
          <p className={styles.newsHead}>Why it ranks where it does</p>
          <ul className={styles.driverList}>
            {driverLines(d).map((line) => (
              <li key={line} className={styles.driverItem}>{line}</li>
            ))}
          </ul>
        </>
      )}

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
