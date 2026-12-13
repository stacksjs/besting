import { describe, expect, test } from '../src/test'
import { clock } from '../src/time'
import { signUrl, url, verifySignedUrl } from '../src/url'

describe('URL Testing & Signed URLs (`besting/url`)', () => {
  test('inspects, mutates, and asserts URL components', () => {
    url('https://stacksjs.org/docs/testing?tab=api&page=2#matchers')
      .assertProtocol('https')
      .assertHost('stacksjs.org')
      .assertPath('/docs/testing')
      .assertQuery({ tab: 'api', page: 2 })
      .assertHasQuery('tab')
      .assertMissingQuery('debug')
      .assertHash('matchers')

    const built = url('https://stacksjs.org').withPath('/api/users').withQuery({ active: true }).toString()
    expect(built).toBe('https://stacksjs.org/api/users?active=true')
  })

  test('signs and verifies URLs with expiration synced to clock.travel()', () => {
    clock.freeze('2026-06-01T12:00:00Z')
    const signed = signUrl('https://stacksjs.org/verify/42', {
      secret: 'super-secret',
      expiresInSeconds: 60,
    })

    url(signed).assertHasValidSignature('super-secret')
    expect(verifySignedUrl(signed, { secret: 'wrong-secret' }).valid).toBe(false)

    clock.travel(90).seconds()
    url(signed).assertInvalidSignature('super-secret')
  })
})
