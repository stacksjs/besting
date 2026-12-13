import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { resolveConfig, withConfig } from '../src/config'
import { faker } from '../src/faker'
import { assertCallOrder, mockRandom, spyOnMethod } from '../src/mocks'
import { stateMachine } from '../src/prop'
import { describe, expect, test } from '../src/test'

describe('Wave 3 Core: Assertion Guards, Asymmetric Matchers, Matrix, Spies, Random, StateMachine, Faker & Bunfig', () => {
  test('enforces expect.assertions(n) and expect.hasAssertions() including custom matchers', () => {
    expect.assertions(2)
    expect('ada@stacksjs.org').toBeEmail()
    expect('besting-core').toBeSlug()
  })

  test('supports domain asymmetric matchers inside toEqual()', () => {
    const f = faker(99)
    const user = {
      id: f.uuid(),
      ulid: f.ulid(),
      email: f.email(),
      createdAt: new Date().toISOString(),
      score: 99.995,
    }
    expect(user).toEqual({
      id: expect.uuid(),
      ulid: expect.ulid(),
      email: expect.email(),
      createdAt: expect.isoDate(),
      score: expect.closeTo(100, 1),
    })
  })

  test.matrix(
    { role: ['guest', 'admin'] as const, active: [true, false] as const },
    'runs matrix cases cleanly',
    ({ role, active }) => {
      expect(['guest', 'admin']).toContain(role)
      expect(typeof active).toBe('boolean')
    },
  )

  test('seeds Math.random and crypto.randomUUID deterministically with mockRandom', () => {
    let firstUuid = ''
    let firstRand = 0
    {
      using _r1 = mockRandom(2026)
      firstRand = Math.random()
      firstUuid = crypto.randomUUID()
    }
    {
      using _r2 = mockRandom(2026)
      expect(Math.random()).toBe(firstRand)
      expect(crypto.randomUUID()).toBe(firstUuid)
    }
  })

  test('spies on methods with once-queues and verifies call order', async () => {
    const svc = {
      stepA: (x: number) => x + 1,
      stepB: async (x: number) => x * 2,
    }
    using spyA = spyOnMethod(svc, 'stepA').mockReturnValueOnce(10)
    using spyB = spyOnMethod(svc, 'stepB').mockResolvedValueOnce(20)

    expect(svc.stepA(1)).toBe(10)
    expect(await svc.stepB(10)).toBe(20)

    spyA.assertCalledTimes(1).assertCalledWith(1)
    spyB.assertCalledTimes(1).assertCalledWith(10)
    assertCallOrder([spyA, spyB])
  })

  test('runs model-based stateMachine tests and shrinks failing command sequences', async () => {
    // Passing model test: Set vs Array-backed set
    await stateMachine<{ items: Set<number> }, { list: number[] }>({
      seed: 7,
      runs: 25,
      maxSteps: 12,
      initialModel: () => ({ items: new Set() }),
      initialReal: () => ({ list: [] }),
      commands: (rand) => [
        {
          name: 'add',
          run: (m, r) => {
            const v = Math.floor(rand() * 5)
            m.items.add(v)
            if (!r.list.includes(v))
              r.list.push(v)
            expect(r.list.length).toBe(m.items.size)
          },
        },
        {
          name: 'remove',
          run: (m, r) => {
            const v = Math.floor(rand() * 5)
            m.items.delete(v)
            const idx = r.list.indexOf(v)
            if (idx >= 0)
              r.list.splice(idx, 1)
            expect(r.list.length).toBe(m.items.size)
          },
        },
      ],
    })

    // Failing model test shrinks to minimal sequence
    await expect(stateMachine<{ count: number }, { count: number }>({
      seed: 12,
      runs: 20,
      maxSteps: 10,
      initialModel: () => ({ count: 0 }),
      initialReal: () => ({ count: 0 }),
      commands: () => [
        {
          name: 'inc',
          run: (m, r) => {
            m.count++
            r.count++
            if (r.count >= 3)
              throw new Error('overflow at 3')
          },
        },
        { name: 'noop', run: () => {} },
      ],
    })).rejects.toThrow(/minimal sequence \[inc -> inc -> inc\]/)
  })

  test('generates deterministic seeded fake data with valid Luhn credit cards', () => {
    const a = faker(123)
    const b = faker(123)
    expect(a.email()).toBe(b.email())
    expect(a.uuid()).toBe(b.uuid())
    const card = a.creditCard('4242')
    expect(card).toHaveLength(16)
    // Verify Luhn checksum
    let sum = 0
    for (let i = 0; i < 16; i++) {
      let d = Number(card[15 - i])
      if (i % 2 === 1) {
        d *= 2
        if (d > 9)
          d -= 9
      }
      sum += d
    }
    expect(sum % 10).toBe(0)
  })

  test('supports explicit configFile and strict bunfig errorPolicy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-cfg-'))
    try {
      const cfgPath = path.join(tmp, 'custom.config.ts')
      fs.writeFileSync(cfgPath, 'export default { timeout: 12345, workers: 1 }\n')
      const loaded = await resolveConfig(tmp, {}, { configFile: cfgPath })
      expect(loaded.timeout).toBe(12345)
      expect(loaded.workers).toBe(1)

      await withConfig({ timeout: 5555 }, (cfg) => {
        expect(cfg.timeout).toBe(5555)
      })
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
