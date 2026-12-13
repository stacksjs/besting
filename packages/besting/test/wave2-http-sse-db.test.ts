import { http } from '../src/api'
import { db } from '../src/database'
import { describe, expect, test } from '../src/test'

describe('Wave 2 HTTP & DB: SSE Streaming, Rate-Limit Burst, Security Headers & Multi-Driver SQL', () => {
  test('streams and asserts Server-Sent Events (SSE) incrementally', async () => {
    const app = (req: Request): Response => {
      const url = new URL(req.url)
      if (url.pathname === '/api/events') {
        const encoder = new TextEncoder()
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': keepalive comment\n\n'))
            controller.enqueue(encoder.encode('id: 1\nevent: connected\ndata: {"ok":true}\n\n'))
            controller.enqueue(encoder.encode('event: chunk\ndata: {"text":"Hello Besting"}\n\n'))
            controller.enqueue(encoder.encode('data: line1\ndata: line2\n\n'))
            controller.close()
          },
        })
        return new Response(body, {
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    await using stream = await http(app).sse('/api/events')
    await stream.assertNextEvent('connected', (d: { ok: boolean }) => d.ok === true)
    await stream.assertNextEvent('chunk', (d: { text: string }) => d.text.includes('Hello'))
    await stream.assertNextEvent('message', 'line1\nline2')
    await stream.assertClosesCleanly()
    expect(stream.events().length).toBe(3)
  })

  test('tests rate-limiting with http().burst() and Retry-After checks', async () => {
    let hits = 0
    const app = (): Response => {
      hits++
      if (hits > 3) {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
        })
      }
      return new Response(JSON.stringify({ ok: true, hit: hits }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const burst = await http(app).burst('/api/login', 6, { method: 'POST', body: { email: 'a@b.c' } })
    burst
      .assertRateLimitedAfter(3)
      .assertHasRetryAfter()
      .assertStatusCounts({ 200: 3, 429: 3 })
  })

  test('validates HTTP security headers cleanly', async () => {
    const secureApp = (): Response => new Response('ok', {
      headers: {
        'Content-Security-Policy': 'default-src \'self\'',
        'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      },
    })

    const res = await http(secureApp).get('/')
    res.assertOk().assertSecurityHeaders({
      csp: /default-src/,
      hsts: true,
      xContentTypeOptions: 'nosniff',
      xFrameOptions: 'DENY',
      referrerPolicy: true,
    })

    const insecureRes = await http(() => new Response('ok')).get('/')
    expect(() => insecureRes.assertSecurityHeaders({ hsts: true })).toThrow(/strict-transport-security/)
  })

  test('SqlTestDatabase works over SQLite bridge and Postgres/MySQL dialect adapters', async () => {
    // 1. Live SQLite via db.sql(db.memory())
    await using sqlDb = db.sql(db.memory())
    await sqlDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, active INTEGER)')
    await sqlDb.insert('items', { name: 'Alpha', active: 1 })
    await sqlDb.assertHas('items', { name: 'Alpha' })
    await sqlDb.assertMissing('items', { name: 'Missing' })
    await sqlDb.assertCount('items', 1)

    await sqlDb.transaction(async (tx) => {
      await tx.insert('items', { name: 'RolledBack', active: 0 })
      await tx.assertCount('items', 2)
    })
    await sqlDb.assertCount('items', 1)

    await sqlDb.assertQueryCount(1, async () => {
      await sqlDb.select('items', { active: 1 })
    })

    // 2. Postgres dialect quoting, $1/$2 placeholders & worker schema isolation
    const executedSql: Array<{ sql: string, params?: unknown[] }> = []
    await using pg = db.sql({
      dialect: 'postgres',
      exec: (sql) => { executedSql.push({ sql }) },
      query: (sql, params) => {
        executedSql.push({ sql, params })
        return [{ cnt: 1 }]
      },
    }, { schema: 'besting_w1' })

    await pg.createSchema('besting_w1')
    await pg.insert('users', { email: 'ada@stacksjs.test', role: 'admin' })
    await pg.assertHas('users', { email: 'ada@stacksjs.test' })
    await pg.dropSchema('besting_w1')

    expect(executedSql[0].sql).toBe('CREATE SCHEMA IF NOT EXISTS "besting_w1"')
    expect(executedSql[2].sql).toContain('INSERT INTO "besting_w1"."users" ("email", "role") VALUES ($1, $2)')
    expect(executedSql[3].sql).toContain('WHERE "email" = $1')
    expect(executedSql[4].sql).toBe('DROP SCHEMA IF EXISTS "besting_w1" CASCADE')

    // 3. MySQL dialect backtick quoting & ? placeholders
    const mysqlSql: string[] = []
    await using mysql = db.sql({
      dialect: 'mysql',
      exec: (sql) => { mysqlSql.push(sql) },
      query: (sql) => {
        mysqlSql.push(sql)
        return [{ cnt: 0 }]
      },
    }, { schema: 'besting_test' })

    await mysql.createSchema('besting_test')
    await mysql.assertMissing('orders', { status: 'void' })
    expect(mysqlSql[0]).toBe('CREATE DATABASE IF NOT EXISTS `besting_test`')
    expect(mysqlSql[2]).toContain('FROM `besting_test`.`orders` WHERE `status` = ?')
  })
})
