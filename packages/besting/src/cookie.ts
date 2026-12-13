/**
 * Cookie Testing Utilities (`besting/cookie`)
 *
 * Parse `Set-Cookie` headers, manage stateful cookie jars across HTTP requests,
 * and write readable assertions on cookie attributes.
 */

export interface ParsedCookie {
  name: string
  value: string
  domain?: string
  path?: string
  expires?: Date
  maxAge?: number
  httpOnly: boolean
  secure: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

export interface CookieExpectOptions {
  value?: string | RegExp
  domain?: string
  path?: string
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
  maxAge?: number
  expired?: boolean
}

export function parseSetCookie(header: string): ParsedCookie {
  const parts = header.split(';').map(p => p.trim()).filter(Boolean)
  const first = parts[0] ?? ''
  const eqIdx = first.indexOf('=')
  const name = eqIdx >= 0 ? first.slice(0, eqIdx).trim() : first
  const value = eqIdx >= 0 ? first.slice(eqIdx + 1).trim() : ''

  const cookie: ParsedCookie = {
    name,
    value,
    httpOnly: false,
    secure: false,
  }

  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]
    const idx = part.indexOf('=')
    const attrName = (idx >= 0 ? part.slice(0, idx) : part).trim().toLowerCase()
    const attrVal = idx >= 0 ? part.slice(idx + 1).trim() : ''

    if (attrName === 'httponly')
      cookie.httpOnly = true
    else if (attrName === 'secure')
      cookie.secure = true
    else if (attrName === 'domain')
      cookie.domain = attrVal
    else if (attrName === 'path')
      cookie.path = attrVal
    else if (attrName === 'max-age')
      cookie.maxAge = Number.parseInt(attrVal, 10)
    else if (attrName === 'expires')
      cookie.expires = new Date(attrVal)
    else if (attrName === 'samesite') {
      const lower = attrVal.toLowerCase()
      if (lower === 'strict')
        cookie.sameSite = 'Strict'
      else if (lower === 'lax')
        cookie.sameSite = 'Lax'
      else if (lower === 'none')
        cookie.sameSite = 'None'
    }
  }

  return cookie
}

export function serializeCookie(name: string, value: string, options: Partial<Omit<ParsedCookie, 'name' | 'value'>> = {}): string {
  const parts = [`${name}=${value}`]
  if (options.path)
    parts.push(`Path=${options.path}`)
  if (options.domain)
    parts.push(`Domain=${options.domain}`)
  if (options.maxAge !== undefined)
    parts.push(`Max-Age=${options.maxAge}`)
  if (options.expires)
    parts.push(`Expires=${options.expires.toUTCString()}`)
  if (options.httpOnly)
    parts.push('HttpOnly')
  if (options.secure)
    parts.push('Secure')
  if (options.sameSite)
    parts.push(`SameSite=${options.sameSite}`)
  return parts.join('; ')
}

export function extractSetCookies(headers: Headers): ParsedCookie[] {
  const raw = typeof (headers as any).getSetCookie === 'function'
    ? ((headers as any).getSetCookie() as string[])
    : (headers.get('set-cookie') ? [headers.get('set-cookie')!] : [])
  return raw.map(parseSetCookie)
}

export class CookieAssertion {
  readonly cookie: ParsedCookie

  constructor(cookie: ParsedCookie) {
    this.cookie = cookie
  }

  assertValue(expected: string | RegExp): this {
    if (expected instanceof RegExp) {
      if (!expected.test(this.cookie.value))
        throw new Error(`Expected cookie "${this.cookie.name}" value "${this.cookie.value}" to match ${expected}.`)
    }
    else if (this.cookie.value !== expected) {
      throw new Error(`Expected cookie "${this.cookie.name}" value "${expected}", got "${this.cookie.value}".`)
    }
    return this
  }

  assertHttpOnly(expected: boolean = true): this {
    if (this.cookie.httpOnly !== expected)
      throw new Error(`Expected cookie "${this.cookie.name}" HttpOnly=${expected}, got ${this.cookie.httpOnly}.`)
    return this
  }

  assertSecure(expected: boolean = true): this {
    if (this.cookie.secure !== expected)
      throw new Error(`Expected cookie "${this.cookie.name}" Secure=${expected}, got ${this.cookie.secure}.`)
    return this
  }

  assertSameSite(expected: 'Strict' | 'Lax' | 'None'): this {
    if (this.cookie.sameSite !== expected)
      throw new Error(`Expected cookie "${this.cookie.name}" SameSite="${expected}", got "${this.cookie.sameSite ?? 'unset'}".`)
    return this
  }

  assertPath(expected: string): this {
    if (this.cookie.path !== expected)
      throw new Error(`Expected cookie "${this.cookie.name}" Path="${expected}", got "${this.cookie.path ?? 'unset'}".`)
    return this
  }

  assertDomain(expected: string): this {
    if (this.cookie.domain !== expected)
      throw new Error(`Expected cookie "${this.cookie.name}" Domain="${expected}", got "${this.cookie.domain ?? 'unset'}".`)
    return this
  }

  assertMaxAge(expected: number): this {
    if (this.cookie.maxAge !== expected)
      throw new Error(`Expected cookie "${this.cookie.name}" Max-Age=${expected}, got ${this.cookie.maxAge}.`)
    return this
  }

  assertExpired(): this {
    const expired = (this.cookie.maxAge !== undefined && this.cookie.maxAge <= 0)
      || (this.cookie.expires !== undefined && this.cookie.expires.getTime() <= Date.now())
    if (!expired)
      throw new Error(`Expected cookie "${this.cookie.name}" to be expired.`)
    return this
  }
}

export class CookieJar {
  private readonly store = new Map<string, ParsedCookie>()

  set(name: string, value: string, options: Partial<Omit<ParsedCookie, 'name' | 'value'>> = {}): this {
    this.store.set(name, {
      name,
      value,
      httpOnly: Boolean(options.httpOnly),
      secure: Boolean(options.secure),
      domain: options.domain,
      path: options.path,
      expires: options.expires,
      maxAge: options.maxAge,
      sameSite: options.sameSite,
    })
    return this
  }

  ingest(headers: Headers): this {
    for (const parsed of extractSetCookies(headers)) {
      const isExpired = (parsed.maxAge !== undefined && parsed.maxAge <= 0)
        || (parsed.expires !== undefined && parsed.expires.getTime() <= Date.now())
      if (isExpired)
        this.store.delete(parsed.name)
      else
        this.store.set(parsed.name, parsed)
    }
    return this
  }

  get(name: string): ParsedCookie | undefined {
    return this.store.get(name)
  }

  has(name: string): boolean {
    return this.store.has(name)
  }

  delete(name: string): this {
    this.store.delete(name)
    return this
  }

  clear(): this {
    this.store.clear()
    return this
  }

  all(): ParsedCookie[] {
    return Array.from(this.store.values())
  }

  toHeader(): string {
    return Array.from(this.store.values()).map(c => `${c.name}=${c.value}`).join('; ')
  }

  assertHas(name: string, options?: CookieExpectOptions): CookieAssertion {
    const c = this.store.get(name)
    if (!c)
      throw new Error(`Expected CookieJar to contain cookie "${name}".`)
    const assertion = new CookieAssertion(c)
    if (options?.value !== undefined)
      assertion.assertValue(options.value)
    if (options?.httpOnly !== undefined)
      assertion.assertHttpOnly(options.httpOnly)
    if (options?.secure !== undefined)
      assertion.assertSecure(options.secure)
    if (options?.sameSite !== undefined)
      assertion.assertSameSite(options.sameSite)
    if (options?.path !== undefined)
      assertion.assertPath(options.path)
    if (options?.domain !== undefined)
      assertion.assertDomain(options.domain)
    if (options?.maxAge !== undefined)
      assertion.assertMaxAge(options.maxAge)
    if (options?.expired)
      assertion.assertExpired()
    return assertion
  }

  assertMissing(name: string): this {
    if (this.store.has(name))
      throw new Error(`Expected CookieJar not to contain cookie "${name}".`)
    return this
  }
}

export function cookieJar(): CookieJar {
  return new CookieJar()
}

export function cookie(rawHeaderOrParsed: string | ParsedCookie): CookieAssertion {
  const parsed = typeof rawHeaderOrParsed === 'string' ? parseSetCookie(rawHeaderOrParsed) : rawHeaderOrParsed
  return new CookieAssertion(parsed)
}
