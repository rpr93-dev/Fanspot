import Link from 'next/link'
import type { Metadata } from 'next'
import { NewsFeed } from '@/components/NewsFeed'
import { TodayBoard } from '@/components/home/TodayBoard'
import { TodayHeading } from '@/components/home/TodayHeading'
import { ForYou } from '@/components/home/ForYou'
import { SportMotif } from '@/components/SportMotif'
import { sportTheme } from '@/lib/sportTheme'
import type { SportKey } from '@/lib/models'
import { fontVariables } from './fonts'
import { version } from '../../package.json'

export const metadata: Metadata = {
  title: 'Today in Sports - Fanspot',
  description: 'Live scores, news, and fantasy edges across the NFL, NBA, NHL, MLB, and Formula 1.',
}

const leagues = [
  { id: 'nfl', name: 'NFL', fullName: 'National Football League', color: '#013369' },
  { id: 'nba', name: 'NBA', fullName: 'National Basketball Association', color: '#C9082A' },
  { id: 'nhl', name: 'NHL', fullName: 'National Hockey League', color: '#003E7E' },
  { id: 'mlb', name: 'MLB', fullName: 'Major League Baseball', color: '#002D72' },
  { id: 'f1', name: 'F1', fullName: 'Formula 1', color: '#E10600' },
]

export default function HomePage() {
  return (
    <div className={`min-h-screen fs-page ${fontVariables}`}>
      <div className="fs-shell px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
        <header className="mb-6 sm:mb-8">
          <h1 className="fs-title text-4xl sm:text-5xl">
            <TodayHeading />
          </h1>
        </header>

        <div className="grid gap-8 xl:gap-10 lg:grid-cols-[minmax(0,1fr)_22rem] 2xl:grid-cols-[minmax(0,1fr)_26rem] lg:items-start">
          <section aria-label="Today's games" className="min-w-0">
            <TodayBoard />
          </section>

          <aside aria-labelledby="home-stories" className="min-w-0 lg:sticky lg:top-20">
            <div className="flex items-baseline justify-between gap-3 mb-3">
              <h2 id="home-stories" className="fs-title text-2xl">
                Top stories
              </h2>
              <Link href="/news" className="fs-meta hover:text-fs-text">
                All news
              </Link>
            </div>
            <NewsFeed ranking="balanced" limit={10} layout="list" compact initialFilter="all" />
          </aside>
        </div>

        <div className="mt-12 space-y-10">
          <ForYou />

          <section aria-labelledby="home-leagues">
            <h2 id="home-leagues" className="fs-title text-2xl mb-3">
              Leagues
            </h2>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {leagues.map((league) => {
                const theme = sportTheme(league.id as SportKey)
                return (
                  <Link
                    key={league.id}
                    href={`/${league.id}`}
                    className="league-card fs-panel group relative flex items-center gap-3 p-4 text-left transition-all duration-300 hover:-translate-y-1 overflow-hidden"
                    style={{
                      '--tint': theme.accent,
                      '--tint-border': `${theme.accent}55`,
                      '--glow-color': `${theme.accent}60`,
                    } as React.CSSProperties}
                  >
                    <SportMotif
                      motif={theme.motif}
                      color={theme.accent}
                      className="pointer-events-none absolute -right-2 -top-2 h-[130%] w-2/3 opacity-[0.16]"
                    />
                    <img
                      aria-hidden="true"
                      src={`https://a.espncdn.com/i/teamlogos/leagues/500/${league.id}.png`}
                      alt=""
                      className="relative w-10 h-10 object-contain shrink-0"
                      loading="lazy"
                    />
                    <span className="min-w-0 relative">
                      <span className="fs-title text-lg block">{league.name}</span>
                      <span className="fs-meta block truncate">{theme.teamsNoun === 'constructors' ? 'Calendar and standings' : 'Scores and standings'}</span>
                    </span>
                  </Link>
                )
              })}
              <Link
                href="/fantasy"
                className="league-card fs-panel relative flex items-center gap-3 p-4 text-left transition-all duration-300 hover:-translate-y-1 overflow-hidden"
                style={{ '--tint': '#f5c451', '--tint-border': '#f5c45155', '--glow-color': '#f5c45160' } as React.CSSProperties}
              >
                <span aria-hidden="true" className="w-10 h-10 rounded-full grid place-items-center text-lg font-extrabold text-[#0c1320] shrink-0" style={{ background: '#f5c451' }}>
                  F
                </span>
                <span className="min-w-0">
                  <span className="fs-title text-lg block">Fantasy</span>
                  <span className="fs-meta block truncate">Steals and auction values</span>
                </span>
              </Link>
            </div>
          </section>

          <p className="fs-meta">Fanspot v{version}</p>
        </div>
      </div>
    </div>
  )
}
