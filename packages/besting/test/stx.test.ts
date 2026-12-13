import { createTempDir } from '../src/process'
import { CompiledStxScreen, stx } from '../src/stx'
import { describe, expect, test } from '../src/test'

describe('First-Class STX Testing Suite (`besting/stx`)', () => {
  test('mounts, renders, updates props, checks a11y, and snapshots STX components', async () => {
    using tmp = createTempDir('besting-stx-')
    const template = `
      <script server>
        const badge = 'PRO'
      </script>
      <section class="card">
        <h1>{{ title }}</h1>
        <span class="badge">{{ badge }}</span>
        <slot name="subtitle" />
        <ul>
          @foreach(items as item)
            <li>{{ item }}</li>
          @endforeach
        </ul>
        <HeavyChart />
        <button data-testid="save-btn">Save</button>
      </section>
    `

    await using view = await stx.mount(template, {
      props: { title: 'Billing', items: ['Plan A', 'Plan B'] },
      slots: { subtitle: '<p>Manage seats</p>' },
      stubs: { HeavyChart: true },
    })

    view
      .assertSee('Billing')
      .assertSee('PRO')
      .assertSee('Manage seats')
      .assertSee('Plan A')
      .assertSee('Plan B')
      .assertSee('data-stub="HeavyChart"')
      .assertNotCloaked()
      .assertNoServerSecretsLeaked(['SUPER_SECRET_KEY'])

    await view.getByTestId('save-btn').assertVisible()
    await view.assertAccessible()
    view.assertMatchesHtmlSnapshot('billing-card', { snapshotDir: tmp.resolve('snaps') })

    await view.setProps({ title: 'Updated Billing' })
    view.assertSee('Updated Billing')
  })

  test('verifies SSR-to-hydration parity, reactive scopes, XSS escaping, CSP, and contracts', async () => {
    await using hydrated = await stx.hydrate('<article><h2>{{ heading }}</h2></article>', {
      props: { heading: 'Hydrated Clean' },
    })
    hydrated.assertSsrMatchesHydrated().assertNotCloaked()

    await stx.withScope(({ trackSignal, registerEffect, assertNoLeakedEffects }) => {
      let count = 0
      const history = trackSignal(() => count)
      const stop = registerEffect(() => {})
      count = 1
      history.sample()
      count = 2
      history.sample()
      stop()
      expect(history.values()).toEqual([0, 1, 2])
      assertNoLeakedEffects()
    })

    await stx.assertEscapesXss('<p>{{ bio }}</p>', { prop: 'bio' })
    stx.assertCspSafe('<div><button>Safe</button></div>')
    expect(() => stx.assertCspSafe('<script>eval("x")</script>')).toThrow(/CSP safety violation/)

    stx.assertComponentContract('<button @click="inc">Count: {{ count }}</button>')
    expect(() => stx.assertComponentContract('<script>document.getElementById("x")</script>')).toThrow(/component contract failed/)
  })

  test('queries compiled STX Native IR trees with structured assertions', () => {
    const compiled = new CompiledStxScreen('Issues.stx', {
      diagnostics: [],
      document: {
        type: 'View',
        id: 'root',
        children: [
          {
            type: 'SplitView',
            id: 'issues-split',
            props: { orientation: 'horizontal' },
            style: { flex: 1 },
            children: [
              {
                type: 'FlatList',
                id: 'issue-list',
                props: { testID: 'issue-list' },
                events: { onSelect: 'handleSelect' },
              },
            ],
          },
        ],
      },
    })

    compiled
      .assertNoErrors()
      .assertNoWarnings()
      .assertHasComponent('SplitView')
      .find('SplitView#issues-split')
      .assertProp('orientation', 'horizontal')
      .assertStyle({ flex: 1 })
      .assertHasChild('FlatList')
      .find('FlatList#issue-list')
      .assertHasEvent('onSelect')
  })

  test('runs STX stories with a11y and snapshot checks', async () => {
    using tmp = createTempDir('besting-stories-')
    const out = await stx.testStories([
      {
        name: 'button-primary',
        template: '<button class="btn">{{ label }}</button>',
        props: { label: 'Click me' },
        a11y: true,
        snapshot: true,
      },
    ], { snapshotDir: tmp.resolve('snaps') })
    expect(out).toHaveCount(1)
    expect(out[0].html).toContain('Click me')
  })
})
