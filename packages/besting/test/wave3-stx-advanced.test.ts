import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { stx } from '../src/stx'
import { describe, expect, test } from '../src/test'

describe('Wave 3 STX 3.0: Streaming SSR, Islands, SEO, PWA, Linter, Form/CSRF, SSG & Stores', () => {
  test('verifies streaming SSR chunk order and Suspense resolution', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode('<!doctype html><html><body><div id="fb">Loading...</div>'))
        ctrl.enqueue(encoder.encode('<template id="resolved">Dashboard Ready</template></body></html>'))
        ctrl.close()
      },
    })
    const streamRes = await stx.stream(new Response(body, { headers: { 'Content-Type': 'text/html' } }))
    streamRes
      .assertShellBefore('Dashboard Ready')
      .assertSuspenseResolved('Loading...', 'Dashboard Ready')
    expect(streamRes.chunks()).toHaveLength(2)
  })

  test('validates islands/partial hydration, SEO metadata & JSON-LD, and theme tokens', () => {
    stx.assertIslands('<main><div client:visible data-stx-island="Chart"></div></main>', {
      directives: ['client:visible'],
    })
    stx.assertIslands('<main><h1>Pure Static</h1></main>', { zeroClientJs: true })
    expect(() => stx.assertIslands('<script>alert(1)</script>', { zeroClientJs: true })).toThrow(/zero-JS/)

    const seoHtml = `
      <html><head>
        <title>Besting Testing Framework</title>
        <meta name="description" content="Ultra-fast Bun testing framework for JS, TS, stx, Craft, and Stacks" />
        <link rel="canonical" href="https://besting.stacksjs.org/" />
        <meta property="og:title" content="Besting" />
        <meta property="og:image" content="https://besting.stacksjs.org/og.png" />
        <meta name="twitter:card" content="summary_large_image" />
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"Besting"}</script>
      </head><body></body></html>
    `
    stx.assertSeo(seoHtml, {
      title: /Besting/,
      maxTitleLength: 60,
      description: true,
      canonical: 'https://besting.stacksjs.org/',
      ogTitle: 'Besting',
      ogImage: true,
      twitterCard: 'summary_large_image',
      requireJsonLd: true,
    })

    stx.assertThemeTokens(':root { --color-primary: #38bdf8; --radius-md: 8px; }', ['--color-primary', 'radius-md'])
    stx.assertScopedStylesNoLeak('.card[data-stx-1a2b] { padding: 12px; }', '[data-stx-1a2b]')
    expect(() => stx.assertScopedStylesNoLeak('.card { color: red; }', '[data-stx-1a2b]')).toThrow(/leaked unscoped/)
  })

  test('lints .stx templates, tests form CSRF + method spoofing, and validates PWA + SSG outputs', async () => {
    expect(stx.lintTemplate('@if(ok)<p id="a">hi</p>@endif')).toHaveLength(0)
    const badIssues = stx.lintTemplate('@if(ok)<p id="dup">1</p><p id="dup">{!! raw !!}</p>', { forbidRawHtml: true })
    expect(badIssues.map(i => i.rule)).toEqual(['balanced-if', 'duplicate-id', 'no-raw-html'])

    const formApp = async (req: Request): Promise<Response> => {
      if (req.headers.get('x-csrf-token') !== 'valid-token')
        return new Response('CSRF mismatch', { status: 419 })
      const body = await req.json() as { _method?: string, title?: string }
      return Response.json({ updated: true, method: body._method, title: body.title })
    }

    const form = stx.form(formApp, '/posts/1').withFields({ title: 'Edited' }).spoofMethod('PUT')
    await form.assertRejectsMissingCsrf()
    const res = await form.withCsrf('valid-token').submit()
    res.assertOk().assertJson({ updated: true, method: 'PUT', title: 'Edited' })

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-stx-ssg-'))
    try {
      fs.writeFileSync(path.join(tmp, 'index.html'), '<a href="/about">About</a><img src="/icon.png" />')
      fs.writeFileSync(path.join(tmp, 'about.html'), '<h1>About</h1>')
      fs.writeFileSync(path.join(tmp, 'icon.png'), 'png')
      fs.writeFileSync(path.join(tmp, 'sw.js'), '// sw')
      fs.writeFileSync(path.join(tmp, 'manifest.webmanifest'), JSON.stringify({
        name: 'Besting App',
        start_url: '/',
        display: 'standalone',
        icons: [{ src: '/icon.png', sizes: '192x192' }],
      }))

      stx.assertPwaValid(tmp, { swFile: 'sw.js' })
      const ssgReport = stx.assertStaticSite(tmp)
      expect(ssgReport.htmlFiles).toBe(2)
      expect(ssgReport.linksChecked).toBe(2)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('tests reactive stores and view composers deterministically', async () => {
    using cart = stx.store({ count: 0, currency: 'USD' })
    let notifications = 0
    cart.subscribe(() => { notifications++ })
    cart.set({ count: 3 })
    cart.assertState({ count: 3, currency: 'USD' })
    expect(notifications).toBe(1)

    const composed = await stx.testComposer(
      async (ctx: { user: string }) => ({ greeting: `Hello ${ctx.user}` }),
      { user: 'Ada' },
    )
    expect(composed.greeting).toBe('Hello Ada')
  })
})
