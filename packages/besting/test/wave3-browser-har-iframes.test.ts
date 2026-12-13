import { afterAll, beforeAll } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { browser, findChrome } from '../src/browser'
import { generateHtmlReport } from '../src/html-report'
import { describe, expect, test } from '../src/test'

let srv: ReturnType<typeof Bun.serve>
let baseUrl = ''

beforeAll(() => {
  srv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === '/api/data')
        return Response.json({ source: 'live-server' })
      if (u.pathname === '/frame') {
        return new Response('<html><body><p id="inside">Hello from iframe</p></body></html>', {
          headers: { 'Content-Type': 'text/html' },
        })
      }
      return new Response(`<!doctype html>
        <html lang="en">
          <head><title>Wave3 Browser</title></head>
          <body style="margin:0;padding:16px">
            <h1>Browser 3.0</h1>
            <div id="api-out"></div>
            <div id="shadow-host"></div>
            <iframe id="child-frame" src="/frame"></iframe>
            <script>
              const host = document.getElementById('shadow-host');
              const root = host.attachShadow({ mode: 'open' });
              root.innerHTML = '<span class="badge">Inside Shadow DOM</span>';
              fetch('/api/data').then(r => r.json()).then(d => {
                document.getElementById('api-out').textContent = d.source;
              });
            </script>
          </body>
        </html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    },
  })
  baseUrl = `http://127.0.0.1:${srv.port}`
})

afterAll(() => {
  srv.stop(true)
})

describe('Wave 3 Browser: HAR Record/Replay, Iframes, Shadow DOM, Viewports, Screencast & Diff Slider', () => {
  test('renders interactive visual diff curtain slider & filmstrip in HTML report', () => {
    const html = generateHtmlReport({
      passed: false,
      exitCode: 1,
      totalFiles: 1,
      passedFiles: 0,
      failedFiles: 1,
      durationMs: 120,
      files: [{
        file: 'visual.test.ts',
        passed: false,
        exitCode: 1,
        durationMs: 120,
        stdout: '',
        stderr: 'Visual mismatch',
        visualDiff: {
          baselineDataUrl: 'data:image/png;base64,AAAA',
          actualDataUrl: 'data:image/png;base64,BBBB',
        },
        screencastFrames: ['data:image/jpeg;base64,CCCC'],
      }],
    })
    expect(html).toContain('diff-slider')
    expect(html).toContain('filmstrip')
    expect(html).toContain('data:image/png;base64,AAAA')
  })

  test('records HAR, queries iframe & Shadow DOM, tests responsive viewports, and captures screencast', async () => {
    if (!findChrome())
      return

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-har-'))
    const harFile = path.join(tmp, 'session.har')

    try {
      await using pool = browser.pool({ headless: true })
      await pool.withPage(async (page) => {
        const recorder = await page.recordHar(harFile)
        const cast = await page.startScreencast({ maxFrames: 5 })

        await page.goto(`${baseUrl}/`)
        await page.waitForText('live-server')

        const har = await recorder.stop()
        expect(fs.existsSync(harFile)).toBe(true)
        expect(har.log.version).toBe('1.2')
        expect(har.log.entries.length).toBeGreaterThan(0)

        const frames = await cast.stop()
        expect(Array.isArray(frames)).toBe(true)

        await page.frameLocator('#child-frame').assertSee('Hello from iframe')
        expect(await page.frameLocator('#child-frame').text('#inside')).toBe('Hello from iframe')
        expect(await page.shadowText('#shadow-host', '.badge')).toBe('Inside Shadow DOM')

        const visited: string[] = []
        await page.testViewports(['mobile', 'desktop'], async (vp) => {
          visited.push(vp.name)
          await page.assertNoHorizontalOverflow()
          await page.assertNoBrokenImages()
        })
        expect(visited).toEqual(['mobile', 'desktop'])
      })

      // Replay modified HAR response on a fresh isolated page!
      const modifiedHar = JSON.parse(fs.readFileSync(harFile, 'utf8'))
      for (const e of modifiedHar.log.entries) {
        if (e.request.url.includes('/api/data'))
          e.response.content.text = JSON.stringify({ source: 'replayed-from-har' })
      }
      await pool.withPage(async (page) => {
        await page.replayHar(modifiedHar)
        await page.goto(`${baseUrl}/`)
        await page.waitForText('replayed-from-har')
      })
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
