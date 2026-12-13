import { afterAll, beforeAll } from 'bun:test'
import { browser, findChrome } from '../src/browser'
import { chromeHasUpdater } from '../src/chrome'
import { describe, expect, test } from '../src/test'
import { createVirtualPage } from '../src/virtual-page'

let srv: ReturnType<typeof Bun.serve>
let url = ''

beforeAll(() => {
  srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(`<!doctype html>
        <html lang="en">
          <head><title>Chain Demo</title></head>
          <body style="background:#fff;color:#111">
            <main>
              <h1>Welcome to Besting</h1>
              <label for="u">Username</label>
              <input id="u" type="text" />
              <button id="go">Continue</button>
              <p id="out"></p>
            </main>
            <script>
              document.getElementById('go').addEventListener('click', () => {
                document.getElementById('out').textContent = 'Hello ' + document.getElementById('u').value
              })
            </script>
          </body>
        </html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    },
  })
  url = `http://127.0.0.1:${srv.port}`
})

afterAll(() => {
  srv.stop(true)
})

describe('Wave 2 Browser: Warm Pool, Dusk PageChain, Non-Blank Screenshot & macOS Chrome Guard', () => {
  test('checks chromeHasUpdater safely for non-existent paths', () => {
    expect(chromeHasUpdater('/nonexistent/chrome')).toBe(false)
  })

  test('reuses a warm browser pool with isolated BrowserContexts and single-await PageChain', async () => {
    if (!findChrome())
      return

    await using pool = browser.pool({ headless: true })

    await pool.withPage(async (page) => {
      await page.chain()
        .visit(`${url}/`)
        .fillLabel('Username', 'Ada')
        .clickRole('button', { name: 'Continue' })
        .assertSee('Hello Ada')
        .assertNoConsoleErrors()
        .assertAccessible()

      await page.setLocalStorage('isolatedKey', 'page-1')
      await page.waitForLoadState('networkidle')
      await page.assertNonBlankScreenshot()
    })

    // Second page from same warm pool starts with clean isolated storage
    await pool.withPage(async (page) => {
      await page.visit(`${url}/`)
      expect(await page.getLocalStorage('isolatedKey')).toBeNull()
    })
  })

  test('VirtualPage executes inline scripts, submits forms on Enter, and catches raw i18n keys', async () => {
    await using vp = createVirtualPage()
    await vp.setContent(`
      <html><body>
        <form id="f"><input id="q" type="text" /><span id="status">idle</span></form>
        <script>
          document.getElementById('f').addEventListener('submit', () => {
            document.getElementById('status').textContent = 'submitted:' + document.getElementById('q').value
          })
        </script>
      </body></html>
    `, { url: 'http://localhost:3000/search', runScripts: true })

    await vp.fill('#q', 'besting')
    await vp.press('Enter', '#q')
    await vp.assertSeeIn('#status', 'submitted:besting')
    await vp.assertNoRawTranslationKeys()

    await vp.setContent('<html><body><p>auth.login.missing_title</p></body></html>')
    await expect(vp.assertNoRawTranslationKeys()).rejects.toThrow(/raw i18n translation keys/)
  })
})
