import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { http } from '../src/api'
import { ai } from '../src/evals'
import { lighthouse } from '../src/lighthouse'
import { startService } from '../src/service'
import { flags, i18n, stacks } from '../src/stacks'
import { describe, expect, test } from '../src/test'
import { verifyGithubSignature, verifyStripeSignature, webhooks } from '../src/webhooks'

describe('Wave 2 Stacks 2.0: IPC Service, Lighthouse, Webhooks, AI Evals, Flags, i18n & Fake HQ', () => {
  test('starts an IPC-synchronized TestService, verifies ready payload, and stops cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-svc-'))
    const workerScript = path.join(tmp, 'worker.ts')
    const serviceModule = path.resolve(import.meta.dir, '../src/service.ts')

    fs.writeFileSync(workerScript, `
      import { notifyServiceReady } from ${JSON.stringify(serviceModule)}
      const srv = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('alive'),
      })
      notifyServiceReady({ url: 'http://127.0.0.1:' + srv.port, port: srv.port })
    `)

    try {
      await using svc = await startService({ cmd: ['bun', 'run', workerScript], timeout: 8_000 })
      expect(svc.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const res = await fetch(svc.url!)
      expect(await res.text()).toBe('alive')
      expect(svc.signal.aborted).toBe(false)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('fails fast when TestService crashes before signaling ready', async () => {
    await expect(startService({
      cmd: ['bun', '-e', 'console.error("boot crash"); process.exit(2)'],
      timeout: 5_000,
    })).rejects.toThrow(/exited prematurely with code 2/)
  })

  test('evaluates Lighthouse scores and Core Web Vitals budgets', async () => {
    const audit = await lighthouse.audit('https://stacksjs.org', {
      report: {
        categories: {
          performance: { score: 0.96 },
          accessibility: { score: 0.98 },
          'best-practices': { score: 1.0 },
          seo: { score: 0.95 },
        },
        audits: {
          'largest-contentful-paint': { numericValue: 1200 },
          'first-contentful-paint': { numericValue: 650 },
          'cumulative-layout-shift': { numericValue: 0.02 },
          'total-blocking-time': { numericValue: 40 },
        },
      },
    })

    audit
      .assertScores({ performance: 90, accessibility: 95, bestPractices: 95, seo: 90 })
      .assertLcpUnder(2500)
      .assertFcpUnder(1000)
      .assertClsUnder(0.1)
      .assertTbtUnder(200)

    expect(() => audit.assertScores({ performance: 99 })).toThrow(/performance: 96 < 99/)
    expect(() => audit.assertLcpUnder(800)).toThrow(/LCP/)
  })

  test('signs and tests Stripe & GitHub webhooks for replay idempotency and invalid/expired rejection', async () => {
    const stripeSecret = 'whsec_test_secret_123'
    const processed = new Set<string>()
    let chargeCount = 0

    const app = async (req: Request): Promise<Response> => {
      const url = new URL(req.url)
      const raw = await req.text()
      if (url.pathname === '/webhooks/stripe') {
        if (!verifyStripeSignature(raw, req.headers.get('stripe-signature'), stripeSecret))
          return new Response('Invalid signature', { status: 400 })
        const evt = JSON.parse(raw) as { id: string }
        if (!processed.has(evt.id)) {
          processed.add(evt.id)
          chargeCount++
        }
        return Response.json({ received: true, duplicate: chargeCount === 1 })
      }
      if (url.pathname === '/webhooks/github') {
        if (!verifyGithubSignature(raw, req.headers.get('x-hub-signature-256'), 'gh_secret'))
          return new Response('Forbidden', { status: 403 })
        return Response.json({ ok: true })
      }
      return new Response('Not Found', { status: 404 })
    }

    const delivery = await webhooks.stripe(stripeSecret)
      .event('invoice.paid', { id: 'in_1', amount_paid: 4900 })
      .send(app, '/webhooks/stripe')

    delivery.assertOk()
    await delivery.assertIdempotentOnReplay()
    await delivery.assertRejectsInvalidSignature()
    await delivery.assertRejectsExpiredTimestamp(600)
    expect(chargeCount).toBe(1)

    const gh = await webhooks.github('gh_secret')
      .event('push', { ref: 'refs/heads/main' })
      .send(app, '/webhooks/github')
    gh.assertOk()
    await gh.assertRejectsInvalidSignature()
  })

  test('mocks LLM completions, streaming, tool-call recording, budgets & schema evals', async () => {
    const fakeAi = ai.fake({ defaultResponse: 'fallback' })
      .when(/pricing/i, JSON.stringify({ plan: 'pro', priceUsd: 29 }), {
        toolCalls: [{ name: 'searchDocs', args: { query: 'pricing auth' } }],
        latencyMs: 18,
      })

    const out = await fakeAi.complete('Tell me about pricing')
    out
      .assertContainsConcepts(['pro', /29/])
      .assertExcludes(['deprecated'])
      .assertLatencyUnder(100)
      .assertTokensUnder(50)
      .assertMatchesSchema({
        '~standard': {
          version: 1,
          vendor: 'besting-test',
          validate: (val: unknown) => {
            const rec = val as Record<string, unknown>
            return typeof rec?.plan === 'string' && typeof rec?.priceUsd === 'number'
              ? { value: rec }
              : { issues: [{ message: 'Invalid pricing schema' }] }
          },
        },
      })

    fakeAi
      .assertToolCalled('searchDocs', { query: /pricing/ })
      .assertToolNotCalled('deleteAccount')
      .assertCallCount(1)

    const chunks: string[] = []
    for await (const chunk of fakeAi.stream('Tell me about pricing', 8))
      chunks.push(chunk)
    expect(chunks.join('')).toContain('pro')
  })

  test('supports feature flag fakes, i18n completeness checks, and in-process Fake HQ', async () => {
    using ff = flags.fake({ 'billing-v2': true, 'legacy-ui': false })
    ff.forUser('user_42', 'billing-v2', false)
    ff.assertEnabled('billing-v2').assertDisabled('billing-v2', 'user_42').assertDisabled('legacy-ui')

    i18n.assertNoMissingKeys({
      en: { auth: { welcome: 'Hello {name}!' }, save: 'Save' },
      es: { auth: { welcome: 'Hola {name}!' }, save: 'Guardar' },
    })
    expect(() => i18n.assertNoMissingKeys({
      en: { auth: { welcome: 'Hello {name}!' } },
      fr: { auth: { welcome: 'Bonjour!' } },
    })).toThrow(/missing placeholder \{name\}/)

    const hq = stacks.fakeHq()
    const conn = await http(hq.fetch).post('/api/connect', {})
    conn.assertOk().assertJsonPath('ok', true)
    const errRes = await http(hq.fetch).post('/api/errors', { message: 'Boom in checkout' })
    errRes.assertAccepted()
    const logRes = await http(hq.fetch).post('/api/logs', { level: 'info', msg: 'Order created' })
    logRes.assertAccepted()
    const evRes = await http(hq.fetch).post('/api/events', { event: 'checkout.completed' })
    evRes.assertAccepted()

    hq
      .assertReceivedError(/checkout/)
      .assertReceivedLog('Order created')
      .assertReceivedEvent('checkout.completed')
  })
})
