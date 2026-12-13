import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { craft, CraftApp, createTempDir, findChrome, stacks } from '../src/index'

describe('besting Craft, Stacks, and Browser E2E APIs', () => {
  it('discovers Chrome / Chrome for Testing cleanly', () => {
    const found = findChrome()
    expect(found === null || typeof found === 'string').toBe(true)
  })

  it('serves an inline Stacks/STX HTTP app, asserts endpoints, and drives headless Chrome if installed', async () => {
    await stacks.withServer({
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/health')
          return Response.json({ ok: true, app: 'besting-smoke' })
        return new Response(
          '<!doctype html><html><head><title>Besting Stacks Smoke</title></head><body><h1 id="heading">Hello Craft + STX</h1><button id="btn" onclick="document.getElementById(\'heading\').textContent=\'Clicked OK\'">Click Me</button></body></html>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        )
      },
    }, async (app) => {
      await app.assertOk('/health')
      const res = await app.http().get('/health')
      res.assertOk().assertJson({ ok: true, app: 'besting-smoke' })
      await app.assertText('/', 'Hello Craft + STX')

      if (findChrome()) {
        await app.browse(async (page, baseUrl) => {
          await page.visit(`${baseUrl}/`)
          await page.assertSee('Hello Craft + STX')
          await page.click('#btn')
          await page.assertSee('Clicked OK')
        }, { headless: true })
      }
    })
  })

  it('reads CraftApp state snapshots with fluent window/node handles, geometry, and cold-start checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'besting-craft-unit-'))
    try {
      const dummyProc = Bun.spawn(['/bin/sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
      await using app = new CraftApp({
        proc: dummyProc,
        dir,
        ownsDir: false,
        timeout: 2000,
        requireSession: true,
      })

      writeFileSync(join(dir, 'state.json'), JSON.stringify({
        renderer: 'appkit',
        scriptEngine: 'zig-js',
        appearance: 'dark',
        activationPolicy: 'regular',
        webViews: 0,
        sessionAuthorized: true,
        sessionFailure: null,
        windows: [{
          name: 'main',
          title: 'BugHQ',
          route: 'Main',
          viewportWidth: 900,
          shown: true,
          errors: [],
          viewClasses: ['NSView', 'CraftMacSplit'],
          nodes: [
            { id: 'sidebar', type: 'View', nativeClass: 'NSView', visible: true, enabled: true, frame: [0, 0, 200, 600], label: 'Sidebar' },
            { id: 'nav-issues', type: 'Pressable', nativeClass: 'NSView', visible: true, enabled: true, frame: [10, 20, 120, 32], label: 'Issues' },
            { id: 'issues-split', type: 'SplitView', nativeClass: 'CraftMacSplit', visible: true, enabled: true, frame: [210, 0, 690, 600], paneSizes: [460, 230], orientation: 'horizontal' },
          ],
        }],
      }))

      await app.waitForReady()
      app
        .assertPureNative()
        .assertNoSessionError()
        .assertNoErrors()
        .assertVisible('nav-issues')
        .assertSee('Issues')
        .assertAppearance('dark')
        .assertActivationPolicy('regular')
        .assertColdStartUnder(5000)

      const main = app.win('main')
      main.assertSee('Issues').assertNoErrors()
      main.getByText('Issues').assertVisible().assertLabel('Issues')
      main.node('issues-split')
        .assertVisible()
        .assertPaneSizes([460, 230])
        .assertNoOverlapWith('sidebar')
        .assertWithinWindowBounds()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('provides an in-memory window.craft bridge mock, packaging tree hash, and mobile no-silent-skip reports', async () => {
    using mock = craft.mockBridge({ platform: 'macos' })
    mock.installOnGlobal()
    mock.dialogs.onOpen(() => ['/tmp/picked.md'])

    const picked = await (globalThis as any).window.craft.dialog.showOpenDialog({ multiple: false })
    expect(picked).toEqual(['/tmp/picked.md'])
    mock.assertCalled('dialog.showOpenDialog')

    let receivedUrl = ''
    mock.bridge.deepLink.onUrl((u: string) => { receivedUrl = u })
    mock.emit('deepLink:url', 'bughq://issue/42')
    expect(receivedUrl).toBe('bughq://issue/42')

    // Packaging bundle validation + deterministic tree SHA-256
    using tmp = createTempDir('besting-craft-pkg-')
    tmp.file('Test.app/Contents/Info.plist', '<plist><dict><key>CFBundleExecutable</key><string>Test</string><key>CFBundleIdentifier</key><string>org.besting.test</string></dict></plist>')
    tmp.file('Test.app/Contents/MacOS/Test', '#!/bin/sh\necho ok\n')
    const bundlePath = tmp.resolve('Test.app')
    const validated = craft.packaging.assertMacBundleValid(bundlePath)
    expect(validated.bundleId).toBe('org.besting.test')
    const h1 = craft.packaging.hashArtifact(bundlePath)
    const h2 = craft.packaging.hashArtifact(bundlePath)
    expect(h1.kind).toBe('tree')
    expect(h1.sha256).toBe(h2.sha256)
    craft.packaging.assertBinarySizeUnder(bundlePath, '1MB')

    // Mobile evidence report: rejects empty runs (no silent skips)
    expect(() => craft.mobile.buildEvidenceReport('ios', [])).toThrow(/No mobile E2E legs executed/)
    const report = craft.mobile.buildEvidenceReport('ios', [{ name: 'bridge-roundtrip', status: 'passed', failures: [] }])
    expect(report.status).toBe('passed')
  })

  it('supports stacks.boot(), stacks.fake(), stacks.action(), stacks.scheduler, and WebSockets', async () => {
    using env = stacks.boot({ isolateHome: true, disposableDb: true })
    expect(process.env.APP_ENV).toBe('test')
    expect(env.stacksHome).not.toBeNull()
    expect(env.db).not.toBeNull()

    using fakes = stacks.fake(['mail', 'queue', 'events'])
    fakes.mail?.send({ to: 'dev@stacksjs.org', subject: 'Hello', mailable: 'Welcome' })
    fakes.mail?.assertSent('Welcome')

    const publish = stacks.action(async ({ user, input }) => {
      if (!user)
        throw new Error('Unauthorized')
      return { published: true, title: input.title, by: user.id }
    })
    await publish.with({ title: 'Hi' }).assertFailed(/Unauthorized/)
    const out = await publish.as({ id: 7 }).with({ title: 'Hi' }).assertSucceeded()
    expect(out.published).toBe(true)

    stacks.scheduler.clear().register('CleanupTokens', '0 2 * * *')
    stacks.scheduler.at('02:00').assertRuns('CleanupTokens')
    stacks.scheduler.at('02:15').assertDoesNotRun('CleanupTokens')

    // Live WebSocket assertion
    const wsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req))
          return undefined
        return new Response('ok')
      },
      websocket: {
        message(ws, msg) {
          const parsed = JSON.parse(String(msg))
          ws.send(JSON.stringify({ event: 'echo', data: parsed }))
        },
      },
    })

    try {
      await using client = await stacks.ws(`ws://127.0.0.1:${wsServer.port}/ws`)
      client.send({ hello: 'stacks' })
      const reply = await client.assertReceives('echo', m => m.data?.hello === 'stacks')
      expect(reply.event).toBe('echo')
    }
    finally {
      wsServer.stop(true)
    }
  })
})
