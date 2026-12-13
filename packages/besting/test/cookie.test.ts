import { cookie, cookieJar, parseSetCookie, serializeCookie } from '../src/cookie'
import { describe, expect, test } from '../src/test'

describe('Cookie Testing (`besting/cookie`)', () => {
  test('parses, serializes, and asserts Set-Cookie attributes', () => {
    const raw = serializeCookie('sid', 'abc123', {
      path: '/',
      domain: 'stacksjs.org',
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      maxAge: 3600,
    })

    const parsed = parseSetCookie(raw)
    expect(parsed.name).toBe('sid')
    expect(parsed.value).toBe('abc123')

    cookie(raw)
      .assertValue('abc123')
      .assertPath('/')
      .assertDomain('stacksjs.org')
      .assertHttpOnly(true)
      .assertSecure(true)
      .assertSameSite('Strict')
      .assertMaxAge(3600)
  })

  test('manages CookieJar ingestion and expiration removal', () => {
    const jar = cookieJar()
    const headers = new Headers()
    headers.append('Set-Cookie', 'theme=dark; Path=/')
    headers.append('Set-Cookie', 'token=xyz; HttpOnly; SameSite=Lax')
    jar.ingest(headers)

    jar.assertHas('theme', { value: 'dark' })
    jar.assertHas('token', { httpOnly: true, sameSite: 'Lax' })
    expect(jar.toHeader()).toContain('theme=dark')

    const expire = new Headers({ 'Set-Cookie': 'token=; Max-Age=0' })
    jar.ingest(expire)
    jar.assertMissing('token')
  })
})
