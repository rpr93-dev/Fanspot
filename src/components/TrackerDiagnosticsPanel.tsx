'use client'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-base'
import { ErrorState } from '@/components/feedback'
import { PropTableLegend } from '@/components/PropTableLegend'
import { TRACKED_STAT_LABELS, type TrackerSport } from '@/lib/propTracker'
import type { DiagGroup, DiagRow, TrackerDiagnostics } from '@/lib/trackerDiagnostics'

/**
 * Per-stat diagnostics for one tracker version (SIMULATION ONLY), opened from
 * the PropTracker panel. Read-only view of /api/prop-tracker?diagnostics=1:
 * verified prospective / development-informed groups first, non-verified
 * integrity groups after them, never merged. Descriptive only — no "edge"
 * claims; intervals are shown so a lucky streak reads as one.
 */

const pct = (v: number | null, d = 1) => (v == null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%`)
const plain = (v: number | null, d = 1) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`)
const pts = (v: number | null) => (v == null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(1)}`)
const ci = (lo: number | null, hi: number | null, f: (v: number | null) => string) => (lo == null || hi == null ? 'too few games' : `${f(lo)} to ${f(hi)}`)
/** Colour follows the displayed (rounded) value, so "+0.0" is never green. */
const tone = (v: number | null) => {
  const r = v == null ? 0 : Math.round(v * 1000)
  return r === 0 ? 'text-fs-text' : r > 0 ? 'text-fs-turf' : 'text-fs-red'
}

const GLOSSARY = (baseline: boolean, minGames: number) => [
  { term: 'Bets / eligible', meaning: 'Settled bets the version actually made vs every priced prop it recorded a pick for on a settled game (bets plus the picks it passed on). Rule-based test lines record only their hits, so for them the two match.' },
  { term: 'W-L-P', meaning: 'Wins, losses and pushes on the settled bets. Voids (player did not play) are left out.' },
  { term: 'Win %', meaning: 'Wins / (wins + losses). Pushes are excluded. At typical −110 prices about 52.4% is break-even.' },
  { term: 'ROI', meaning: 'Simulated profit per dollar staked at the locked DraftKings price, flat stake; pushes count as staked.' },
  { term: '95% CI', meaning: `Game-clustered 95% interval for ROI: picks from one game move together, so each game counts as one unit (cluster-robust standard error). Shown only with at least ${minGames} games. An interval that includes 0 means the result is consistent with no edge.` },
  ...(baseline ? [
    { term: 'Unders ROI', meaning: 'ROI of the no-model baseline (bet every under at the locked price) on exactly the same props, same line, as this version’s bets.' },
    { term: 'Diff', meaning: 'This version’s ROI minus the unders baseline on those identical props, in percentage points, with a paired game-clustered 95% interval. This is the comparison that matters: beating zero is easy when unders win; beating the baseline is not. 0.0 pts with an interval of 0.0 to 0.0 means the version bet the same under as the baseline on every matched prop (hover a cell for the same-side count).' },
  ] : []),
  { term: 'Prospective', meaning: 'Verified picks locked live before kickoff for games after Dec 14 2026 23:41 UTC. The only results the models were not designed or diagnosed on.' },
  { term: 'Development-informed', meaning: '2026 results up to that point. They were used to build and diagnose these models, so treat them as a development check, not an unseen test.' },
  { term: 'Excluded', meaning: 'In-sample (calibration or discovery window) or pre-fix records. Kept for audit and shown separately; never part of the verified totals.' },
]

function GroupTable({ g, baseline, version }: { g: DiagGroup; baseline: boolean; version: string }) {
  const total = g.rows.find((r) => r.stat === 'all')
  const id = `diag-${version}-${g.key.replace(/[^a-z0-9]+/gi, '-')}`
  const hasBets = (total?.eligible ?? 0) > 0
  return (
    <div className="min-w-0 rounded border border-fs-line/70 px-2 py-2">
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <h4 id={id} className="text-[12px] font-bold text-fs-text" title={g.title}>{g.label}</h4>
        <span
          className={`text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded ${g.inVerifiedTotals ? 'bg-fs-panel-2 text-fs-muted' : 'bg-fs-red/10 text-fs-red'}`}
          title={g.title}
        >
          {g.inVerifiedTotals ? (g.key === 'prospective' ? 'Verified · prospective' : 'Verified · development-informed') : 'Excluded from verified totals'}
        </span>
        {g.open > 0 ? <span className="text-[11px] text-fs-muted-2">{g.open} bet{g.open === 1 ? '' : 's'} still open</span> : null}
      </div>
      {!hasBets ? (
        <p className="text-[11px] text-fs-muted-2 py-1">
          {g.key === 'prospective' ? 'No settled prospective picks yet — this fills in as games after Dec 14 2026 23:41 UTC settle.' : 'No settled picks in this range.'}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[11px] tabular-nums" aria-labelledby={id}>
            <thead className="text-fs-muted-2 text-left">
              <tr>
                <th scope="col" className="font-normal px-1.5 py-1">Stat</th>
                <th scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap" title="Settled bets made / priced props recorded on settled games">Bets / eligible</th>
                <th scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap" title="Wins-losses-pushes on settled bets">W-L-P</th>
                <th scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap" title="Wins / (wins + losses)">Win %</th>
                <th scope="col" className="font-normal px-1.5 py-1" title="Profit per dollar staked at the locked price">ROI</th>
                <th scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap" title="Game-clustered 95% interval for ROI">95% CI</th>
                {baseline ? <th scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap" title="No-model unders baseline ROI on the identical props">Unders ROI</th> : null}
                {baseline ? <th scope="col" className="font-normal px-1.5 py-1 whitespace-nowrap" title="This version's ROI minus the unders baseline on identical props, percentage points, with a paired game-clustered 95% interval">Diff (95% CI)</th> : null}
              </tr>
            </thead>
            <tbody>
              {g.rows.map((r: DiagRow) => (
                <tr key={r.stat} className={`border-t border-fs-line/60 ${r.stat === 'all' ? 'font-bold' : ''}`}>
                  <th scope="row" className="font-normal px-1.5 py-1 text-left whitespace-nowrap">{r.stat === 'all' ? 'All stats' : TRACKED_STAT_LABELS[r.stat] ?? r.stat}</th>
                  <td className="px-1.5 py-1 font-mono">{r.bets} / {r.eligible}</td>
                  <td className="px-1.5 py-1 font-mono whitespace-nowrap">{r.wins}-{r.losses}-{r.pushes}</td>
                  <td className="px-1.5 py-1 font-mono">{plain(r.winPct)}</td>
                  <td className={`px-1.5 py-1 font-mono ${tone(r.roi)}`}>{pct(r.roi)}</td>
                  <td className="px-1.5 py-1 font-mono whitespace-nowrap text-fs-muted">{r.bets ? ci(r.roiLo, r.roiHi, pct) : '—'}</td>
                  {baseline ? <td className="px-1.5 py-1 font-mono">{r.baseline?.n ? pct(r.baseline.baselineRoi) : '—'}</td> : null}
                  {baseline ? (
                    <td className="px-1.5 py-1 font-mono whitespace-nowrap" title={r.baseline ? `${r.baseline.n} identical props in ${r.baseline.games} games; same side as the baseline on ${r.baseline.sameSide}${r.baseline.unmatched ? `; ${r.baseline.unmatched} bets had no matching baseline record` : ''}` : undefined}>
                      {r.baseline?.n ? <><span className={tone(r.baseline.diff)}>{pts(r.baseline.diff)} pts</span> <span className="text-fs-muted">({ci(r.baseline.diffLo, r.baseline.diffHi, pts)})</span></> : '—'}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export function TrackerDiagnosticsPanel({ sport, version, scope, teamColor, id }: {
  sport: TrackerSport
  version: string
  scope: 'week' | 'season' | 'all'
  teamColor: string
  id: string
}) {
  const [data, setData] = useState<TrackerDiagnostics | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [nonce, setNonce] = useState(0)
  const reqRef = useRef(0)

  useEffect(() => {
    const rid = ++reqRef.current
    setLoading(true)
    const q = new URLSearchParams({ sport, version, scope, diagnostics: '1', limit: '1' })
    apiFetch(`/api/prop-tracker?${q.toString()}`, { signal: AbortSignal.timeout(15000) })
      .then(async (r) => {
        if (!r.ok) throw new Error(`Diagnostics returned ${r.status}`)
        return r.json()
      })
      .then((j: { diagnostics?: TrackerDiagnostics }) => {
        if (rid !== reqRef.current) return
        if (!j.diagnostics) throw new Error('No diagnostics in the response')
        setData(j.diagnostics)
        setError(null)
      })
      .catch((e) => { if (rid === reqRef.current) setError(e?.message ?? 'Diagnostics failed to load') })
      .finally(() => { if (rid === reqRef.current) setLoading(false) })
  }, [sport, version, scope, nonce])

  const baseline = !!data?.baselineVersion
  return (
    <div id={id} className="mt-2" aria-busy={loading}>
      <PropTableLegend
        teamColor={teamColor}
        rows={GLOSSARY(baseline, data?.minCiGames ?? 10)}
        intro={<>Per-stat results for this version and time range. Descriptive only: the intervals are wide, and none of this is evidence of an edge.</>}
      />
      {error && !data ? <ErrorState message={`Diagnostics unavailable: ${error}`} onRetry={() => setNonce((n) => n + 1)} /> : null}
      {error && data ? (
        <div className="mb-2 text-[11px] text-fs-gold flex items-center gap-2" role="status">
          Showing the last loaded diagnostics — refresh failed.
          <button type="button" className="underline" onClick={() => setNonce((n) => n + 1)}>Retry</button>
        </div>
      ) : null}
      {!data && !error ? <p className="text-[11px] text-fs-muted-2 py-2">Loading diagnostics…</p> : null}
      {data ? (
        <>
          <p className="text-[11px] text-fs-muted-2 mb-2">
            {data.baselineVersion
              ? <>Compared with the no-model <span className="text-fs-text">all-unders</span> baseline on identical props (same game, player, stat and line).</>
              : data.baselineNote}
            {' '}Uses the time range above; ignores the stat, side, pool and integrity filters.{loading ? ' Updating…' : ''}
          </p>
          <div className="grid gap-2">
            {data.groups.map((g) => <GroupTable key={g.key} g={g} baseline={baseline} version={version} />)}
          </div>
        </>
      ) : null}
    </div>
  )
}
