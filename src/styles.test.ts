import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const stylesPath = join(dirname(fileURLToPath(import.meta.url)), 'ui', 'styles.css')
const css = readFileSync(stylesPath, 'utf8')

function extractRuleBlock(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`^${escaped}\\s*\\{([\\s\\S]*?)^\\}`, 'm'))
  assert.ok(match, `expected CSS rule block for ${selector}`)
  return match[1]
}

test('styles.css defines theme-aware --af-accent, --af-muted-bg, and --af-track tokens for dark and light themes', () => {
  const rootBlock = extractRuleBlock(css, ':root')
  const lightBlock = extractRuleBlock(css, 'html.light')

  assert.match(rootBlock, /--af-accent:\s*var\(--orca-accent,\s*#414559\)/)
  assert.match(rootBlock, /--af-muted-bg:\s*var\(--orca-muted,\s*#414559\)/)
  assert.match(rootBlock, /--af-track:\s*color-mix\(in srgb,\s*var\(--af-bg\)\s*70%,\s*#000\)/)

  assert.match(lightBlock, /--af-accent:\s*var\(--orca-accent,\s*#ccd0da\)/)
  assert.match(lightBlock, /--af-muted-bg:\s*var\(--orca-muted,\s*#dce0e8\)/)
  assert.match(lightBlock, /--af-track:\s*color-mix\(in srgb,\s*var\(--af-bg\)/)
  assert.ok(!lightBlock.includes('#414559'), 'html.light must not fall back to dark #414559')
  assert.ok(!lightBlock.includes('#000'), 'html.light must not mix tracks with #000')
})

test('no selector outside :root hardcodes #414559 or mixes --af-bg with #000 in track rules', () => {
  const rootMatch = css.match(/^:root\s*\{[\s\S]*?^\}/m)
  assert.ok(rootMatch, 'expected :root block')
  const outsideRoot = css.slice(0, rootMatch.index) + css.slice((rootMatch.index ?? 0) + rootMatch[0].length)

  assert.ok(
    !outsideRoot.includes('#414559'),
    'no selector outside :root should hardcode dark #414559'
  )
  assert.ok(
    !/var\(--orca-(accent|muted)\s*,/.test(outsideRoot.replace(/^html\.light\s*\{[\s\S]*?^\}/m, '')),
    'selectors outside :root and html.light should use --af-accent/--af-muted-bg instead of raw --orca-accent/--orca-muted fallbacks'
  )

  for (const selector of ['.mini-track', '.bar-track']) {
    const block = extractRuleBlock(css, selector)
    assert.match(block, /background:\s*var\(--af-track\)/, `${selector} should use --af-track`)
    assert.ok(!block.includes('#000'), `${selector} must not mix with #000 directly`)
  }

  for (const selector of ['.nav-item.active', '.btn:hover:not(:disabled)', '.sb-tab.active', '.tier-tab:hover']) {
    const block = extractRuleBlock(css, selector)
    assert.match(block, /var\(--af-accent\)/, `${selector} should reference --af-accent`)
  }

  for (const selector of ['.tag-muted', '.btn', '.link-chip']) {
    const block = extractRuleBlock(css, selector)
    assert.match(block, /var\(--af-muted-bg\)/, `${selector} should reference --af-muted-bg`)
  }
})
