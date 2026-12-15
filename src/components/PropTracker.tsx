'use client'
import { apiFetch } from '@/lib/api-base'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ErrorState } from '@/components/feedback'
import { pickProfit, TRACKED_STAT_LABELS, TRACKER_SPORTS, type TrackerSport, type TrackerPick, type TrackerSummary } from '@/lib/propTracker'
/** Why a pick was not playable (settlement/invalid-reason labels). */
const REASON_LABEL: Record<string, string> = {
  missing_odds: 'No recorded DraftKings price for this side',
  thin_history: 'Too few recent games',
  stale_data: 'Stats data is older than the game window',
  role_uncertain: 'Role/workload uncertain (relief duty or conflicting depth chart)',
  availability_doubtful: 'Questionable/doubtful pregame status',
  extreme_market_disagreement: 'Model and market disagree by more than 15 percentage points — treated as a likely model/data error',
  market_stat_mismatch: 'Book market is a different stat than the model',
  below_ev_threshold: 'Expected value below the playable threshold',
  missing_recorded_odds: 'Prediction existed but no DraftKings odds were recorded before kickoff',
}
import { formatPrice } from '@/lib/propEdge'
import { INTEGRITY_LABELS, integrityLabel } from '@/lib/trackerDiagnostics'
import { TrackerDiagnosticsPanel } from '@/components/TrackerDiagnosticsPanel'

/**
 * Simulated performance tracker shown above the NFL and NBA Prop Model tables
 * (one component, per-sport config in TRACKER_SPORTS — the models are separate).
 * SIMULATION ONLY: hypothetical flat-stake straight bets on the model's
 * published picks at the DraftKings line + odds locked before kickoff.
 * All numbers come from /api/prop-tracker (server-side records); changing
 * the stake only rescales the display.
 */

type Scope = 'week' | 'season' | 'all'
type Pool = 'playable' | 'headline' | 'all'
type Side = 'all' | 'over' | 'under'

interface TrackerResponse {
  summary: TrackerSummary
  history: { total: number; offset: number; rows: TrackerPick[] }
  meta: {
    trackingStart: string | null
    versions: string[]
    latestWeekStart: string | null
    totals: { recorded: number; live: number; backfill: number; excludedMissingOdds: number; excludedWithResult: number; unverified?: number; unverifiedKinds?: string[] }
    /** Evaluation period of the settled picks behind the summary. */
    periods?: { prospective: number; development: number }
  }
}

const money = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toFixed(2)}`
const tone = (v: number | null) => (v == null || v === 0 ? 'text-fs-text' : v > 0 ? 'text-fs-turf' : 'text-fs-red')
const pct = (v: number | null, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`)
const fmtDate = (iso: string | null) => {
  if (!iso) return '—'
  try { return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) } catch { return '—' }
}

function Chips<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      {options.map((o) => (
        <button
          key={o.v}
          type="button"
          aria-pressed={value === o.v}
          onClick={() => onChange(o.v)}
          className={`text-[11px] px-2 py-0.5 rounded border transition-colors ${value === o.v ? 'border-fs-gold text-fs-text bg-fs-gold/10' : 'border-fs-line text-fs-muted hover:text-fs-text'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

function PnlChart({ series, stake }: { series: TrackerSummary['series']; stake: number }) {
  const [hover, setHover] = useState<number | null>(null)
  // Draw in real pixels so axis text stays legible on phones (a fixed
  // viewBox scaled down to ~6px type at 390px wide).
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [W, setW] = useState(600)
  useEffect(() => {
    const el = boxRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((es) => { const w = Math.round(es[0].contentRect.width); if (w > 0) setW(w) })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const H = 120
  const PAD = { l: 60, r: 8, t: 8, b: 16 }
  if (series.length === 0) {
    return <p ref={boxRef as any} className="text-xs text-fs-muted-2 py-6 text-center">No settled picks yet — the line starts at the first settled result.</p>
  }
  const pts = [{ cumulative: 0, at: series[0].at, id: 'start' }, ...series]
  const vals = pts.map((p) => p.cumulative)
  const lo = Math.min(0, ...vals)
  const hi = Math.max(0, ...vals)
  const span = hi - lo || stake
  const x = (i: number) => PAD.l + (i / Math.max(pts.length - 1, 1)) * (W - PAD.l - PAD.r)
  const y = (v: number) => PAD.t + (1 - (v - lo) / span) * (H - PAD.t - PAD.b)
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.cumulative).toFixed(1)}`).join(' ')
  const last = vals[vals.length - 1]
  const stroke = last > 0 ? 'var(--color-fs-turf)' : last < 0 ? 'var(--color-fs-red)' : 'var(--color-fs-muted-2)'
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - r.left) / r.width) * W
    const i = Math.round(((px - PAD.l) / (W - PAD.l - PAD.r)) * (pts.length - 1))
    setHover(Math.min(pts.length - 1, Math.max(0, i)))
  }
  const h = hover != null ? pts[hover] : null
  return (
    <div ref={boxRef} className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-[120px]"
        role="img"
        aria-label={`Cumulative simulated profit over ${series.length} settled picks, ending at ${money(last)}`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {[hi, 0, lo].filter((v, i, a) => a.indexOf(v) === i).map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--color-fs-line, #2a332c)" strokeWidth={v === 0 ? 1.5 : 1} strokeDasharray={v === 0 ? undefined : '2 4'} />
            <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" className="fill-fs-muted-2" fontSize="10">{v === 0 ? '$0' : money(v)}</text>
          </g>
        ))}
        <path d={d} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {h ? (
          <>
            <line x1={x(hover!)} x2={x(hover!)} y1={PAD.t} y2={H - PAD.b} stroke="var(--color-fs-muted-2)" strokeWidth={1} />
            <circle cx={x(hover!)} cy={y(h.cumulative)} r={4} fill={stroke} stroke="var(--color-fs-bg)" strokeWidth={2} />
          </>
        ) : null}
      </svg>
      {h ? (
        <div className="pointer-events-none absolute top-0 right-0 rounded px-2 py-1 text-[11px] bg-fs-panel-2 border border-fs-line">
          <span className="text-fs-muted-2">{hover === 0 ? 'Start' : `Pick ${hover} · ${fmtDate(h.at)}`}</span>{' '}
          <span className={`font-mono tabular-nums ${tone(h.cumulative)}`}>{money(h.cumulative)}</span>
        </div>
      ) : null}
    </div>
  )
}

export function PropTracker({ sport = 'nfl', version: displayedVersion, teamColor }: { sport?: TrackerSport; version?: string; teamColor: string }) {
  const cfg = TRACKER_SPORTS[sport]
  const initial = displayedVersion && cfg.versions.some((o) => o.v === displayedVersion) ? displayedVersion : cfg.defaultVersion
  const [version, setVersion] = useState<string>(initial)
  const [verified, setVerified] = useState<'1' | '0'>('1')
  useEffect(() => { setVersion(initial) }, [initial])
  const [scope, setScope] = useState<Scope>('season')
  const [pool, setPool] = useState<Pool>('playable')
  const [stat, setStat] = useState<string>('all')
  const [side, setSide] = useState<Side>('all')
  const [stake, setStake] = useState(100)
  const [stakeText, setStakeText] = useState('100')
  const [open, setOpen] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)
  const [page, setPage] = useState(0)
  const [data, setData] = useState<TrackerResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [nonce, setNonce] = useState(0)
  const reqRef = useRef(0)
  const LIMIT = 25

  useEffect(() => { setPage(0) }, [sport, version, scope, pool, stat, side, verified])
  useEffect(() => {
    const id = ++reqRef.current
    setLoading(true)
    const q = new URLSearchParams({ sport, version, scope, pool, stat, side, verified, stake: String(stake), offset: String(page * LIMIT), limit: String(LIMIT) })
    apiFetch(`/api/prop-tracker?${q.toString()}`, { signal: AbortSignal.timeout(15000) })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Tracker returned ${r.status}`)
        return r.json()
      })
      .then((j: TrackerResponse) => { if (id === reqRef.current) { setData(j); setError(null) } })
      .catch((e) => { if (id === reqRef.current) setError(e?.message ?? 'Tracker failed to load') })
      .finally(() => { if (id === reqRef.current) setLoading(false) })
  }, [sport, version, scope, pool, stat, side, verified, stake, page, nonce])

  const commitStake = () => {
    const v = Number(stakeText)
    if (Number.isFinite(v) && v > 0 && v <= 100000) setStake(Math.round(v * 100) / 100)
    else setStakeText(String(stake))
  }

  const s = data?.summary
  const tiles = useMemo(() => s ? [
    { k: 'Record', v: `${s.wins}-${s.losses}${s.pushes ? `-${s.pushes}` : ''}`, t: 'Wins-losses-pushes on settled picks' },
    { k: 'Win %', v: pct(s.winPct), t: 'Wins / (wins + losses); pushes excluded' },
    { k: 'ROI', v: pct(s.roi), t: 'Net profit / total staked on settled non-void picks (pushes count in the denominator)', tone: s.roi },
    { k: 'Wagered', v: `$${s.staked.toFixed(0)}`, t: 'Hypothetical stake on settled non-void picks' },
    { k: 'Settled', v: String(s.settled), t: 'Won + lost + pushed' },
    { k: 'Pending', v: `${s.pending + s.awaiting}`, t: `${s.pending} pending, ${s.awaiting} awaiting verification · $${s.pendingExposure.toFixed(0)} exposure` },
  ] : [], [s])

  const per = data?.meta.periods
  const periodBadge = !per || per.prospective + per.development === 0 ? null
    : per.prospective === 0
      ? { text: '2026 · development-informed', title: '2026 to date was used to design and diagnose these models: a development check, not an unseen test. Prospective results start with games after Dec 14 2026 23:41 UTC.' }
      : per.development === 0
        ? { text: 'Prospective', title: 'Verified picks locked live before kickoff for games after Dec 14 2026 23:41 UTC.' }
        : { text: `Mixed: ${per.prospective} prospective · ${per.development} development-informed`, title: 'This range mixes prospective picks (games after Dec 14 2026 23:41 UTC) with development-informed 2026 picks. Open Diagnostics to see them separately.' }
  const kinds = data?.meta.totals.unverifiedKinds ?? []

  if (error && !data) {
    return (
      <section aria-labelledby="prop-tracker-h" className="mt-4">
        <p id="prop-tracker-h" className="fs-eyebrow mb-2">Simulated performance</p>
        <ErrorState message={`Simulated tracker unavailable: ${error}`} onRetry={() => setNonce((n) => n + 1)} />
      </section>
    )
  }

  return (
    <section aria-labelledby="prop-tracker-h" className="mt-4 rounded-lg px-3 py-3" style={{ backgroundColor: `${teamColor}0a`, border: `1px solid ${teamColor}1c` }}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2">
          <p id="prop-tracker-h" className="fs-eyebrow" style={{ '--tint': teamColor } as React.CSSProperties}>Simulated performance</p>
          <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-fs-gold/15 text-fs-gold" title="Hypothetical results only. No real bets are placed.">Simulation · not real bets</span>
        </div>
        <div className="flex items-center gap-3">
          <Chips label="Model version" value={version} onChange={setVersion} options={cfg.versions.map((o) => ({ v: o.v, label: o.label }))} />
          <label className="flex items-center gap-1 text-[11px] text-fs-muted">
            Stake $
            <input
              inputMode="decimal"
              aria-label="Hypothetical stake per pick in dollars"
              className="w-16 bg-transparent font-mono tabular-nums text-fs-text px-1 py-0.5 rounded border border-fs-line focus:border-fs-gold focus:outline-none"
              value={stakeText}
              onChange={(e) => setStakeText(e.target.value)}
              onBlur={commitStake}
              onKeyDown={(e) => { if (e.key === 'Enter') commitStake() }}
            />
            <span className="text-fs-muted-2">/ pick</span>
          </label>
        </div>
      </div>

      {error && data ? (
        <div className="mb-2 text-[11px] text-fs-gold flex items-center gap-2" role="status">
          Showing the last loaded figures — refresh failed.
          <button type="button" className="underline" onClick={() => setNonce((n) => n + 1)}>Retry</button>
        </div>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,15rem)_minmax(0,1fr)] items-start">
        <div>
          <p className="text-[11px] text-fs-muted-2">Net profit / loss {loading ? '· updating…' : ''}</p>
          {periodBadge ? (
            <p className="mt-0.5 text-[10px] uppercase tracking-wide text-fs-muted" title={periodBadge.title}>{periodBadge.text}</p>
          ) : null}
          <p className={`text-3xl font-bold font-mono tabular-nums ${tone(s?.net ?? null)}`} aria-live="polite">{s ? money(s.net) : '—'}</p>
          <dl className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1.5">
            {tiles.map((tl) => (
              <div key={tl.k} title={tl.t}>
                <dt className="text-[10px] uppercase tracking-wide text-fs-muted-2">{tl.k}</dt>
                <dd className={`text-sm font-mono tabular-nums ${'tone' in tl ? tone(tl.tone ?? null) : 'text-fs-text'}`}>{tl.v}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="min-w-0">
          {s ? <PnlChart series={s.series} stake={stake} /> : <div className="h-[120px]" />}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <Chips label="Time range" value={scope} onChange={setScope} options={[{ v: 'week', label: 'This week' }, { v: 'season', label: 'Season' }, { v: 'all', label: 'All history' }]} />
        <Chips label="Pick pool" value={pool} onChange={setPool} options={[{ v: 'playable', label: 'All playable' }, { v: 'headline', label: 'Headline only' }, { v: 'all', label: 'Incl. invalidated' }]} />
        <Chips label="Record integrity" value={verified} onChange={setVerified} options={[{ v: '1', label: 'Verified only' }, { v: '0', label: 'Incl. unverified' }]} />
        <Chips label="Side" value={side} onChange={setSide} options={[{ v: 'all', label: 'Over + Under' }, { v: 'over', label: 'Overs' }, { v: 'under', label: 'Unders' }]} />
        <label className="text-[11px] text-fs-muted flex items-center gap-1">
          Stat
          <select aria-label="Statistical category" value={stat} onChange={(e) => setStat(e.target.value)} className="bg-fs-panel text-fs-text text-[11px] rounded border border-fs-line px-1 py-0.5">
            <option value="all">All</option>
            {cfg.stats.map((k) => <option key={k} value={k}>{TRACKED_STAT_LABELS[k] ?? k}</option>)}
          </select>
        </label>
      </div>

      <p className="mt-2 text-[11px] text-fs-muted-2">
        {sport.toUpperCase()} {(cfg.versions.find((o) => o.v === version)?.label ?? version).replace(' (standard)', '')} · tracking since {fmtDate(data?.meta.trackingStart ?? null)} · ${stake} flat stake at the recorded DraftKings line and odds, locked before {cfg.start}
        {data && data.meta.totals.backfill > 0 ? <> · {data.meta.totals.backfill} replayed from banked pre-{cfg.start} DraftKings captures (backfill)</> : null}
        {s && s.settled > 0 ? <> · at a standardized −110 the same picks would be <span className={tone(s.netAtMinus110)}>{money(s.netAtMinus110)}</span> (estimate)</> : null}
        {data && data.meta.totals.excludedMissingOdds > 0 ? <> · {data.meta.totals.excludedMissingOdds} prediction{data.meta.totals.excludedMissingOdds === 1 ? '' : 's'} had no recorded odds and are excluded</> : null}
        {pool === 'all' ? ' · includes invalidated picks (not part of the default simulation)' : ''}
        {data && (data.meta.totals.unverified ?? 0) > 0 ? (
          <> · {data.meta.totals.unverified} pick{data.meta.totals.unverified === 1 ? '' : 's'} flagged <span title={kinds.map((k) => INTEGRITY_LABELS[k]?.title ?? k).join(' ') || 'Not a verified record.'}>{kinds.length ? kinds.map((k) => integrityLabel(k).toLowerCase()).join(' / ') : 'not verified'}</span>{verified === '1' ? ' and excluded' : ' — included in these totals'}</>
        ) : null}
      </p>

      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        <button type="button" aria-expanded={diagOpen} aria-controls={`prop-tracker-diag-${sport}`} onClick={() => setDiagOpen((o) => !o)} className="text-[11px] text-fs-gold hover:underline">
          {diagOpen ? 'Hide' : 'Show'} diagnostics by stat
        </button>
        <button type="button" aria-expanded={open} aria-controls="prop-tracker-history" onClick={() => setOpen((o) => !o)} className="text-[11px] text-fs-gold hover:underline">
          {open ? 'Hide' : 'Show'} pick history{data ? ` (${data.history.total})` : ''}
        </button>
      </div>
      {diagOpen ? <TrackerDiagnosticsPanel id={`prop-tracker-diag-${sport}`} sport={sport} version={version} scope={scope} teamColor={teamColor} /> : null}
      {open && data ? (
        <div id="prop-tracker-history" className="mt-2 overflow-x-auto">
          <table className="w-full text-[11px] tabular-nums">
            <caption className="sr-only">Simulated pick history</caption>
            <thead className="text-fs-muted-2 text-left">
              <tr>
                {['Game', 'Player', 'Stat', 'Pick', 'Proj', 'Line', 'Odds', 'Actual', 'Status', 'Stake', 'P/L', 'Ver'].map((h) => <th key={h} scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap">{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {data.history.rows.map((p) => {
                const profit = pickProfit(p, stake)
                const why = [...(p.invalidReasons ?? [])].map((r) => REASON_LABEL[r] ?? r).join('; ')
                return (
                  <tr key={p.id} className="border-t border-fs-line/60" title={`Predicted ${p.predictionAt} · odds captured ${p.oddsAt ?? '—'}${why ? ` · ${why}` : ''}${p.settlement?.note ? ` · ${p.settlement.note}` : ''}`}>
                    <td className="px-1.5 py-1 whitespace-nowrap">{(p.teams ?? []).join(' v ')} {fmtDate(p.kickoff)}</td>
                    <td className="px-1.5 py-1 whitespace-nowrap">{p.player}{p.headline ? <span className="ml-1 text-fs-gold" title="Headline pick">★</span> : null}</td>
                    <td className="px-1.5 py-1">{TRACKED_STAT_LABELS[p.stat] ?? p.stat}</td>
                    <td className="px-1.5 py-1 uppercase">{p.side ?? '—'}{!p.playable ? <span className="ml-1 text-fs-muted-2 normal-case">(invalid)</span> : null}</td>
                    <td className="px-1.5 py-1 font-mono">{p.projection.toFixed(1)}</td>
                    <td className="px-1.5 py-1 font-mono">{p.line ?? '—'}</td>
                    <td className="px-1.5 py-1 font-mono">{formatPrice(p.odds)}</td>
                    <td className="px-1.5 py-1 font-mono">{p.actual ?? '—'}</td>
                    <td className="px-1.5 py-1 whitespace-nowrap">{p.status.replace('_', ' ')}</td>
                    <td className="px-1.5 py-1 font-mono">${stake}</td>
                    <td className={`px-1.5 py-1 font-mono ${tone(profit)}`}>{profit == null ? '—' : money(profit)}</td>
                    <td className="px-1.5 py-1 uppercase">{p.modelVersion}</td>
                  </tr>
                )
              })}
              {data.history.rows.length === 0 ? (
                <tr><td colSpan={12} className="px-1.5 py-3 text-center text-fs-muted-2">No picks recorded for this filter yet.</td></tr>
              ) : null}
            </tbody>
          </table>
          {data.history.total > LIMIT ? (
            <div className="flex items-center gap-2 mt-1 text-[11px]">
              <button type="button" disabled={page === 0} onClick={() => setPage((p) => p - 1)} className="px-2 py-0.5 rounded border border-fs-line disabled:opacity-40">Prev</button>
              <span className="text-fs-muted-2">{page * LIMIT + 1}–{Math.min((page + 1) * LIMIT, data.history.total)} of {data.history.total}</span>
              <button type="button" disabled={(page + 1) * LIMIT >= data.history.total} onClick={() => setPage((p) => p + 1)} className="px-2 py-0.5 rounded border border-fs-line disabled:opacity-40">Next</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
