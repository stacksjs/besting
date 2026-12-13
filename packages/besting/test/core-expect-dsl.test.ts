import { createTempDir } from '../src/process'
import { defineConfig, loadConfig, resolveConfig } from '../src/config'
import {
  best,
  cartesian,
  dataset,
  describe,
  expect,
  expectTypeOf,
  flushSoftErrors,
  getSoftErrors,
  resetSoftErrors,
  test,
  testGroup,
} from '../src/test'

describe('Besting Core Assertion Engine', () => {
  test('supports fluent .and chaining with proper .not reset', () => {
    expect('hello-world')
      .toBeString()
      .and.toBeSlug()
      .and.toStartWith('hello')
      .and.toEndWith('world')
      .and.not.toBeEmpty()
      .and.toHaveLength(11)
  })

  test('supports type, string, numeric, collection, object, and date matchers', () => {
    expect(42).toBeNumber().and.toBeInt().and.toBePositive().and.toBeEven().and.toBeBetween(40, 50).and.toBeWithin(2, 43)
    expect(3.14).toBeFloat().and.not.toBeInt()
    expect(-7).toBeNegative().and.toBeOdd()
    expect(true).toBeBool()
    expect(() => {}).toBeFunction()
    expect(Promise.resolve(1)).toBePromise()
    expect([1, 2, 3]).toBeArray().and.toBeIterable().and.toBeSorted().and.toHaveUniqueItems().and.toHaveCount(3).and.toContainAll([1, 3]).and.toContainAny([3, 99])
    expect({ a: 1, b: { c: 2 } }).toBePlainObject().and.toHaveKeys(['a', 'b']).and.toHaveOnlyKeys(['a', 'b']).and.toEqualSubset({ b: { c: 2 } })
    expect({ users: [{ id: 1, name: 'Ada' }, { id: 2, name: 'Linus' }] }).toMatchStructure({ users: { '*': ['id', 'name'] } })

    expect('550e8400-e29b-41d4-a716-446655440000').toBeUuid()
    expect('01ARZ3NDEKTSV4RRFFQ69G5FAV').toBeUlid()
    expect('chris@stacksjs.org').toBeEmail().and.toContainIgnoringCase('STACKSJS')
    expect('https://stacksjs.org/docs').toBeUrl()
    expect('{"ok":true}').toBeJson()
    expect('2026-06-01T12:00:00Z').toBeIsoDate()
    expect('Besting').toBeAlpha().and.toEqualIgnoringCase('besting')
    expect('Besting2026').toBeAlphaNumeric()
    expect('line1\nline2').toMatchLines(['line1', 'line2'])

    const d1 = new Date('2026-06-01T08:00:00Z')
    const d2 = new Date('2026-06-01T18:00:00Z')
    expect(d1).toBeDate().and.toBeBefore(d2).and.toBeSameDayAs(d2)
    expect(d2).toBeAfter(d1).and.toBeWithinMs(10 * 3600 * 1000, d1)
  })

  test('supports Standard Schema v1 validation with zero external dependencies', () => {
    const emailSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate(value: unknown) {
          if (typeof value === 'string' && value.includes('@'))
            return { value }
          return { issues: [{ message: 'Invalid email address' }] }
        },
      },
    }

    expect('dev@stacksjs.org').toMatchSchema(emailSchema)
    expect('not-an-email').not.toMatchSchema(emailSchema)
  })

  test('supports .each() higher-order collection expectations', () => {
    const users = [
      { id: 1, email: 'a@stacksjs.org' },
      { id: 2, email: 'b@stacksjs.org' },
    ]
    expect(users).each((item) => {
      item.toHaveKeys(['id', 'email'])
    })
  })

  test('supports async matchers and expect.poll()', async () => {
    await expect(Promise.resolve({ ok: true })).toResolveTo({ ok: true })
    await expect(Promise.reject(new TypeError('bad input'))).toRejectWith(TypeError)
    await expect(Promise.reject(new Error('boom!'))).toRejectWith(/boom/)
    await expect(async () => 'fast').toCompleteWithin(500)

    let count = 0
    setTimeout(() => {
      count = 3
    }, 30)
    const finalCount = await expect.poll(() => count, { timeout: 1000, interval: 10 }).toBe(3)
    expect(finalCount).toBe(3)
  })

  test('supports soft assertions and custom matchers via expect.extend()', () => {
    resetSoftErrors()
    expect.soft(1).toBe(2)
    expect.soft('abc').toStartWith('z')
    expect(getSoftErrors()).toHaveCount(2)
    expect(() => flushSoftErrors()).toThrow(/2 soft assertion failures/)

    expect.extend({
      toBeDivisibleBy(received: number, divisor: number) {
        const pass = received % divisor === 0
        return {
          pass,
          message: () => `Expected ${received} ${pass ? 'not ' : ''}to be divisible by ${divisor}`,
        }
      },
    })
    ;(expect(15) as any).toBeDivisibleBy(5)
    ;(expect(16) as any).not.toBeDivisibleBy(5)
  })

  test('supports custom predicates, testGroup, best(), and compile-time expectTypeOf', () => {
    expect(10).toPass(n => n % 2 === 0).and.not.toPass(n => n > 20)
    testGroup('Stacks Framework', (s) => {
      s.toStartWith('Stacks').and.toEndWith('Framework').and.not.toBeEmpty()
    })

    const p = best()
    p.expect(2 + 2).toBe(4)

    expectTypeOf('hello').toBeString()
    expectTypeOf<number>().toEqualTypeOf<number>()
    expectTypeOf<string>().not.toEqualTypeOf<number>()
    expectTypeOf((x: number) => String(x)).returns.toBeString()
    expectTypeOf(Promise.resolve([1, 2])).resolves.items.toBeNumber()
  })
})

describe('Fluent Test DSL, Datasets, Fixtures, Config, and TempDir', () => {
  let attempts = 0

  test('retries flaky tests when .retry() is configured', () => {
    attempts++
    expect(attempts).toBeGreaterThanOrEqual(2)
  }).retry(2).tags('core', 'retry')

  test('marks expected failing test with .fails()', () => {
    expect(1).toBe(2)
  }).fails('intentional failure check')

  dataset('validSlugs', ['hello-world', 'stacks-js', 'besting-1'])

  test('runs inline and named datasets via .with()', (slug: string) => {
    expect(slug).toBeSlug()
  }).with('validSlugs')

  test('generates cartesian matrices', () => {
    const combos = cartesian({
      theme: ['light', 'dark'] as const,
      viewport: ['mobile', 'desktop'] as const,
    })
    expect(combos).toHaveCount(4)
  })

  const fixtureLog: string[] = []
  const withFixtureTest = test.extend<{ tempDir: ReturnType<typeof createTempDir>, greeting: string }>({
    tempDir: async (_deps, use) => {
      const dir = createTempDir('besting-fixture-')
      fixtureLog.push('setup:tempDir')
      await use(dir)
      fixtureLog.push('teardown:tempDir')
    },
    greeting: async ({ tempDir }, use) => {
      tempDir.file('hello.txt', 'hello from fixture')
      await use(tempDir.read('hello.txt'))
    },
  })

  withFixtureTest('injects typed fixtures and runs cleanup automatically', ({ tempDir, greeting }) => {
    expect(greeting).toBe('hello from fixture')
    expect(tempDir.exists('hello.txt')).toBe(true)
  })

  test('loads config via bunfig without top-level await', async () => {
    const defined = defineConfig({ timeout: 2500, workers: 1 })
    expect(defined.timeout).toBe(2500)

    const merged = loadConfig({ verbose: true })
    expect(merged.verbose).toBe(true)
    expect(merged.workers).toBe(2)

    await using tmp = createTempDir('besting-cfg-')
    tmp.file('besting.config.ts', `export default { timeout: 4321, workers: 1 }\n`)
    const resolved = await resolveConfig(tmp.path)
    expect(resolved.timeout).toBe(4321)
    expect(resolved.workers).toBe(1)
  })
})
