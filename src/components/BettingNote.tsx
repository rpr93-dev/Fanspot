/** Marks results that come from the model's simulated picks, never from real bets. */
export function SimulationTag() {
  return (
    <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-fs-gold/15 text-fs-gold" title="Hypothetical results only. No real bets are placed.">
      Simulation · not real bets
    </span>
  )
}

/** Helpline number from ncpgambling.org, checked 2026-12-21 (1-800-MY-RESET = 1-800-697-3738). */
export function BettingNote({ className = '' }: { className?: string }) {
  return (
    <p className={`fs-meta ${className}`}>
      For information only. Most US states require you to be 21+ to bet. Gambling problem? Call or text{' '}
      <a href="tel:+18006973738" className="underline underline-offset-2 whitespace-nowrap">1-800-MY-RESET</a>.
    </p>
  )
}
