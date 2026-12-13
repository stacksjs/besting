import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CraftApp, findChrome, stacks } from '../src/index'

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
      const { status, body } = await app.json<{ ok: boolean, app: string }>('/health')
      expect(status).toBe(200)
      expect(body.ok).toBe(true)
      expect(body.app).toBe('besting-smoke')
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

  it('reads CraftApp state snapshots and validates pure-native & session assertions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'besting-craft-unit-'))
    try {
      const dummyProc = Bun.spawn(['/bin/sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
      const app = new CraftApp({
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
        webViews: 0,
        sessionAuthorized: true,
        sessionFailure: null,
        windows: [{
          name: 'main',
          title: 'BugHQ',
          route: 'Main',
          shown: true,
          errors: [],
          viewClasses: ['NSView', 'CraftMacSplit'],
          nodes: [
            { id: 'nav-issues', type: 'Pressable', nativeClass: 'NSView', visible: true, frame: [0, 0, 120, 32], label: 'Issues' },
            { id: 'issues-split', type: 'SplitView', nativeClass: 'CraftMacSplit', visible: true, frame: [0, 0, 900, 600], paneSizes: [460, 439], orientation: 'horizontal' },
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

      expect(app.node('issues-split')?.paneSizes).toEqual([460, 439])

      await app.close()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
