import { arch } from '../src/arch'
import { bench, parseByteSize } from '../src/bench'
import { createFaultsController } from '../src/faults'
import { isolatedCommand, runIsolated } from '../src/isolated'
import { createTempDir } from '../src/process'
import { arb, forAll } from '../src/prop'
import { describe, expect, test } from '../src/test'
import { clock, freezeTime, travel, travelBack } from '../src/time'

describe('Clock & Time Travel', () => {
  test('freezes time, travels forward/backward, and auto-restores', () => {
    freezeTime('2026-06-01T10:00:00Z')
    expect(clock.isFrozen()).toBe(true)
    expect(new Date().toISOString()).toBe('2026-06-01T10:00:00.000Z')

    travel(5).days()
    expect(new Date().toISOString()).toBe('2026-06-06T10:00:00.000Z')

    clock.travel(-2).hours()
    expect(new Date().toISOString()).toBe('2026-06-06T08:00:00.000Z')

    travelBack()
    expect(clock.isFrozen()).toBe(false)
  })

  test('supports scoped clock.withFrozen() for async callbacks', async () => {
    const inside = await clock.withFrozen('2030-01-15T00:00:00Z', async (now) => {
      expect(now.toISOString()).toBe('2030-01-15T00:00:00.000Z')
      return Date.now()
    })
    expect(inside).toBe(Date.parse('2030-01-15T00:00:00Z'))
    expect(clock.isFrozen()).toBe(false)
  })
})

describe('Chaos & Fault Injection', () => {
  test('injects deterministic HTTP faults and respects times()', async () => {
    const controller = createFaultsController()
    const baseFetch = (async () => new Response('ok', { status: 200 })) as typeof fetch
    const wrapped = controller.wrapFetch(baseFetch)

    const rule = controller.inject({
      target: 'fetch',
      match: '/api/pay',
      status: 503,
      body: { error: 'unavailable' },
      times: 1,
    })

    const first = await wrapped('https://example.test/api/pay')
    expect(first.status).toBe(503)
    expect(await first.json()).toEqual({ error: 'unavailable' })

    const second = await wrapped('https://example.test/api/pay')
    expect(second.status).toBe(200)
    expect(rule.hits()).toBe(1)
    expect(rule.failures()).toBe(1)
  })

  test('supports custom non-HTTP target faults via maybeFail()', async () => {
    const controller = createFaultsController()
    controller.onTarget('db', 'users').throwError('connection reset').times(1)
    await expect(controller.maybeFail('db', { key: 'users' })).toRejectWith('connection reset')
    await expect(controller.maybeFail('db', { key: 'users' })).toResolve()
  })
})

describe('Isolated Runner', () => {
  test('builds isolated command lines and executes a script cleanly', async () => {
    expect(isolatedCommand('foo.test.ts')).toContain('test')
    expect(isolatedCommand('foo.ts')).not.toContain('test')

    await using tmp = createTempDir('besting-iso-')
    const script = tmp.file('hello.ts', 'console.log(`ENV=${process.env.BESTING_ISO_TEST}`)\n')
    const res = await runIsolated(script, {
      env: { BESTING_ISO_TEST: 'isolated-ok' },
      timeoutMs: 10_000,
    })
    expect(res.code).toBe(0)
    expect(res.timedOut).toBe(false)
    expect(res.stdout).toContain('ENV=isolated-ok')
  })
})

describe('Architecture Contract Rules', () => {
  test('detects forbidden imports, forbidden tokens, and circular dependencies', () => {
    using tmp = createTempDir('besting-arch-')
    tmp.file('src/domain/user.ts', `import { helper } from './helper'\nexport const u = helper\n`)
    tmp.file('src/domain/helper.ts', `import { u } from './user'\nexport const helper = u\n`)
    tmp.file('src/domain/bad.ts', `import { db } from '../infra/db'\nconsole.log(db)\n`)

    const violations = arch('domain purity')
      .in(tmp.path)
      .files('src/domain/**/*.ts')
      .expectNotToImport('../infra/*')
      .expectNotToUse('console.log')
      .expectNoCircularDependencies()
      .check()

    expect(violations.some(v => v.rule === 'expectNotToImport')).toBe(true)
    expect(violations.some(v => v.rule === 'expectNotToUse')).toBe(true)
    expect(violations.some(v => v.rule === 'expectNoCircularDependencies')).toBe(true)
  })
})

describe('Property-Based Testing & Benchmarking', () => {
  test('runs deterministic property tests and shrinks counterexamples', async () => {
    await forAll(arb.object({
      email: arb.email(),
      id: arb.uuid(),
      age: arb.int(0, 120),
    }), (user) => {
      expect(user.email).toBeEmail()
      expect(user.id).toBeUuid()
      expect(user.age).toBeBetween(0, 120)
    }, { runs: 40, seed: 42 })

    await expect(
      forAll(arb.int(0, 100), n => n < 10, { runs: 50, seed: 7 }),
    ).toRejectWith(/counterexample 10/)
  })

  test('runs micro-benchmarks with latency and memory budgets', async () => {
    expect(parseByteSize('2MB')).toBe(2 * 1024 * 1024)
    const result = await bench('json roundtrip', () => JSON.parse(JSON.stringify({ a: 1, b: [2, 3] })))
      .warmup(2)
      .iterations(20)
      .assertP95Under(50)
    expect(result.iterations).toBe(20)
    expect(result.opsPerSec).toBePositive()
  })
})
