/**
 * Automated OWASP & API Security Regression Probe Suite (`besting/security`)
 *
 * Tests any in-process `fetch` handler or URL against SQL injection, path
 * traversal, open redirects, mass assignment, prototype pollution, and CORS
 * misconfigurations.
 */
import type { ApiTarget } from './api'
import { http } from './api'

const DEFAULT_SQLI_PAYLOADS: readonly string[] = [
  '\' OR \'1\'=\'1',
  '1; DROP TABLE users;--',
  '\' UNION SELECT null,null--',
  '" OR 1=1 --',
]

const DEFAULT_TRAVERSAL_PAYLOADS: readonly string[] = [
  '../../etc/passwd',
  '../../../etc/hosts',
  '%2e%2e%2f%2e%2e%2fetc%2fpasswd',
  '..\\..\\windows\\win.ini',
]

const DEFAULT_REDIRECT_PAYLOADS: readonly string[] = [
  'https://evil.example.com',
  '//evil.example.com',
  '///evil.example.com',
  'https:evil.example.com',
]

export interface SecurityHelper {
  assertRejectsSqli: (target: ApiTarget, pathPrefix: string, options?: { payloads?: readonly string[], forbiddenBodyPatterns?: readonly RegExp[] }) => Promise<void>
  assertRejectsPathTraversal: (target: ApiTarget, pathPrefix: string, options?: { payloads?: readonly string[] }) => Promise<void>
  assertRejectsOpenRedirect: (target: ApiTarget, pathPrefix: string, options?: { payloads?: readonly string[] }) => Promise<void>
  assertRejectsMassAssignment: (
    target: ApiTarget,
    pathname: string,
    forbiddenFields: Record<string, unknown>,
    options?: { method?: string, headers?: Record<string, string>, basePayload?: Record<string, unknown> },
  ) => Promise<void>
  assertRejectsPrototypePollution: (target: ApiTarget, pathname: string, options?: { method?: string, headers?: Record<string, string> }) => Promise<void>
  assertCorsPolicy: (
    target: ApiTarget,
    pathname: string,
    options: { allowedOrigin: string, disallowedOrigin: string },
  ) => Promise<void>
}

export const security: SecurityHelper = {
  async assertRejectsSqli(
    target: ApiTarget,
    pathPrefix: string,
    options: { payloads?: readonly string[], forbiddenBodyPatterns?: readonly RegExp[] } = {},
  ): Promise<void> {
    const payloads = options.payloads ?? DEFAULT_SQLI_PAYLOADS
    const sqlErrPatterns = options.forbiddenBodyPatterns ?? [
      /sql syntax/i,
      /sqlite_error/i,
      /syntax error at or near/i,
      /unterminated quoted string/i,
    ]

    for (const payload of payloads) {
      const res = await http(target).get(`${pathPrefix}${encodeURIComponent(payload)}`)
      if (res.status >= 500)
        throw new Error(`SQLi probe "${payload}" caused unhandled HTTP ${res.status} on ${pathPrefix}.`)
      for (const re of sqlErrPatterns) {
        if (re.test(res.text()))
          throw new Error(`SQLi probe "${payload}" leaked database error pattern ${re} in response body.`)
      }
    }
  },

  async assertRejectsPathTraversal(
    target: ApiTarget,
    pathPrefix: string,
    options: { payloads?: readonly string[] } = {},
  ): Promise<void> {
    const payloads = options.payloads ?? DEFAULT_TRAVERSAL_PAYLOADS
    for (const payload of payloads) {
      const res = await http(target).get(`${pathPrefix}${payload}`)
      if (res.ok || /root:x:0:0:|\[extensions\]/i.test(res.text()))
        throw new Error(`Path traversal probe "${payload}" was NOT rejected on ${pathPrefix} (HTTP ${res.status}).`)
    }
  },

  async assertRejectsOpenRedirect(
    target: ApiTarget,
    pathPrefix: string,
    options: { payloads?: readonly string[] } = {},
  ): Promise<void> {
    const payloads = options.payloads ?? DEFAULT_REDIRECT_PAYLOADS
    for (const payload of payloads) {
      const res = await http(target).followRedirects(false).get(`${pathPrefix}${encodeURIComponent(payload)}`)
      const loc = res.headers.get('location') ?? ''
      if (res.status >= 300 && res.status < 400 && /evil\.example\.com/i.test(loc))
        throw new Error(`Open redirect vulnerability detected for "${payload}": redirected to "${loc}".`)
    }
  },

  async assertRejectsMassAssignment(
    target: ApiTarget,
    pathname: string,
    forbiddenFields: Record<string, unknown>,
    options: { method?: string, headers?: Record<string, string>, basePayload?: Record<string, unknown> } = {},
  ): Promise<void> {
    const client = options.headers ? http(target).withHeaders(options.headers) : http(target)
    const body = { ...(options.basePayload ?? {}), ...forbiddenFields }
    const res = await client.request(options.method ?? 'POST', pathname, body)
    if (!res.ok)
      return // Rejected with 4xx — safe

    let parsed: Record<string, unknown> | null = null
    try {
      parsed = res.json<Record<string, unknown>>()
    }
    catch {
      return
    }
    const checkObj = (parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed) as Record<string, unknown>
    for (const [field, injectedVal] of Object.entries(forbiddenFields)) {
      if (checkObj && field in checkObj && JSON.stringify(checkObj[field]) === JSON.stringify(injectedVal))
        throw new Error(`Mass-assignment vulnerability: forbidden field "${field}"=${JSON.stringify(injectedVal)} was accepted on ${pathname}.`)
    }
  },

  async assertRejectsPrototypePollution(
    target: ApiTarget,
    pathname: string,
    options: { method?: string, headers?: Record<string, string> } = {},
  ): Promise<void> {
    const client = options.headers ? http(target).withHeaders(options.headers) : http(target)
    const payload = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}'
    const res = await client.withHeader('Content-Type', 'application/json').request(options.method ?? 'POST', pathname, payload)
    if (res.status >= 500)
      throw new Error(`Prototype pollution payload caused HTTP ${res.status} on ${pathname}.`)
    if ((({}) as Record<string, unknown>).polluted === true) {
      delete (Object.prototype as Record<string, unknown>).polluted
      throw new Error(`CRITICAL: Prototype pollution succeeded via ${pathname}!`)
    }
  },

  async assertCorsPolicy(
    target: ApiTarget,
    pathname: string,
    options: { allowedOrigin: string, disallowedOrigin: string },
  ): Promise<void> {
    const good = await http(target).withHeader('Origin', options.allowedOrigin).get(pathname)
    const goodAcao = good.headers.get('access-control-allow-origin')
    if (goodAcao !== options.allowedOrigin && goodAcao !== '*')
      throw new Error(`Expected allowed origin "${options.allowedOrigin}" to be permitted by CORS on ${pathname}, got "${goodAcao ?? 'none'}".`)

    const bad = await http(target).withHeader('Origin', options.disallowedOrigin).get(pathname)
    const badAcao = bad.headers.get('access-control-allow-origin')
    if (badAcao === options.disallowedOrigin || badAcao === '*')
      throw new Error(`CORS policy leaked disallowed origin "${options.disallowedOrigin}" on ${pathname} (ACAO="${badAcao}").`)
  },
}
