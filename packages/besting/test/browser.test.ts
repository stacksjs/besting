import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { browse as browseChrome, findChrome } from '../src/browser'
import { installStxDomShims } from '../src/dom'
import { stress } from '../src/stress'
import { browse, createVirtualPage } from '../src/virtual-page'

let server: ReturnType<typeof Bun.serve>
let baseUrl = ''

const fixtureHtml = `<!doctype html>
<html lang="en">
<head><title>Example Domain</title></head>
<body>
  <main>
    <h1>Example Domain</h1>
    <p>This domain is for use in illustrative examples in documents.</p>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" placeholder="you@stacksjs.org" />
    <label for="agree">Agree to terms</label>
    <input id="agree" name="agree" type="checkbox" />
    <button id="save-btn" data-testid="save-action" class="btn-primary">Save Changes</button>
    <div id="hidden-box" hidden>Secret</div>
    <div id="status">Idle</div>
  </main>
  <script>
    document.getElementById('save-btn').addEventListener('click', () => {
      const email = document.getElementById('email').value
      document.getElementById('status').textContent = 'Saved: ' + email
    })
  </script>
</body>
</html>`

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === '/api/ping')
        return Response.json({ pong: true })
      return new Response(fixtureHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

describe('Virtual DOM Browser Testing (`besting/dom`)', () => {
  test('navigates, interacts with locators, evaluates JS with args, and audits accessibility', async () => {
    await browse(async (page) => {
      await page.goto(`${baseUrl}/`)
      await page.assertTitle('Example Domain')
      await page.assertSee('Example Domain')
      await page.assertDontSee('Nonexistent Copy')
      await page.assertPresent('h1')
      await page.assertVisible('h1')
      await page.assertNotVisible('#hidden-box')
      await page.assertMissing('.does-not-exist')
      await page.assertHasClass('#save-btn', 'btn-primary')

      // Playwright-style locators
      await page.getByLabel('Email').fill('chris@stacksjs.org')
      await page.assertValue('#email', 'chris@stacksjs.org')
      await page.getByTestId('save-action').assertVisible()
      await page.getByRole('button', { name: 'Save Changes' }).assertText('Save Changes')
      await page.getByPlaceholder('you@stacksjs.org').assertVisible()

      // Fixed evaluate() with arguments!
      const sum = await page.evaluate((a: number, b: number) => a + b, 19, 23)
      expect(sum).toBe(42)

      // STX DOM shims: Node.ELEMENT_NODE & NamedNodeMap
      installStxDomShims(page.document.documentElement)
      expect((globalThis as any).Node.ELEMENT_NODE).toBe(1)
      const btn = await page.querySelector('#save-btn')
      const attrs = Array.from((btn as any).attributes) as Array<{ name: string, value: string }>
      expect(attrs.some(a => a.name === 'id' && a.value === 'save-btn')).toBe(true)

      await page.assertAccessible()
    })
  })

  test('supports offline setContent(), storage, cookies, and console capture', async () => {
    await using page = createVirtualPage()
    await page.setContent('<html lang="en"><head><title>Offline</title></head><body><main><h1>Hi</h1></main></body></html>', {
      url: 'http://offline.test/home',
    })
    await page.assertTitle('Offline')
    await page.assertUrlIs('http://offline.test/home')
    await page.setLocalStorage('theme', 'dark')
    expect(await page.getLocalStorage('theme')).toBe('dark')
    await page.setCookie('sid', '123')
    expect((await page.getCookie('sid'))?.value).toBe('123')
    await page.evaluate(() => {
      console.log('hello virtual')
    })
    expect(page.getConsoleLogs().some(l => l.message.includes('hello virtual'))).toBe(true)
    page.assertNoConsoleErrors()
  })

  test('drives real headless Chrome with locators, route interception, and a11y audit when Chrome is installed', async () => {
    if (!findChrome())
      return

    await browseChrome(async (page) => {
      await page.route('**/api/ping', async (route) => {
        await route.fulfill({ json: { pong: 'mocked' } })
      })

      await page.goto(`${baseUrl}/`)
      await page.getByLabel('Email').fill('cdp@stacksjs.org')
      await page.getByRole('button', { name: 'Save Changes' }).click()
      await page.getByText('Saved: cdp@stacksjs.org').assertVisible()

      const apiRes = await page.evaluate(async () => {
        const res = await fetch('/api/ping')
        return res.json()
      })
      expect(apiRes).toEqual({ pong: 'mocked' })

      page.assertNoConsoleErrors().assertNoPageErrors().assertNoFailedRequests()
      await page.assertAccessible()
    }, { headless: true })
  })

  test('runs stress test with fluent threshold assertions against local server', async () => {
    const res = await stress(`${baseUrl}/api/ping`).for(1).seconds().concurrently(2).get()
    res.assertP95Under?.(500)?.assertErrorRateUnder?.(0.05)?.assertRpsAbove?.(1)
    expect(res.requests.count).toBeGreaterThan(0)
  })
})
