import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { browse, createVirtualPage } from '../src/virtual-page'

let server: ReturnType<typeof Bun.serve>
let baseUrl = ''

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === '/form') {
        return new Response(`<!doctype html><html><head><title>Form Page</title></head><body>
          <form id="contact">
            <input name="username" value="" />
            <select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select>
            <input type="checkbox" name="terms" />
            <button type="submit" disabled>Submit</button>
          </form>
        </body></html>`, { headers: { 'Content-Type': 'text/html' } })
      }
      return new Response(`<!doctype html><html><head><title>Example Domain</title></head><body>
        <h1>Example Domain</h1>
        <p>First paragraph</p>
        <p>Second paragraph</p>
        <a href="https://iana.org">More information...</a>
      </body></html>`, { headers: { 'Content-Type': 'text/html' } })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

describe('Virtual Page Integration Tests', () => {
  test('navigates, parses DOM, queries elements, and runs Dusk-style assertions', async () => {
    await browse(async (page) => {
      await page.goto(`${baseUrl}/`)
      await page.assertTitle('Example Domain')
      await page.assertTitleContains('Example')
      await page.assertUrlIs(`${baseUrl}/`)
      await page.assertUrlContains('127.0.0.1')
      await page.assertSee('Example Domain')
      await page.assertSeeIn('h1', 'Example Domain')
      await page.assertDontSee('Nonexistent')
      await page.assertPresent('h1')
      await page.assertVisible('h1')
      await page.assertMissing('.missing-node')
      await page.assertAttribute('a', 'href', 'https://iana.org')

      const paragraphs = await page.querySelectorAll('p')
      expect(paragraphs.length).toBe(2)

      await page.waitForSelector('h1')
      await page.waitForText('First paragraph')
    })
  })

  test('interacts with forms, inputs, selects, checkboxes, and storage', async () => {
    await using page = createVirtualPage()
    await page.goto(`${baseUrl}/form`)

    await page.fill('input[name="username"]', 'chris')
    await page.assertValue('input[name="username"]', 'chris')
    await page.type('input[name="username"]', '!')
    await page.assertValue('input[name="username"]', 'chris!')
    await page.clear('input[name="username"]')
    await page.assertValue('input[name="username"]', '')

    await page.select('select[name="plan"]', 'pro')
    await page.assertValue('select[name="plan"]', 'pro')

    await page.check('input[name="terms"]')
    await page.assertChecked('input[name="terms"]')
    await page.uncheck('input[name="terms"]')
    await page.assertNotChecked('input[name="terms"]')

    await page.assertDisabled('button[type="submit"]')
    await page.assertEnabled('input[name="username"]')
  })
})
