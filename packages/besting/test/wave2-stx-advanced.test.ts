import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { stx } from '../src/stx'
import { describe, expect, test } from '../src/test'

describe('Wave 2 STX 2.0: Composable Mocks, Outbox, File Router, Budgets & Native Bridge', () => {
  test('mocks browser composables deterministically and restores globals on dispose', async () => {
    let darkChanged = false
    let intersected = false
    let resizedWidth = 0
    let peerMessage: unknown = null

    {
      using ui = stx.mockComposables({
        colorMode: 'dark',
        mediaQueries: { '(min-width: 1024px)': true },
        network: { online: true, effectiveType: '4g' },
        clipboard: 'initial',
        route: { path: '/billing', params: { org: 'stacks' } },
      })

      expect(globalThis.matchMedia('(prefers-color-scheme: dark)').matches).toBe(true)
      expect(globalThis.matchMedia('(min-width: 1024px)').matches).toBe(true)

      globalThis.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e: any) => {
        darkChanged = !e.matches
      })
      ui.setColorMode('light')
      expect(darkChanged).toBe(true)

      ui.setOnline(false)
      expect(globalThis.navigator.onLine).toBe(false)

      await globalThis.navigator.clipboard.writeText('updated clip')
      expect(ui.clipboardText()).toBe('updated clip')

      const io = new globalThis.IntersectionObserver((entries: any[]) => {
        intersected = entries[0].isIntersecting
      })
      io.observe('#lazy-card')
      ui.triggerIntersection('#lazy-card', true)
      expect(intersected).toBe(true)

      const ro = new globalThis.ResizeObserver((entries: any[]) => {
        resizedWidth = entries[0].contentRect.width
      })
      ro.observe('#chart')
      ui.triggerResize('#chart', { width: 800, height: 400 })
      expect(resizedWidth).toBe(800)

      const ch1 = new globalThis.BroadcastChannel('stx-sync')
      const ch2 = new globalThis.BroadcastChannel('stx-sync')
      ch2.onmessage = (ev: any) => { peerMessage = ev.data }
      ch1.postMessage({ type: 'refresh' })
      expect(peerMessage).toEqual({ type: 'refresh' })

      const note = new globalThis.Notification('Build passed')
      expect(note).toBeTruthy()
      expect(ui.sentNotifications()).toHaveLength(1)

      ui.navigate('/settings', { query: { tab: 'keys' } })
      expect(ui.route().path).toBe('/settings')
      expect(ui.route().query.tab).toBe('keys')
    }
  })

  test('tests offline outbox queuing and reconnect flushing', async () => {
    const outbox = stx.testOutbox()
    outbox.goOffline()
    outbox.enqueue('saveDraft', { title: 'Post 1' })
    outbox.enqueue('saveDraft', { title: 'Post 2' })
    outbox.assertQueued(2)

    // Still offline -> flush is a no-op
    expect(await outbox.flush()).toHaveLength(0)
    outbox.assertQueued(2)

    const synced: string[] = []
    outbox.goOnline()
    await outbox.flush(async (mut) => {
      synced.push((mut.payload as { title: string }).title)
    })
    outbox.assertFlushed(2)
    expect(synced).toEqual(['Post 1', 'Post 2'])
  })

  test('resolves file-based STX routes, layouts, catch-alls, and async unmount safety', async () => {
    const router = stx.router({
      routes: [
        '_layout.stx',
        'index.stx',
        'posts/_layout.stx',
        'posts/index.stx',
        'posts/[slug].stx',
        'docs/[...path].stx',
      ],
    })

    router.assertMatches('/', { file: 'index.stx', layoutCount: 1 })
    const post = router.assertMatches('/posts/hello-besting?preview=1', {
      file: 'posts/[slug].stx',
      params: { slug: 'hello-besting' },
      layoutCount: 2,
    })
    expect(post.query.preview).toBe('1')

    router.assertMatches('/docs/api/stx/router', {
      file: 'docs/[...path].stx',
      params: { path: 'api/stx/router' },
    })
    router.assertNotFound('/unknown/route/here')

    await router.assertAsyncUnmountSafe(async (signal) => {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        })
      })
    })
  })

  test('enforces bundle size budgets, client/server import boundaries, and Crosswind classes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-stx-wave2-'))
    try {
      fs.writeFileSync(path.join(tmp, 'app.js'), 'console.log("hi");'.repeat(10))
      fs.writeFileSync(path.join(tmp, 'app.css'), '.a{color:red}')

      const report = stx.assertBundleBudget(tmp, { maxJsBytes: '2KB', maxCssBytes: '1KB' })
      expect(report.jsBytes).toBeGreaterThan(0)
      expect(() => stx.assertBundleBudget(tmp, { maxJsBytes: 10 })).toThrow(/exceeds budget/)

      const goodStx = path.join(tmp, 'Good.stx')
      fs.writeFileSync(goodStx, `<script server>import { Database } from 'bun:sqlite'</script><script client>const x = 1</script><p>{{ x }}</p>`)
      stx.assertNoServerImportsInClient(goodStx)

      const badStx = path.join(tmp, 'Bad.stx')
      fs.writeFileSync(badStx, `<script client>import fs from 'node:fs'</script><div>oops</div>`)
      expect(() => stx.assertNoServerImportsInClient(badStx)).toThrow(/node:fs/)

      stx.assertCrosswindClassesValid('<div class="flex items-center gap-4 px-6 py-3 bg-[#111] dark:hover:text-white rounded-lg"></div>')
      expect(() => stx.assertCrosswindClassesValid('<div class="flexx padd-4"></div>')).toThrow(/flexx/)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('validates STX native bridge JSON-RPC mutations and event round-trips', () => {
    const bridge = stx.nativeBridge()
    bridge.send('createNode', { id: 'root', type: 'VStack', props: { spacing: 12 } })
    bridge.send('createNode', { id: 'btn-1', type: 'Button', props: { title: 'Save', disabled: false } })
    bridge.send('appendChild', { parentId: 'root', childId: 'btn-1' })

    let clicked = false
    bridge.onEvent('btn-1', 'press', () => {
      clicked = true
      bridge.send('updateProps', { id: 'btn-1', props: { title: 'Saved!' } })
    })

    bridge.dispatchNativeEvent('btn-1', 'press', { timestamp: 42 })

    expect(clicked).toBe(true)
    bridge
      .assertProtocolValid()
      .assertMessageCount(5)
      .assertNodeProps('btn-1', { title: 'Saved!', disabled: false })
  })
})
