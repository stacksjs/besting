import { api, assertResponse, http } from '../src/api'
import { describe, expect, test } from '../src/test'

describe('Enhanced API & Response Helpers', () => {
  test('supports assertResponse() helper and query parameter chaining', async () => {
    const handler = (req: Request): Response => {
      const u = new URL(req.url)
      return Response.json({
        filter: u.searchParams.get('filter'),
        page: u.searchParams.get('page'),
        auth: req.headers.get('authorization'),
      })
    }

    const res = await api(handler)
      .withQuery({ filter: 'active', page: 2 })
      .withBasicAuth('alice', 'secret')
      .acceptJson()
      .get('/users')

    res
      .assertOk()
      .assertJsonPath('filter', 'active')
      .assertJsonPath('page', '2')
      .assertJsonPath('auth', `Basic ${Buffer.from('alice:secret').toString('base64')}`)

    const raw = http.json({ status: 'healthy', count: 3 }, 200)
    const wrapped = await assertResponse(raw)
    wrapped.assertOk().assertJson({ status: 'healthy', count: 3 })
    expect(wrapped.json<{ count: number }>().count).toBe(3)
  })
})
