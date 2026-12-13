/**
 * Authentication, Authorization, JWT & Software Passkey Testing (`besting/auth`)
 *
 * Includes `actingAs`, gate/policy checks, zero-dep HS256 JWT mint/verify,
 * and a pure `node:crypto` software WebAuthn Passkey authenticator.
 */
import { afterEach } from 'bun:test'
import { createHash, createHmac, createSign, generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto'

export interface AuthUser {
  id: string | number
  email?: string
  name?: string
  role?: string
  roles?: string[]
  abilities?: string[]
  [key: string]: unknown
}

export type GateCheck = (user: AuthUser | null, ...args: unknown[]) => boolean

interface AuthState {
  guard: string
  user: AuthUser | null
  abilities: Set<string>
  gates: Map<string, GateCheck>
}

const state: AuthState = {
  guard: 'web',
  user: null,
  abilities: new Set(),
  gates: new Map(),
}

function base64UrlEncode(input: Buffer | Uint8Array | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input)
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (input.length % 4)) % 4)
  return Buffer.from(padded, 'base64')
}

export function actingAs(
  user: AuthUser,
  options: { guard?: string, abilities?: string[] } = {},
): AuthUser {
  state.guard = options.guard ?? 'web'
  state.user = user
  state.abilities = new Set(options.abilities ?? user.abilities ?? [])
  return user
}

export function actingAsGuest(guard: string = 'web'): void {
  state.guard = guard
  state.user = null
  state.abilities.clear()
}

export function currentUser(): AuthUser | null {
  return state.user
}

export function defineGate(ability: string, check: GateCheck): void {
  state.gates.set(ability, check)
}

export function resetAuth(): void {
  state.guard = 'web'
  state.user = null
  state.abilities.clear()
  state.gates.clear()
}

export function createTestJwt(
  payload: Record<string, unknown>,
  secret: string,
  options: { expiresInSeconds?: number } = {},
): string {
  const nowSec = Math.floor(Date.now() / 1000)
  const fullPayload = {
    iat: nowSec,
    ...(options.expiresInSeconds !== undefined ? { exp: nowSec + options.expiresInSeconds } : {}),
    ...payload,
  }
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = base64UrlEncode(JSON.stringify(fullPayload))
  const sig = base64UrlEncode(createHmac('sha256', secret).update(`${header}.${body}`).digest())
  return `${header}.${body}.${sig}`
}

export function verifyTestJwt<T extends Record<string, unknown> = Record<string, unknown>>(
  token: string,
  secret: string,
): { valid: boolean, payload?: T, reason?: string } {
  const parts = token.split('.')
  if (parts.length !== 3)
    return { valid: false, reason: 'Malformed JWT' }
  const [header, body, sig] = parts
  const expected = base64UrlEncode(createHmac('sha256', secret).update(`${header}.${body}`).digest())
  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b))
    return { valid: false, reason: 'Invalid JWT signature' }

  const payload = JSON.parse(base64UrlDecode(body).toString('utf8')) as T & { exp?: number }
  if (typeof payload.exp === 'number' && Math.floor(Date.now() / 1000) > payload.exp)
    return { valid: false, reason: 'JWT expired' }

  return { valid: true, payload }
}

// =============================================================================
// Pure `node:crypto` Software WebAuthn / Passkey Authenticator
// =============================================================================

export interface PasskeyCredential {
  id: string
  rawId: string
  publicKeyPem: string
  rpId: string
  origin: string
  signCount: number
  signChallenge: (challenge: string, options?: { userVerified?: boolean }) => PasskeyAssertion
}

export interface PasskeyAssertion {
  id: string
  rawId: string
  type: 'public-key'
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
  }
}

export interface SoftwarePasskeyFactory {
  create: (options: { rpId: string, origin: string }) => PasskeyCredential
}

export const passkey: SoftwarePasskeyFactory = {
  create(options: { rpId: string, origin: string }): PasskeyCredential {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const rawIdBuf = randomBytes(32)
    const id = base64UrlEncode(rawIdBuf)
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const credential: PasskeyCredential = {
      id,
      rawId: id,
      publicKeyPem,
      rpId: options.rpId,
      origin: options.origin,
      signCount: 0,
      signChallenge(challenge: string, opts: { userVerified?: boolean } = {}): PasskeyAssertion {
        credential.signCount++
        const clientData = JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: options.origin,
          crossOrigin: false,
        })
        const clientDataBuf = Buffer.from(clientData, 'utf8')
        const rpIdHash = createHash('sha256').update(options.rpId).digest()
        const flags = Buffer.from([opts.userVerified === false ? 0x01 : 0x05]) // UP | UV
        const counter = Buffer.alloc(4)
        counter.writeUInt32BE(credential.signCount, 0)
        const authenticatorData = Buffer.concat([rpIdHash, flags, counter])
        const clientDataHash = createHash('sha256').update(clientDataBuf).digest()

        const signer = createSign('SHA256')
        signer.update(Buffer.concat([authenticatorData, clientDataHash]))
        signer.end()
        const sig = signer.sign(privateKey)

        return {
          id,
          rawId: id,
          type: 'public-key',
          response: {
            clientDataJSON: base64UrlEncode(clientDataBuf),
            authenticatorData: base64UrlEncode(authenticatorData),
            signature: base64UrlEncode(sig),
          },
        }
      },
    }

    return credential
  },
}

export interface PolicyMatrixOptions<TResource = unknown> {
  roles: Record<string, AuthUser | null>
  resource?: TResource
  /** Map of action name -> array of role names allowed to perform that action. */
  expect: Record<string, readonly string[]>
}

export type PolicyEvaluator<TResource = unknown> =
  | ((user: AuthUser | null, action: string, resource?: TResource) => boolean | Promise<boolean>)
  | Record<string, (user: AuthUser | null, resource?: TResource) => boolean | Promise<boolean>>

export interface AuthHelper {
  actingAs: typeof actingAs
  actingAsGuest: typeof actingAsGuest
  user: () => AuthUser | null
  defineGate: typeof defineGate
  createJwt: typeof createTestJwt
  verifyJwt: typeof verifyTestJwt
  passkey: SoftwarePasskeyFactory
  testPolicyMatrix: <TResource = unknown>(policy: PolicyEvaluator<TResource>, options: PolicyMatrixOptions<TResource>) => Promise<number>
  assertAuthenticated: (guard?: string) => AuthHelper
  assertAuthenticatedAs: (user: Pick<AuthUser, 'id'>) => AuthHelper
  assertGuest: () => AuthHelper
  assertCan: (ability: string, ...args: unknown[]) => AuthHelper
  assertCannot: (ability: string, ...args: unknown[]) => AuthHelper
  reset: typeof resetAuth
}

export const auth: AuthHelper = {
  actingAs,
  actingAsGuest,
  user: currentUser,
  defineGate,
  createJwt: createTestJwt,
  verifyJwt: verifyTestJwt,
  passkey,
  async testPolicyMatrix<TResource = unknown>(
    policy: PolicyEvaluator<TResource>,
    options: PolicyMatrixOptions<TResource>,
  ): Promise<number> {
    const failures: string[] = []
    let checked = 0
    for (const [action, allowedRoles] of Object.entries(options.expect)) {
      const allowedSet = new Set(allowedRoles)
      for (const [roleName, user] of Object.entries(options.roles)) {
        const expected = allowedSet.has(roleName)
        let actual: boolean
        if (typeof policy === 'function') {
          actual = Boolean(await policy(user, action, options.resource))
        }
        else {
          const fn = policy[action]
          if (typeof fn !== 'function')
            throw new Error(`Policy object is missing evaluator for action "${action}".`)
          actual = Boolean(await fn(user, options.resource))
        }
        checked++
        if (actual !== expected)
          failures.push(`action="${action}" role="${roleName}": expected ${expected ? 'ALLOW' : 'DENY'}, got ${actual ? 'ALLOW' : 'DENY'}`)
      }
    }
    if (failures.length > 0)
      throw new Error(`RBAC/ABAC policy matrix failed (${failures.length} mismatch(es)):\n  - ${failures.join('\n  - ')}`)
    return checked
  },
  assertAuthenticated(guard?: string) {
    if (!state.user)
      throw new Error('Expected user to be authenticated, but current session is guest.')
    if (guard && state.guard !== guard)
      throw new Error(`Expected user to be authenticated on guard "${guard}", got "${state.guard}".`)
    return auth
  },
  assertAuthenticatedAs(user: Pick<AuthUser, 'id'>) {
    if (!state.user || state.user.id !== user.id)
      throw new Error(`Expected authenticated user id=${String(user.id)}, got ${String(state.user?.id ?? 'guest')}.`)
    return auth
  },
  assertGuest() {
    if (state.user)
      throw new Error(`Expected guest session, but authenticated as id=${String(state.user.id)}.`)
    return auth
  },
  assertCan(ability: string, ...args: unknown[]) {
    const gate = state.gates.get(ability)
    const allowed = gate ? gate(state.user, ...args) : state.abilities.has(ability)
    if (!allowed)
      throw new Error(`Expected current user to be authorized for "${ability}".`)
    return auth
  },
  assertCannot(ability: string, ...args: unknown[]) {
    const gate = state.gates.get(ability)
    const allowed = gate ? gate(state.user, ...args) : state.abilities.has(ability)
    if (allowed)
      throw new Error(`Expected current user NOT to be authorized for "${ability}".`)
    return auth
  },
  reset: resetAuth,
}

try {
  afterEach(() => {
    state.user = null
    state.abilities.clear()
  })
}
catch {}
