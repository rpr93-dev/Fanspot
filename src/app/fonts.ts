import { Figtree } from 'next/font/google'

// One family for the whole site. Data cells use tabular figures (globals.css),
// so the old condensed display face and the monospace data face are retired;
// the CSS variables keep their names so every existing class still resolves.
const figtree = Figtree({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  variable: '--font-body',
})

export const fontVariables = figtree.variable
