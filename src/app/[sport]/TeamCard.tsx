'use client'

import Link from 'next/link'
import { useState } from 'react'
import { type Team } from '@/data/teams'
import { teamLogoUrl } from '@/lib/teamLogo'
import { teamAccent, teamAccent2 } from '@/lib/teamColor'

/**
 * One club in the hub's team grid: big crest, team name set large, and a clear
 * conference · division pill. Team colour drives the hover ring and crest
 * backdrop so each card reads as that club.
 */
export default function TeamCard({ team, sport, index = 0 }: { team: Team; sport: string; index?: number }) {
  const [logoFailed, setLogoFailed] = useState(false)
  const url = teamLogoUrl(team)
  const accent = teamAccent(team.sport, team.id) ?? team.colors.primary
  const accent2 = teamAccent2(team.sport, team.id) ?? accent

  return (
    <Link
      href={`/${sport}/${team.id}`}
      className="group hover-card fs-panel relative rounded-xl p-4 sm:p-5 overflow-hidden animate-fade-in"
      style={
        {
          '--tint': accent,
          '--tint-border': `${accent}30`,
          '--card-color': accent,
          animationDelay: `${Math.min(index, 12) * 35}ms`,
        } as React.CSSProperties
      }
    >
      <span
        aria-hidden="true"
        className="absolute left-0 top-0 h-full w-1.5"
        style={{ background: `linear-gradient(180deg, ${accent}, ${accent2})` }}
      />
      <div className="flex items-center gap-4 text-left pl-1">
        <span
          className="w-16 h-16 shrink-0 grid place-items-center rounded-xl border"
          style={{ background: `linear-gradient(135deg, ${accent}33, ${accent2}1a)`, borderColor: `${accent}40` }}
        >
          {logoFailed ? (
            <span className="fs-title text-lg" style={{ color: accent }}>
              {team.abbreviation}
            </span>
          ) : (
            <img
              src={url}
              alt=""
              className="w-11 h-11 object-contain"
              loading="lazy"
              onError={() => setLogoFailed(true)}
            />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="fs-title text-lg leading-tight truncate group-hover:text-white">{team.name}</h2>
          <p className="mt-1.5 inline-flex items-center gap-1.5 text-xs text-fs-muted-2">
            <span className="px-2 py-0.5 rounded-full font-semibold" style={{ backgroundColor: `${accent}26`, color: accent }}>
              {team.conference}
            </span>
            <span>{team.division}</span>
          </p>
        </div>
        <span
          className="fs-meta shrink-0 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity"
          style={{ color: accent }}
        >
          &rarr;
        </span>
      </div>
    </Link>
  )
}
