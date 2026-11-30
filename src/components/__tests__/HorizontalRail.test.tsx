import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { HorizontalRail } from '../HorizontalRail'

/**
 * FS-07: a page can carry several rails, so the arrow buttons must name the
 * section they scroll ("Previous NBA games") rather than a generic direction.
 */
describe('HorizontalRail navigation names', () => {
  it('names each arrow after the section it scrolls', () => {
    const html = renderToStaticMarkup(
      <HorizontalRail ariaLabel="NBA games for today" navLabel="NBA games">
        <div role="listitem">card</div>
      </HorizontalRail>,
    )
    expect(html).toContain('aria-label="Previous NBA games"')
    expect(html).toContain('aria-label="Next NBA games"')
  })

  it('falls back to the list label when no navLabel is given', () => {
    const html = renderToStaticMarkup(
      <HorizontalRail ariaLabel="Recent finals">
        <div role="listitem">card</div>
      </HorizontalRail>,
    )
    expect(html).toContain('aria-label="Previous Recent finals"')
    expect(html).toContain('aria-label="Next Recent finals"')
  })

  it('keeps both arrows inert at the scroll limits until there is overflow', () => {
    const html = renderToStaticMarkup(
      <HorizontalRail navLabel="NBA games">
        <div role="listitem">card</div>
      </HorizontalRail>,
    )
    // Nothing measured yet (no overflow): both arrows are disabled and out of
    // the tab order, so keyboard users only reach arrows that can act.
    expect((html.match(/disabled=""/g) ?? []).length).toBe(2)
    expect((html.match(/tabindex="-1"/g) ?? []).length).toBe(2)
  })
})
