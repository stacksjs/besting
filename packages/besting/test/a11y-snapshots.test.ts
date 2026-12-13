import { assertHtmlAccessible, auditHtmlAccessibility } from '../src/a11y'
import { createTempDir } from '../src/process'
import { assertHtmlSnapshot, assertJsonSnapshot, assertVisualSnapshot } from '../src/snapshots'
import { describe, expect, test } from '../src/test'

describe('Accessibility Auditor (`besting/a11y`)', () => {
  test('passes clean accessible HTML and ignores [x-cloak] elements', () => {
    const html = `
      <html lang="en">
        <head><title>Accessible App</title></head>
        <body>
          <main>
            <h1>Dashboard</h1>
            <h2>Overview</h2>
            <img src="/logo.png" alt="Stacks logo" />
            <label for="email">Email</label>
            <input id="email" type="email" />
            <button>Save</button>
            <a href="/docs">Docs</a>
            <div x-cloak><img src="/template.png" /></div>
          </main>
        </body>
      </html>
    `
    const result = assertHtmlAccessible(html)
    expect(result.passed).toBe(true)
    expect(result.violations).toBeEmpty()
  })

  test('detects missing alt, unlabeled inputs, empty buttons, duplicate IDs, and skipped headings', () => {
    const bad = `
      <html>
        <head></head>
        <body>
          <h1>Title</h1>
          <h3>Skipped h2</h3>
          <img src="/broken.png" />
          <input id="dup" />
          <div id="dup"></div>
          <button></button>
          <a href="/x"></a>
        </body>
      </html>
    `
    const res = auditHtmlAccessibility(bad)
    expect(res.passed).toBe(false)
    const rules = new Set(res.violations.map(v => v.rule))
    expect(rules.has('html-has-lang')).toBe(true)
    expect(rules.has('document-title')).toBe(true)
    expect(rules.has('landmark-main')).toBe(true)
    expect(rules.has('heading-order')).toBe(true)
    expect(rules.has('img-alt')).toBe(true)
    expect(rules.has('label')).toBe(true)
    expect(rules.has('duplicate-id')).toBe(true)
    expect(rules.has('button-name')).toBe(true)
    expect(rules.has('link-name')).toBe(true)
  })
})

describe('Snapshot Engine (`besting/snapshots`)', () => {
  test('creates, compares, diffs, and updates HTML, JSON, and visual snapshots', () => {
    using tmp = createTempDir('besting-snap-')
    const snapDir = tmp.resolve('snaps')

    const created = assertHtmlSnapshot('<div>  <span>Hello</span> </div>', 'card', { snapshotDir: snapDir })
    expect(created.created).toBe(true)

    const matched = assertHtmlSnapshot('<div><span>Hello</span></div>', 'card', { snapshotDir: snapDir })
    expect(matched.passed).toBe(true)
    expect(matched.created).toBe(false)

    expect(() => assertHtmlSnapshot('<div><span>Changed</span></div>', 'card', { snapshotDir: snapDir }))
      .toThrow(/HTML snapshot "card" mismatch/)

    assertJsonSnapshot({ id: 1, name: 'Besting' }, 'meta', { snapshotDir: snapDir })
    assertJsonSnapshot({ id: 1, name: 'Besting' }, 'meta', { snapshotDir: snapDir })

    const imgA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const imgB = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const imgC = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9, 9, 9])
    assertVisualSnapshot(imgA, 'hero', { snapshotDir: snapDir, diffDir: tmp.resolve('diffs') })
    assertVisualSnapshot(imgB, 'hero', { snapshotDir: snapDir, diffDir: tmp.resolve('diffs') })
    expect(() => assertVisualSnapshot(imgC, 'hero', { snapshotDir: snapDir, diffDir: tmp.resolve('diffs') }))
      .toThrow(/Visual snapshot "hero" differed/)
  })
})
