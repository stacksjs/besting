/**
 * URL Testing, Building & Signed-URL Verification (`besting/url`)
 *
 * Fluent URL inspection, query parameter assertions, and HMAC signed URL
 * creation/verification integrated with `Date.now()` / `clock.travel()`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export interface SignUrlOptions {
  secret: string
  expiresInSeconds?: number
  signatureParam?: string
  expiresParam?: string
}

function hmacSign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

export function signUrl(rawUrl: string, options: SignUrlOptions): string {
  const u = new URL(rawUrl)
  const sigParam = options.signatureParam ?? 'signature'
  const expParam = options.expiresParam ?? 'expires'

  u.searchParams.delete(sigParam)
  if (options.expiresInSeconds !== undefined) {
    const exp = Math.floor(Date.now() / 1000) + options.expiresInSeconds
    u.searchParams.set(expParam, String(exp))
  }

  const sig = hmacSign(u.toString(), options.secret)
  u.searchParams.set(sigParam, sig)
  return u.toString()
}

export function verifySignedUrl(
  rawUrl: string,
  options: Omit<SignUrlOptions, 'expiresInSeconds'>,
): { valid: boolean, reason?: string } {
  const u = new URL(rawUrl)
  const sigParam = options.signatureParam ?? 'signature'
  const expParam = options.expiresParam ?? 'expires'

  const providedSig = u.searchParams.get(sigParam)
  if (!providedSig)
    return { valid: false, reason: 'Missing signature parameter' }

  const expiresRaw = u.searchParams.get(expParam)
  if (expiresRaw !== null) {
    const expiresSec = Number.parseInt(expiresRaw, 10)
    if (Number.isNaN(expiresSec) || Math.floor(Date.now() / 1000) > expiresSec)
      return { valid: false, reason: 'Signed URL has expired' }
  }

  u.searchParams.delete(sigParam)
  const expectedSig = hmacSign(u.toString(), options.secret)

  const a = Buffer.from(providedSig, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b))
    return { valid: false, reason: 'Invalid URL signature' }

  return { valid: true }
}

export class UrlAssertion {
  readonly parsed: URL

  constructor(input: string | URL) {
    this.parsed = input instanceof URL ? new URL(input.toString()) : new URL(input)
  }

  toString(): string {
    return this.parsed.toString()
  }

  withQuery(params: Record<string, string | number | boolean>): this {
    for (const [k, v] of Object.entries(params))
      this.parsed.searchParams.set(k, String(v))
    return this
  }

  withPath(pathname: string): this {
    this.parsed.pathname = pathname.startsWith('/') ? pathname : `/${pathname}`
    return this
  }

  withHash(hash: string): this {
    this.parsed.hash = hash.startsWith('#') ? hash : `#${hash}`
    return this
  }

  assertProtocol(expected: string): this {
    const norm = expected.endsWith(':') ? expected : `${expected}:`
    if (this.parsed.protocol !== norm)
      throw new Error(`Expected URL protocol "${norm}", got "${this.parsed.protocol}".`)
    return this
  }

  assertHost(expected: string): this {
    if (this.parsed.host !== expected && this.parsed.hostname !== expected)
      throw new Error(`Expected URL host "${expected}", got "${this.parsed.host}".`)
    return this
  }

  assertPath(expected: string | RegExp): this {
    if (expected instanceof RegExp) {
      if (!expected.test(this.parsed.pathname))
        throw new Error(`Expected URL path "${this.parsed.pathname}" to match ${expected}.`)
    }
    else if (this.parsed.pathname !== expected) {
      throw new Error(`Expected URL path "${expected}", got "${this.parsed.pathname}".`)
    }
    return this
  }

  assertQuery(expected: Record<string, string | number | boolean>): this {
    for (const [k, v] of Object.entries(expected)) {
      const actual = this.parsed.searchParams.get(k)
      if (actual !== String(v))
        throw new Error(`Expected URL query "${k}"="${String(v)}", got "${actual ?? 'missing'}".`)
    }
    return this
  }

  assertHasQuery(key: string): this {
    if (!this.parsed.searchParams.has(key))
      throw new Error(`Expected URL to have query parameter "${key}".`)
    return this
  }

  assertMissingQuery(key: string): this {
    if (this.parsed.searchParams.has(key))
      throw new Error(`Expected URL not to have query parameter "${key}".`)
    return this
  }

  assertHash(expected: string): this {
    const norm = expected.startsWith('#') ? expected : `#${expected}`
    if (this.parsed.hash !== norm)
      throw new Error(`Expected URL hash "${norm}", got "${this.parsed.hash}".`)
    return this
  }

  assertHasValidSignature(secret: string): this {
    const result = verifySignedUrl(this.parsed.toString(), { secret })
    if (!result.valid)
      throw new Error(`Expected URL to have a valid signature: ${result.reason}.`)
    return this
  }

  assertInvalidSignature(secret: string): this {
    const result = verifySignedUrl(this.parsed.toString(), { secret })
    if (result.valid)
      throw new Error('Expected URL signature to be invalid or expired, but it was valid.')
    return this
  }
}

export function url(input: string | URL): UrlAssertion {
  return new UrlAssertion(input)
}
