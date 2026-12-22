'use client'
import { PlayerHeadshot } from '@/components/PlayerHeadshot'
import { useParams } from 'next/navigation'
import { apiFetch } from '@/lib/api-base'

import { useCallback, useEffect, useState } from 'react'
import { DetailPanel, type DetailState, type PlayerDetail } from './PlayerDetailPanel'
import { boardConfigFor, EMPTY_BOARD, formatBoardValue, projectionSpan } from './board-config'
import styles from './steals.module.css'

interface AuctionRow {
  playerId: number
  name: string
  pos: string
  team: string
  projectedPoints: number
  vorp: number
  value: number
  market: number | null
  surplus: number | null
  posRank: number
  injuryTier: string
  injuryDetail?: string
  suspended?: boolean
  eligible?: string[]
  valueUnit?: 'pts' | 'z'
  statLine?: string
}

interface Assumptions {
  budget: number
  teams: number
  rosterSize: number
  totalMoney: number
  discretionary: number
  dollarsPerPoint: number
  replacementLevels: Record<string, number>
  marketUnavailable: boolean
}

interface AuctionResponse {
  rows: AuctionRow[]
  injuryWatch: AuctionRow[]
  total: number
  assumptions: Assumptions
  methodology: string
}

const PAGE_SIZE = 40

function money(n: number | null): string {
  return n == null ? '—' : `$${n.toFixed(0)}`
}

function Row({
  row,
  open,
  detail,
  onToggle,
  meta,
}: {
  row: AuctionRow
  open: boolean
  detail?: DetailState
  onToggle: () => void
  meta?: string
}) {
  const boardSport = String(useParams().sport ?? 'nfl')
  const z = row.valueUnit === 'z'
  // Short on purpose: the line is clipped on phones.
  const unit = z ? 'z value' : projectionSpan(boardSport) === 'rest of season' ? 'pts left' : 'proj'
  const proj = `${formatBoardValue(row.projectedPoints, row.valueUnit)} ${unit}`
  // NBA eligibility is a filter on one league-wide pool, so replacement is league-wide too.
  const replacementWho = row.eligible ? 'player the league rosters' : `startable ${row.pos}`
  return (
    <>
      <div
        id={`auction-${row.playerId}`}
        className={`${styles.auctionRow} ${styles.clickable} ${open ? styles.open : ''}`}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onToggle()
          }
        }}
        role="button"
        tabIndex={0}
        aria-expanded={open}
      >
        <span className={styles.auctionName}>
          <b className="inline-flex items-center gap-2">
            <PlayerHeadshot sport={boardSport} athleteId={row.playerId > 0 ? row.playerId : null} name={row.name} size={28} />
            {row.name}
          </b>
          <em>
            {row.pos} · {row.team} · {meta ?? proj}
          </em>
          {row.statLine && <span className={styles.statLine}>{row.statLine}</span>}
        </span>
        <span className={styles.auctionValue}>{money(row.value)}</span>
        <span className={styles.auctionMarket}>{money(row.market)}</span>
        <span
          className={
            row.surplus == null ? styles.auctionFlat : row.surplus > 0 ? styles.auctionUp : styles.auctionDown
          }
        >
          {row.surplus == null ? '—' : `${row.surplus > 0 ? '+' : ''}$${Math.abs(row.surplus).toFixed(0)}`}
        </span>
      </div>

      {open && detail && (
        <DetailPanel
          state={detail}
          hideAuctionStat
          extra={
            <p className={styles.detailLine}>
              Worth <b>{money(row.value)}</b> here — {z ? row.vorp.toFixed(1) : row.vorp.toFixed(0)}{' '}
              {z ? 'z of value' : 'points'} above the last {replacementWho}.{' '}
              {row.market == null
                ? 'No market price published, so there is nothing to compare it against.'
                : `Going for ${money(row.market)} — ESPN's average winning bid, rescaled to your league's money — so the model expects ${
                    (row.surplus ?? 0) > 0 ? 'a discount' : 'a premium'
                  } of $${Math.abs(row.surplus ?? 0).toFixed(0)}.`}
            </p>
          }
        />
      )}
    </>
  )
}

export default function AuctionBoard({ sport, teamFilter }: { sport: string; teamFilter: string | null }) {
  const cfg = boardConfigFor(sport)
  const [budget, setBudget] = useState(200)
  const [teams, setTeams] = useState(12)
  const [rosterSize, setRosterSize] = useState(cfg.defaultRosterSize)
  const [scoring, setScoring] = useState(cfg.defaultScoring)
  const [pos, setPos] = useState('ALL')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')

  const [data, setData] = useState<AuctionResponse | null>(null)
  const [rows, setRows] = useState<AuctionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [openPlayer, setOpenPlayer] = useState<number | null>(null)
  const [details, setDetails] = useState<Record<number, DetailState>>({})

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 250)
    return () => clearTimeout(t)
  }, [search])

  const buildUrl = useCallback(
    (offset: number) => {
      const q = new URLSearchParams({
        budget: String(budget),
        teams: String(teams),
        rosterSize: String(rosterSize),
        scoring,
        pos,
        limit: String(PAGE_SIZE),
        offset: String(offset),
      })
      if (teamFilter) q.set('team', teamFilter)
      if (debouncedSearch) q.set('search', debouncedSearch)
      return `/api/fantasy/auction/${sport}?${q.toString()}`
    },
    [sport, budget, teams, rosterSize, scoring, pos, teamFilter, debouncedSearch],
  )

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setMoreError(null)
    apiFetch(buildUrl(0), { signal: AbortSignal.timeout(60000) })
      .then(async (r) => {
        const json = await r.json()
        if (!r.ok) throw new Error(json.message ?? json.error ?? 'Request failed')
        return json as AuctionResponse
      })
      .then((json) => {
        if (cancelled) return
        setData(json)
        setRows(json.rows)
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Failed to load auction values')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [buildUrl, reloadKey])

  async function loadMore() {
    setLoadingMore(true)
    setMoreError(null)
    try {
      const r = await apiFetch(buildUrl(rows.length), { signal: AbortSignal.timeout(60000) })
      const json = (await r.json()) as AuctionResponse & { message?: string; error?: string }
      if (!r.ok) throw new Error(json.message ?? json.error ?? 'Request failed')
      setRows((prev) => [...prev, ...json.rows])
    } catch (e) {
      setMoreError(e instanceof Error ? e.message : 'Could not load more players.')
    } finally {
      setLoadingMore(false)
    }
  }

  async function togglePlayer(playerId: number) {
    if (openPlayer === playerId) {
      setOpenPlayer(null)
      return
    }
    setOpenPlayer(playerId)
    if (details[playerId]?.status === 'ready') return

    setDetails((prev) => ({ ...prev, [playerId]: { status: 'loading' } }))
    try {
      const res = await apiFetch(`/api/fantasy/player/${sport}/${playerId}`, {
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body.message || body.error || `HTTP ${res.status}`)
      }
      const detail: PlayerDetail = await res.json()
      setDetails((prev) => ({ ...prev, [playerId]: { status: 'ready', data: detail } }))
    } catch (err) {
      setDetails((prev) => ({
        ...prev,
        [playerId]: { status: 'error', message: err instanceof Error ? err.message : 'unknown error' },
      }))
    }
  }

  const a = data?.assumptions
  const unitWord = cfg.overall && scoring === 'category' ? 'z of value' : 'point'

  return (
    <div className={styles.layout}>
      <div className={styles.main}>
      <div className={styles.stickybar}>
        <div className={styles.controls}>
          <div className={styles.postabs}>
            {cfg.positions.map((p) => (
              <button
                key={p}
                type="button"
                className={pos === p ? styles.active : undefined}
                aria-pressed={pos === p}
                onClick={() => setPos(p)}
              >
                {p}
              </button>
            ))}
          </div>
          <input
            className={styles.search}
            placeholder="Search player…"
            aria-label="Search players"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className={styles.spacer} />
          <select className={styles.select} aria-label="Scoring format" value={scoring} onChange={(e) => setScoring(e.target.value)}>
            {cfg.scoring.map((s) => (
              <option key={s.value} value={s.value}>Scoring: {s.label}</option>
            ))}
          </select>
          <label className={styles.numField}>
            Budget
            <input
              type="number"
              min={10}
              max={1000}
              value={budget}
              onChange={(e) => setBudget(Number(e.target.value) || 0)}
            />
          </label>
          <label className={styles.numField}>
            Teams
            <input
              type="number"
              min={2}
              max={20}
              value={teams}
              onChange={(e) => setTeams(Number(e.target.value) || 0)}
            />
          </label>
          <label className={styles.numField}>
            Roster
            <input
              type="number"
              min={1}
              max={cfg.overall ? 25 : 40}
              value={rosterSize}
              onChange={(e) => setRosterSize(Number(e.target.value) || 0)}
            />
          </label>
        </div>

        {a && (
          <p className={styles.assumptionLine}>
            ${a.totalMoney.toLocaleString()} across {a.teams} teams · ${a.discretionary.toLocaleString()} left to
            bid with after the $1-per-slot floor · ${a.dollarsPerPoint.toFixed(2)} per {unitWord} above replacement
          </p>
        )}
      </div>

      <p className={styles.countLine}>
        {loading
          ? 'Loading…'
          : `Showing ${rows.length} of ${data?.total ?? 0}${teamFilter ? ` · ${teamFilter} only` : ''}`}
      </p>

      {error && (
        <div className={styles.error}>
          {error}
          <button type="button" onClick={() => setReloadKey((k) => k + 1)}>Retry</button>
        </div>
      )}

      {loading && !error && (
        <div>
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className={styles.skeleton} />
          ))}
        </div>
      )}

      {!loading && !error && rows.length === 0 && <p className={styles.empty}>{EMPTY_BOARD}</p>}

      {!loading && !error && rows.length > 0 && (
        <div className={styles.auctionTable}>
          <div className={styles.auctionHead}>
            <span>Player</span>
            <span>Worth</span>
            <span>Going for</span>
            <span>Difference</span>
          </div>
          {rows.map((r) => (
            <Row
              key={r.playerId}
              row={r}
              open={openPlayer === r.playerId}
              detail={details[r.playerId]}
              onToggle={() => togglePlayer(r.playerId)}
            />
          ))}
        </div>
      )}

      {!loading && !error && data && rows.length < data.total && (
        <>
          <button type="button" className={styles.loadmore} onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? 'Loading…' : `Show ${Math.min(PAGE_SIZE, data.total - rows.length)} more`}
          </button>
          {moreError && (
            <p className={styles.error}>
              {moreError}{' '}
              <button type="button" onClick={loadMore}>Retry</button>
            </p>
          )}
        </>
      )}
      </div>

      <aside className={styles.aside} aria-label="League assumptions and availability watch">
      {a && (
        <section className={styles.asideCard}>
          <h2>Your league</h2>
          <p>
            <b>${a.totalMoney.toLocaleString()}</b> across {a.teams} teams × {a.rosterSize} roster spots.
          </p>
          <p>
            Replacement level:{' '}
            {Object.entries(a.replacementLevels)
              .map(([k, v]) => `${k === 'ALL' ? 'league-wide' : k} ${formatBoardValue(v, cfg.overall && scoring === 'category' ? 'z' : 'pts')}`)
              .join(' · ')}
          </p>
          <p>Every rostered player costs at least $1; the rest is split by value above replacement.</p>
        </section>
      )}

      {!loading && data && data.injuryWatch.length > 0 && (
        <section className={styles.injurySection}>
          <h2 className={styles.newsHead}>Availability watch</h2>
          <p className={styles.assumptionLine}>
            Priced, but held out of the ranking above: a collapsed market price on an injured or suspended player
            reads as a bargain when it is the opposite.
          </p>
          <div className={styles.auctionTable}>
            {data.injuryWatch.map((r) => (
              <Row
                key={r.playerId}
                row={r}
                meta={r.suspended ? 'suspended' : (r.injuryDetail ?? r.injuryTier)}
                open={openPlayer === r.playerId}
                detail={details[r.playerId]}
                onToggle={() => togglePlayer(r.playerId)}
              />
            ))}
          </div>
        </section>
      )}

      {data && (
        <p className={styles.methodology} title={data.methodology}>
          Modelled values, not quoted prices. {a?.marketUnavailable ? 'No market prices available for comparison.' : 'Market is ESPN’s average winning bid, rescaled to this league’s money.'}
        </p>
      )}
      </aside>
    </div>
  )
}
