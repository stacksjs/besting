import { api, http, httpFake } from '../src/api'
import { describe, expect, test } from '../src/test'

function createSampleApp(): (req: Request) => Response | Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const u = new URL(req.url)

    if (req.method === 'POST' && u.pathname === '/login') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'session=tok_123; Path=/; HttpOnly; SameSite=Lax',
        },
      })
    }

    if (req.method === 'GET' && u.pathname === '/me') {
      const cookie = req.headers.get('cookie') ?? ''
      const auth = req.headers.get('authorization') ?? ''
      if (!cookie.includes('session=tok_123') && !auth.startsWith('Bearer '))
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      return Response.json({ id: 7, name: 'Chris', email: 'chris@stacksjs.org', roles: ['admin'] })
    }

    if (req.method === 'POST' && u.pathname === '/api/posts') {
      const body = await req.json() as { title?: string }
      if (!body.title) {
        return Response.json({
          errors: { title: ['The title field is required.'] },
        }, { status: 422 })
      }
      return Response.json({ data: { id: 101, title: body.title, status: 'published' } }, { status: 201 })
    }

    if (u.pathname === '/old') {
      return new Response(null, { status: 302, headers: { Location: '/new' } })
    }

    return Response.json({ error: 'Not Found' }, { status: 404 })
  }
}

describe('HTTP / API Testing (`besting/http`)', () => {
  test('tests in-process handlers with fluent synchronous assertions and AssertableJson', async () => {
    const app = createSampleApp()

    const created = await http(app)
      .withBearer('secret-jwt')
      .post('/api/posts', { title: 'Besting 0.1' })

    created
      .assertCreated()
      .assertHeader('content-type', /application\/json/)
      .assertJsonPath('data.title', 'Besting 0.1')
      .assertJsonStructure({ data: ['id', 'title', 'status'] })
      .assertJsonFragment({ status: 'published' })
      .assertJson(json => json
        .has('data', data => data
          .where('title', 'Besting 0.1')
          .whereType('id', 'integer')
          .missing('password')
          .etc(),
        ),
      )

    const invalid = await api(app).post('/api/posts', {})
    invalid
      .assertUnprocessable()
      .assertValidationErrors({ title: /required/ })

    const redirected = await http(app).get('/old')
    redirected.assertRedirect('/new')
  })

  test('persists cookies across requests with http.session()', async () => {
    const session = http.session(createSampleApp())

    const unauth = await session.get('/me')
    unauth.assertUnauthorized()

    const login = await session.post('/login', { email: 'chris@stacksjs.org' })
    login.assertOk().assertCookie('session', { value: 'tok_123', httpOnly: true, sameSite: 'Lax' })

    const me = await session.get('/me')
    me.assertOk().assertJson({ name: 'Chris' })
  })

  test('validates responses against OpenAPI spec and Standard Schema', async () => {
    const spec = {
      paths: {
        '/api/posts': {
          post: {
            responses: {
              201: {
                content: {
                  'application/json': {
                    schema: { type: 'object', required: ['data'] },
                  },
                },
              },
            },
          },
        },
      },
    }

    const res = await http(createSampleApp()).post('/api/posts', { title: 'OpenAPI Check' })
    res.assertCreated().assertMatchesOpenApi(spec)
  })

  test('intercepts outbound fetch via http.fake() with sequences and stray request blocking', async () => {
    using fake = httpFake({
      'https://api.github.com/repos/*': http.json({ stars: 5000 }),
      'https://api.stripe.com/*': http.sequence().pushStatus(503).push({ id: 'ch_1' }, 200),
    }).preventStrayRequests()

    const gh = await fetch('https://api.github.com/repos/stacksjs/besting')
    expect(await gh.json()).toEqual({ stars: 5000 })

    const s1 = await fetch('https://api.stripe.com/v1/charges', { method: 'POST' })
    expect(s1.status).toBe(503)
    const s2 = await fetch('https://api.stripe.com/v1/charges', { method: 'POST' })
    expect(s2.status).toBe(200)
    expect(await s2.json()).toEqual({ id: 'ch_1' })

    await expect(fetch('https://unmocked.example.test/')).toRejectWith(/Stray outbound HTTP request/)

    fake
      .assertSentCount(3)
      .assertSent('https://api.github.com/*')
      .assertSentInOrder(['https://api.github.com/*', 'https://api.stripe.com/*'])
      .assertNotSent('https://never-called.example.test/*')
  })
})
