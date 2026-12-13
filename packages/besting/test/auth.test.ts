import { actingAs, actingAsGuest, auth, defineGate, passkey } from '../src/auth'
import { describe, expect, test } from '../src/test'
import { clock } from '../src/time'

describe('Auth, JWT & Software Passkeys (`besting/auth`)', () => {
  test('supports actingAs, gates, abilities, and assertions', () => {
    auth.assertGuest()

    const editor = { id: 42, email: 'editor@stacksjs.org', role: 'editor', abilities: ['posts:write'] }
    defineGate('posts:delete', user => user?.role === 'admin')

    actingAs(editor)
    auth
      .assertAuthenticated()
      .assertAuthenticatedAs(editor)
      .assertCan('posts:write')
      .assertCannot('posts:delete')

    actingAsGuest()
    auth.assertGuest()
  })

  test('mints and verifies HS256 JWTs synced with clock.travel()', () => {
    clock.freeze('2026-06-01T12:00:00Z')
    const token = auth.createJwt({ sub: 'user-1', role: 'admin' }, 'jwt-secret', { expiresInSeconds: 120 })

    const ok = auth.verifyJwt(token, 'jwt-secret')
    expect(ok.valid).toBe(true)
    expect(ok.payload?.sub).toBe('user-1')
    expect(auth.verifyJwt(token, 'wrong').valid).toBe(false)

    clock.travel(5).minutes()
    expect(auth.verifyJwt(token, 'jwt-secret').valid).toBe(false)
  })

  test('generates real P-256 software WebAuthn passkey assertions', () => {
    const cred = passkey.create({ rpId: 'stacksjs.org', origin: 'https://stacksjs.org' })
    const assertion1 = cred.signChallenge('challenge-abc')
    const assertion2 = cred.signChallenge('challenge-def')

    expect(cred.publicKeyPem).toContain('BEGIN PUBLIC KEY')
    expect(cred.signCount).toBe(2)
    expect(assertion1.type).toBe('public-key')
    expect(assertion1.response.signature).not.toBe(assertion2.response.signature)
  })
})
