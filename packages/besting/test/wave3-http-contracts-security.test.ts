import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { http } from '../src/api'
import { contract, verifyContract } from '../src/contracts'
import { security } from '../src/security'
import { describe, expect, test } from '../src/test'

describe('Wave 3 HTTP & Security: VCR Cassettes, Contracts, OpenAPI Fuzz, GraphQL/Multipart & OWASP Probes', () => {
  test('records and replays VCR HTTP cassettes offline with automatic secret redaction', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-vcr-'))
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(JSON.stringify({ price: 49 }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'secret_session=xyz; HttpOnly',
        },
      }),
    })
    const url = `http://127.0.0.1:${srv.port}/v1/price`

    try {
      // Phase 1: record against live server
      {
        using cas = http.cassette('pricing-api', { dir: tmp, mode: 'record' })
        const r = await fetch(url)
        expect(await r.json()).toEqual({ price: 49 })
        cas.save()
        expect(cas.entries()[0].headers['set-cookie']).toBe('[REDACTED]')
      }

      // Stop live server completely -> replay must work 100% offline!
      srv.stop(true)
      {
        using _replay = http.cassette('pricing-api', { dir: tmp, mode: 'replay' })
        const r = await fetch(url)
        expect(r.status).toBe(200)
        expect(await r.json()).toEqual({ price: 49 })
      }
    }
    finally {
      srv.stop(true)
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('writes and verifies zero-broker consumer/provider contracts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-pact-'))
    try {
      const c = contract('web-app', 'billing-api')
        .uponReceiving('fetch active invoice')
        .given('invoice #42 exists')
        .withRequest({ method: 'GET', path: '/api/invoices/42' })
        .willRespondWith({ status: 200, body: { id: 42, status: 'paid' } })

      const filePath = c.write(tmp)
      let seeded = false
      const providerApp = (req: Request): Response => {
        if (new URL(req.url).pathname === '/api/invoices/42' && seeded)
          return Response.json({ id: 42, status: 'paid', currency: 'USD' })
        return new Response('Not Found', { status: 404 })
      }

      const res = await verifyContract(filePath, providerApp, {
        stateHandlers: { 'invoice #42 exists': () => { seeded = true } },
      })
      expect(res.verifiedCount).toBe(1)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('supports GraphQL, JSON-RPC, multipart uploads, download assertions, and OpenAPI fuzzing', async () => {
    const app = async (req: Request): Promise<Response> => {
      const url = new URL(req.url)
      if (url.pathname === '/graphql') {
        const body = await req.json() as { query: string }
        if (body.query.includes('fail'))
          return Response.json({ errors: [{ message: 'UNAUTHENTICATED' }] })
        return Response.json({ data: { viewer: { id: 7, name: 'Ada' } } })
      }
      if (url.pathname === '/rpc') {
        const body = await req.json() as { id: number, method: string }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: `called:${body.method}` })
      }
      if (url.pathname === '/upload') {
        const fd = await req.formData()
        const file = fd.get('avatar') as File | null
        return Response.json({ name: fd.get('name'), filename: file?.name, size: file?.size })
      }
      if (url.pathname === '/export.csv') {
        return new Response('id,name\n1,Ada\n', {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="report.csv"',
          },
        })
      }
      if (url.pathname.startsWith('/api/items'))
        return Response.json({ ok: true })
      return new Response('Not Found', { status: 404 })
    }

    const gql = await http(app).graphql('query { viewer { id name } }')
    gql.assertNoErrors().assertDataPath('viewer.id', 7)

    const gqlErr = await http(app).graphql('query { fail }')
    gqlErr.assertHasError(/UNAUTHENTICATED/)

    const rpcRes = await http(app).rpc('math.add', [1, 2])
    rpcRes.assertOk().assertJsonPath('result', 'called:math.add')

    const upRes = await http(app)
      .multipart()
      .field('name', 'Ada')
      .attach('avatar', 'png-bytes', 'ada.png', 'image/png')
      .post('/upload')
    upRes.assertOk().assertJson({ name: 'Ada', filename: 'ada.png', size: 9 })

    const dlRes = await http(app).get('/export.csv')
    dlRes.assertOk().assertDownload('report.csv', { contentType: /text\/csv/ })

    const fuzzRes = await http.fuzzOpenApi(app, {
      paths: { '/api/items/{id}': { get: {}, post: {} } },
    }, { runsPerOperation: 3, seed: 42 })
    expect(fuzzRes.totalRequests).toBe(6)
  })

  test('runs OWASP security probes cleanly against hardened endpoints', async () => {
    const hardenedApp = async (req: Request): Promise<Response> => {
      const url = new URL(req.url)
      if (url.pathname === '/search')
        return Response.json({ results: [] })
      if (url.pathname.startsWith('/files/')) {
        if (url.pathname.includes('..') || url.pathname.includes('%2e'))
          return new Response('Forbidden', { status: 403 })
        return new Response('ok')
      }
      if (url.pathname === '/login') {
        const next = url.searchParams.get('next') ?? '/'
        const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/'
        return new Response(null, { status: 302, headers: { Location: safeNext } })
      }
      if (url.pathname === '/users') {
        const raw = await req.json() as Record<string, unknown>
        return Response.json({ name: raw.name ?? 'anon', role: 'member' })
      }
      if (url.pathname === '/cors') {
        const origin = req.headers.get('origin') ?? ''
        const headers: Record<string, string> = {}
        if (origin === 'https://app.stacksjs.org')
          headers['Access-Control-Allow-Origin'] = origin
        return new Response('ok', { headers })
      }
      return new Response('Not Found', { status: 404 })
    }

    await security.assertRejectsSqli(hardenedApp, '/search?q=')
    await security.assertRejectsPathTraversal(hardenedApp, '/files/')
    await security.assertRejectsOpenRedirect(hardenedApp, '/login?next=')
    await security.assertRejectsMassAssignment(hardenedApp, '/users', { role: 'admin', isAdmin: true }, { basePayload: { name: 'Ada' } })
    await security.assertRejectsPrototypePollution(hardenedApp, '/users')
    await security.assertCorsPolicy(hardenedApp, '/cors', {
      allowedOrigin: 'https://app.stacksjs.org',
      disallowedOrigin: 'https://evil.example.com',
    })
  })
})
