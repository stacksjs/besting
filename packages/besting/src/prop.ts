/**
 * Lightweight Property-Based & Fuzz Testing (`besting/prop`)
 *
 * Seeded generators (`arb.*`) with automatic shrinking for deterministic,
 * zero-dependency property tests.
 */
import { createSeededRandom } from './faults'

export interface Arbitrary<T> {
  generate: (rand: () => number) => T
  shrink?: (value: T) => T[]
}

export interface PropertyOptions {
  runs?: number
  seed?: number
}

const CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'

export const arb: {
  int: (min?: number, max?: number) => Arbitrary<number>
  float: (min?: number, max?: number) => Arbitrary<number>
  boolean: () => Arbitrary<boolean>
  string: (options?: { minLength?: number, maxLength?: number, charset?: string }) => Arbitrary<string>
  email: () => Arbitrary<string>
  uuid: () => Arbitrary<string>
  oneOf: <T>(values: readonly T[]) => Arbitrary<T>
  array: <T>(item: Arbitrary<T>, options?: { minLength?: number, maxLength?: number }) => Arbitrary<T[]>
  object: <T extends Record<string, Arbitrary<any>>>(shape: T) => Arbitrary<{ [K in keyof T]: T[K] extends Arbitrary<infer V> ? V : never }>
} = {
  int: (min: number = -1000, max: number = 1000): Arbitrary<number> => ({
    generate: (rand) => Math.floor(rand() * (max - min + 1)) + min,
    shrink: (val) => {
      if (val === 0 || val === min)
        return []
      const candidates = [0, Math.trunc(val / 2), val > 0 ? val - 1 : val + 1]
      return candidates.filter(c => c >= min && c <= max && c !== val)
    },
  }),
  float: (min: number = -1000, max: number = 1000): Arbitrary<number> => ({
    generate: (rand) => rand() * (max - min) + min,
  }),
  boolean: (): Arbitrary<boolean> => ({
    generate: (rand) => rand() >= 0.5,
    shrink: (val) => (val ? [false] : []),
  }),
  string: (options: { minLength?: number, maxLength?: number, charset?: string } = {}): Arbitrary<string> => {
    const minLength = options.minLength ?? 0
    const maxLength = options.maxLength ?? 24
    const charset = options.charset ?? CHARS
    return {
      generate: (rand) => {
        const len = Math.floor(rand() * (maxLength - minLength + 1)) + minLength
        let out = ''
        for (let i = 0; i < len; i++)
          out += charset[Math.floor(rand() * charset.length)]
        return out
      },
      shrink: (val) => {
        if (val.length <= minLength)
          return []
        const mid = Math.max(minLength, Math.floor(val.length / 2))
        const candidates = [val.slice(0, mid), val.slice(0, val.length - 1)]
        return candidates.filter(c => c.length >= minLength && c !== val)
      },
    }
  },
  email: (): Arbitrary<string> => ({
    generate: (rand) => {
      const user = arb.string({ minLength: 3, maxLength: 10, charset: 'abcdefghijklmnopqrstuvwxyz0123456789' }).generate(rand)
      const domain = arb.string({ minLength: 3, maxLength: 8, charset: 'abcdefghijklmnopqrstuvwxyz' }).generate(rand)
      return `${user}@${domain}.org`
    },
  }),
  uuid: (): Arbitrary<string> => ({
    generate: (rand) => {
      const hex = (n: number): string => {
        let s = ''
        for (let i = 0; i < n; i++)
          s += Math.floor(rand() * 16).toString(16)
        return s
      }
      return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`
    },
  }),
  oneOf: <T>(values: readonly T[]): Arbitrary<T> => ({
    generate: (rand) => values[Math.floor(rand() * values.length)],
  }),
  array: <T>(item: Arbitrary<T>, options: { minLength?: number, maxLength?: number } = {}): Arbitrary<T[]> => {
    const minLength = options.minLength ?? 0
    const maxLength = options.maxLength ?? 10
    return {
      generate: (rand) => {
        const len = Math.floor(rand() * (maxLength - minLength + 1)) + minLength
        return Array.from({ length: len }, () => item.generate(rand))
      },
      shrink: (val) => {
        if (val.length <= minLength)
          return []
        return [val.slice(0, Math.max(minLength, Math.floor(val.length / 2))), val.slice(0, val.length - 1)]
      },
    }
  },
  object: <T extends Record<string, Arbitrary<any>>>(shape: T) => ({
    generate: (rand) => {
      const out: Record<string, unknown> = {}
      for (const [k, gen] of Object.entries(shape))
        out[k] = gen.generate(rand)
      return out as { [K in keyof T]: T[K] extends Arbitrary<infer V> ? V : never }
    },
  }),
}

/**
 * Run a property assertion across `runs` generated values, shrinking counterexamples on failure.
 */
export async function forAll<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => boolean | void | Promise<boolean | void>,
  options: PropertyOptions = {},
): Promise<void> {
  const runs = options.runs ?? 100
  const seed = options.seed ?? Date.now()
  const rand = createSeededRandom(seed)

  const checkOne = async (val: T): Promise<Error | null> => {
    try {
      const res = await predicate(val)
      if (res === false)
        return new Error('Property predicate returned false')
      return null
    }
    catch (err) {
      return err instanceof Error ? err : new Error(String(err))
    }
  }

  for (let i = 0; i < runs; i++) {
    const sample = arbitrary.generate(rand)
    let failure = await checkOne(sample)
    if (!failure)
      continue

    let smallest = sample
    if (arbitrary.shrink) {
      let improved = true
      let shrinkSteps = 0
      while (improved && shrinkSteps < 50) {
        improved = false
        for (const candidate of arbitrary.shrink(smallest)) {
          const candidateErr = await checkOne(candidate)
          if (candidateErr) {
            smallest = candidate
            failure = candidateErr
            improved = true
            shrinkSteps++
            break
          }
        }
      }
    }

    throw new Error(
      `Property failed after ${i + 1} run(s) (seed=${seed}) with counterexample ${JSON.stringify(smallest)}: ${failure.message}`,
    )
  }
}
