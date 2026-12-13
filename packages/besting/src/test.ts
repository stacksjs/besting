/**
 * Besting Core Test DSL & Fluent Assertion Engine
 *
 * Combines Pest PHP's readable fluent syntax, Playwright's fixtures & polling
 * assertions, and Bun's native test runner with zero external dependencies.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect as bunExpect,
  it as bunIt,
  test as bunTest,
  describe,
  mock,
  setSystemTime,
  spyOn,
} from 'bun:test'
import process from 'node:process'
import { formatErrorWithFrame } from './diff'
import { runTestCleanups, sleep } from './process'

export { afterAll, afterEach, beforeAll, beforeEach, describe, mock, setSystemTime, spyOn }
export { expectTypeOf, type TypeAssertion } from './type-assertions'

// =============================================================================
// Standard Schema v1 Compatibility (Zero-Dep: Zod, Valibot, ArkType, etc.)
// =============================================================================

export interface StandardSchemaIssue {
  readonly message: string
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>
}

export interface StandardSchemaResult<Output = unknown> {
  readonly value?: Output
  readonly issues?: ReadonlyArray<StandardSchemaIssue>
}

export interface StandardSchemaLike<Output = unknown> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>
  }
}

// =============================================================================
// Soft Assertion State
// =============================================================================

let activeSoftErrors: Error[] = []

export function resetSoftErrors(): void {
  activeSoftErrors = []
}

export function getSoftErrors(): Error[] {
  return [...activeSoftErrors]
}

export function flushSoftErrors(): void {
  if (activeSoftErrors.length === 0)
    return
  const errors = activeSoftErrors
  activeSoftErrors = []
  if (errors.length === 1)
    throw errors[0]
  const details = errors.map((e, i) => `  ${i + 1}. ${e.message}`).join('\n')
  throw new Error(`${errors.length} soft assertion failures:\n${details}`)
}

// =============================================================================
// Custom Matcher Registry (`expect.extend`)
// =============================================================================

export interface CustomMatcherContext {
  isNot: boolean
  customMessage?: string
}

export interface CustomMatcherResult {
  pass: boolean
  message: () => string
}

export type CustomMatcherFn = (
  this: CustomMatcherContext,
  received: any,
  ...args: any[]
) => CustomMatcherResult

const customMatcherRegistry = new Map<string, CustomMatcherFn>()

// =============================================================================
// Internal Helpers
// =============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const ALPHA_RE = /^[a-z]+$/i
const ALPHANUM_RE = /^[a-z0-9]+$/i
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isSubsetMatch(actual: unknown, subset: unknown): boolean {
  if (Object.is(actual, subset))
    return true
  if (subset === null || typeof subset !== 'object' || actual === null || typeof actual !== 'object')
    return false
  if (Array.isArray(subset)) {
    if (!Array.isArray(actual) || actual.length !== subset.length)
      return false
    return subset.every((item, i) => isSubsetMatch(actual[i], item))
  }
  if (Array.isArray(actual))
    return false
  const a = actual as Record<string, unknown>
  const b = subset as Record<string, unknown>
  return Object.entries(b).every(([k, v]) => Object.prototype.hasOwnProperty.call(a, k) && isSubsetMatch(a[k], v))
}

function checkStructure(actual: unknown, structure: unknown, prefix = ''): string | null {
  const label = (k: string): string => (prefix ? `${prefix}.${k}` : k)
  if (Array.isArray(structure)) {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual))
      return `Expected object at "${prefix || '<root>'}", got ${typeof actual}`
    const obj = actual as Record<string, unknown>
    for (const item of structure) {
      if (typeof item === 'string') {
        if (!Object.prototype.hasOwnProperty.call(obj, item))
          return `Missing expected key "${label(item)}"`
      }
      else if (item && typeof item === 'object') {
        const err = checkStructure(obj, item, prefix)
        if (err)
          return err
      }
    }
    return null
  }
  if (structure && typeof structure === 'object') {
    for (const [key, sub] of Object.entries(structure as Record<string, unknown>)) {
      if (key === '*') {
        if (!Array.isArray(actual))
          return `Expected array at "${prefix || '<root>'}" for wildcard "*"`
        for (let i = 0; i < actual.length; i++) {
          const err = checkStructure(actual[i], sub, label(String(i)))
          if (err)
            return err
        }
        continue
      }
      if (actual === null || typeof actual !== 'object' || Array.isArray(actual))
        return `Expected object at "${prefix || '<root>'}"`
      const obj = actual as Record<string, unknown>
      if (!Object.prototype.hasOwnProperty.call(obj, key))
        return `Missing expected key "${label(key)}"`
      const err = checkStructure(obj[key], sub, label(key))
      if (err)
        return err
    }
  }
  return null
}

function toTimestamp(input: Date | string | number): number {
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime()))
    throw new TypeError(`Invalid date value: ${String(input)}`)
  return d.getTime()
}

function formatVal(v: unknown): string {
  try {
    if (typeof v === 'string')
      return JSON.stringify(v)
    if (v instanceof Date)
      return `Date(${v.toISOString()})`
    if (v instanceof RegExp)
      return v.toString()
    if (typeof v === 'function')
      return `[Function ${v.name || 'anonymous'}]`
    return JSON.stringify(v) ?? String(v)
  }
  catch {
    return String(v)
  }
}

// =============================================================================
// Fluent Chainable Matchers Interface
// =============================================================================

export interface CustomMatchers<T = any> {
  // Core Bun matchers (chainable)
  toBe: (expected: unknown) => CustomMatchers<T>
  toEqual: (expected: unknown) => CustomMatchers<T>
  toStrictEqual: (expected: unknown) => CustomMatchers<T>
  toContain: (item: unknown) => CustomMatchers<T>
  toContainEqual: (item: unknown) => CustomMatchers<T>
  toMatch: (pattern: string | RegExp) => CustomMatchers<T>
  toMatchObject: (expected: Record<string, unknown>) => CustomMatchers<T>
  toBeTruthy: () => CustomMatchers<T>
  toBeFalsy: () => CustomMatchers<T>
  toBeNull: () => CustomMatchers<T>
  toBeUndefined: () => CustomMatchers<T>
  toBeDefined: () => CustomMatchers<T>
  toBeNaN: () => CustomMatchers<T>
  toBeGreaterThan: (expected: number | bigint) => CustomMatchers<T>
  toBeGreaterThanOrEqual: (expected: number | bigint) => CustomMatchers<T>
  toBeLessThan: (expected: number | bigint) => CustomMatchers<T>
  toBeLessThanOrEqual: (expected: number | bigint) => CustomMatchers<T>
  toBeCloseTo: (expected: number, numDigits?: number) => CustomMatchers<T>
  toHaveLength: (length: number) => CustomMatchers<T>
  toHaveProperty: (keyPath: string | string[], value?: unknown) => CustomMatchers<T>
  toBeInstanceOf: (expected: unknown) => CustomMatchers<T>
  toThrow: (expected?: string | RegExp | Error | (new (...args: any[]) => Error)) => CustomMatchers<T>
  toHaveBeenCalled: () => CustomMatchers<T>
  toHaveBeenCalledTimes: (count: number) => CustomMatchers<T>
  toHaveBeenCalledWith: (...args: any[]) => CustomMatchers<T>
  toHaveBeenLastCalledWith: (...args: any[]) => CustomMatchers<T>
  toHaveReturned: () => CustomMatchers<T>
  toHaveReturnedWith: (value: unknown) => CustomMatchers<T>
  toMatchSnapshot: (hint?: string) => CustomMatchers<T>
  toMatchInlineSnapshot: (snapshot?: string) => CustomMatchers<T>

  // Chain & negation modifiers
  not: CustomMatchers<T>
  and: CustomMatchers<T>
  withMessage: (message: string) => CustomMatchers<T>

  // Type assertions
  toBeString: () => CustomMatchers<T>
  toBeNumber: () => CustomMatchers<T>
  toBeInt: () => CustomMatchers<T>
  toBeFloat: () => CustomMatchers<T>
  toBeBool: () => CustomMatchers<T>
  toBeArray: () => CustomMatchers<T>
  toBePlainObject: () => CustomMatchers<T>
  toBeDate: () => CustomMatchers<T>
  toBeFunction: () => CustomMatchers<T>
  toBePromise: () => CustomMatchers<T>
  toBeIterable: () => CustomMatchers<T>

  // String assertions
  toStartWith: (substring: string) => CustomMatchers<T>
  toEndWith: (substring: string) => CustomMatchers<T>
  toContainIgnoringCase: (substring: string) => CustomMatchers<T>
  toEqualIgnoringCase: (expected: string) => CustomMatchers<T>
  toBeUuid: () => CustomMatchers<T>
  toBeUlid: () => CustomMatchers<T>
  toBeEmail: () => CustomMatchers<T>
  toBeUrl: () => CustomMatchers<T>
  toBeSlug: () => CustomMatchers<T>
  toBeJson: () => CustomMatchers<T>
  toBeIsoDate: () => CustomMatchers<T>
  toBeAlpha: () => CustomMatchers<T>
  toBeAlphaNumeric: () => CustomMatchers<T>
  toMatchLines: (expectedLines: string[]) => CustomMatchers<T>

  // Numeric assertions
  toBeBetween: (min: number, max: number) => CustomMatchers<T>
  toBePositive: () => CustomMatchers<T>
  toBeNegative: () => CustomMatchers<T>
  toBeEven: () => CustomMatchers<T>
  toBeOdd: () => CustomMatchers<T>
  toBeWithin: (delta: number, target: number) => CustomMatchers<T>

  // Collection & Object assertions
  toBeEmpty: () => CustomMatchers<T>
  toHaveCount: (count: number) => CustomMatchers<T>
  toContainAll: (items: readonly unknown[]) => CustomMatchers<T>
  toContainAny: (items: readonly unknown[]) => CustomMatchers<T>
  toBeSorted: (compareFn?: (a: any, b: any) => number) => CustomMatchers<T>
  toHaveUniqueItems: (keyFn?: (item: any) => unknown) => CustomMatchers<T>
  toHaveKeys: (keys: readonly string[]) => CustomMatchers<T>
  toHaveOnlyKeys: (keys: readonly string[]) => CustomMatchers<T>
  toEqualSubset: (subset: unknown) => CustomMatchers<T>
  toMatchStructure: (structure: unknown) => CustomMatchers<T>
  toMatchSchema: (schema: StandardSchemaLike) => CustomMatchers<T>
  each: (callback: (item: CustomMatchers<any>, index: number) => void) => CustomMatchers<T>

  // Date assertions
  toBeBefore: (other: Date | string | number) => CustomMatchers<T>
  toBeAfter: (other: Date | string | number) => CustomMatchers<T>
  toBeSameDayAs: (other: Date | string | number) => CustomMatchers<T>
  toBeWithinMs: (ms: number, target: Date | string | number) => CustomMatchers<T>

  // Custom predicate assertions
  toPass: (fn: (value: T) => boolean, message?: string) => CustomMatchers<T>
  assert: (fn: (value: T) => void) => CustomMatchers<T>

  // Async promise assertions
  resolves: CustomMatchers<Awaited<T>>
  rejects: CustomMatchers<any>
  toResolve: () => Promise<CustomMatchers<Awaited<T>>>
  toResolveTo: (expected: unknown) => Promise<CustomMatchers<Awaited<T>>>
  toReject: () => Promise<CustomMatchers<unknown>>
  toRejectWith: (expected?: string | RegExp | (new (...args: any[]) => Error)) => Promise<CustomMatchers<unknown>>
  toCompleteWithin: (ms: number) => Promise<CustomMatchers<Awaited<T>>>
}

export interface PollOptions {
  timeout?: number
  interval?: number
  message?: string
}

export interface PollExpectation<T> {
  toBe: (expected: T) => Promise<T>
  toEqual: (expected: T) => Promise<T>
  toBeTruthy: () => Promise<T>
  toBeFalsy: () => Promise<T>
  toBeDefined: () => Promise<T>
  toContain: (item: unknown) => Promise<T>
  toHaveLength: (len: number) => Promise<T>
  toBeGreaterThan: (n: number) => Promise<T>
  toBeLessThan: (n: number) => Promise<T>
  toPass: (predicate: (value: T) => boolean) => Promise<T>
  not: PollExpectation<T>
}

export interface BestingExpect {
  <T>(value: T, message?: string): CustomMatchers<T>
  soft: <T>(value: T, message?: string) => CustomMatchers<T>
  poll: <T>(fn: () => T | Promise<T>, options?: PollOptions) => PollExpectation<T>
  extend: (matchers: Record<string, CustomMatcherFn>) => void
  any: typeof bunExpect.any
  anything: typeof bunExpect.anything
  arrayContaining: typeof bunExpect.arrayContaining
  objectContaining: typeof bunExpect.objectContaining
  stringContaining: typeof bunExpect.stringContaining
  stringMatching: typeof bunExpect.stringMatching
  closeTo: typeof bunExpect.closeTo
  uuid: () => ReturnType<typeof bunExpect.stringMatching>
  ulid: () => ReturnType<typeof bunExpect.stringMatching>
  email: () => ReturnType<typeof bunExpect.stringMatching>
  isoDate: () => ReturnType<typeof bunExpect.stringMatching>
  hasAssertions: () => void
  assertions: (count: number) => void
}

let activeAssertionCount = 0
let expectedAssertionCount: number | null = null
let requireAnyAssertion = false

export function resetAssertionTracking(): void {
  activeAssertionCount = 0
  expectedAssertionCount = null
  requireAnyAssertion = false
}

export function verifyAssertionTracking(): void {
  const actual = activeAssertionCount
  const expected = expectedAssertionCount
  const needAny = requireAnyAssertion
  resetAssertionTracking()
  if (expected !== null && actual !== expected)
    throw new Error(`Expected ${expected} assertion(s) to be called, but received ${actual}.`)
  if (needAny && actual < 1)
    throw new Error(`Expected at least 1 assertion to be called, but received 0.`)
}

function createExpectInstance<T>(
  value: T,
  isNegated: boolean = false,
  softMode: boolean = false,
  initialMessage?: string,
): CustomMatchers<T> {
  let customMessage = initialMessage

  const fail = (defaultMsg: string): void => {
    const baseMsg = customMessage ? `${customMessage}\n  ${defaultMsg}` : defaultMsg
    const err = new Error(baseMsg)
    err.message = formatErrorWithFrame(baseMsg, err.stack)
    if (softMode) {
      activeSoftErrors.push(err)
      return
    }
    throw err
  }

  const check = (condition: boolean, posMsg: string, negMsg: string): CustomMatchers<T> => {
    activeAssertionCount++
    const passed = isNegated ? !condition : condition
    if (!passed)
      fail(isNegated ? negMsg : posMsg)
    return createExpectInstance(value, isNegated, softMode, customMessage)
  }

  const runBunMatcher = (prop: string, args: any[]): CustomMatchers<T> => {
    activeAssertionCount++
    const base = isNegated ? (bunExpect(value) as any).not : (bunExpect(value) as any)
    try {
      base[prop](...args)
    }
    catch (err) {
      if (customMessage) {
        const original = err instanceof Error ? err.message : String(err)
        fail(original)
      }
      else if (softMode) {
        activeSoftErrors.push(err instanceof Error ? err : new Error(String(err)))
      }
      else {
        throw err
      }
    }
    return createExpectInstance(value, isNegated, softMode, customMessage)
  }

  const builtInSemantics: Record<string, (...args: any[]) => any> = {
    // Type matchers
    toBeString: () => check(typeof value === 'string', `Expected string, got ${typeof value} (${formatVal(value)})`, `Expected value not to be a string`),
    toBeNumber: () => check(typeof value === 'number' && !Number.isNaN(value), `Expected number, got ${typeof value} (${formatVal(value)})`, `Expected value not to be a number`),
    toBeInt: () => check(typeof value === 'number' && Number.isInteger(value), `Expected integer, got ${formatVal(value)}`, `Expected ${formatVal(value)} not to be an integer`),
    toBeFloat: () => check(typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value), `Expected float, got ${formatVal(value)}`, `Expected ${formatVal(value)} not to be a float`),
    toBeBool: () => check(typeof value === 'boolean', `Expected boolean, got ${typeof value}`, `Expected value not to be a boolean`),
    toBeArray: () => check(Array.isArray(value), `Expected array, got ${typeof value}`, `Expected value not to be an array`),
    toBePlainObject: () => check(isPlainObject(value), `Expected plain object, got ${formatVal(value)}`, `Expected value not to be a plain object`),
    toBeDate: () => check(value instanceof Date && !Number.isNaN(value.getTime()), `Expected valid Date, got ${formatVal(value)}`, `Expected value not to be a valid Date`),
    toBeFunction: () => check(typeof value === 'function', `Expected function, got ${typeof value}`, `Expected value not to be a function`),
    toBePromise: () => check(value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as any).then === 'function', `Expected Promise/thenable, got ${typeof value}`, `Expected value not to be a Promise`),
    toBeIterable: () => check(value !== null && value !== undefined && typeof (value as any)[Symbol.iterator] === 'function', `Expected iterable, got ${typeof value}`, `Expected value not to be iterable`),

    // String matchers
    toStartWith: (substring: string) => {
      if (typeof value !== 'string')
        throw new TypeError(`toStartWith can only be used with strings, got ${typeof value}`)
      return check(value.startsWith(substring), `Expected ${formatVal(value)} to start with ${formatVal(substring)}`, `Expected ${formatVal(value)} not to start with ${formatVal(substring)}`)
    },
    toEndWith: (substring: string) => {
      if (typeof value !== 'string')
        throw new TypeError(`toEndWith can only be used with strings, got ${typeof value}`)
      return check(value.endsWith(substring), `Expected ${formatVal(value)} to end with ${formatVal(substring)}`, `Expected ${formatVal(value)} not to end with ${formatVal(substring)}`)
    },
    toContainIgnoringCase: (substring: string) => {
      if (typeof value !== 'string')
        throw new TypeError(`toContainIgnoringCase requires a string, got ${typeof value}`)
      return check(value.toLowerCase().includes(substring.toLowerCase()), `Expected ${formatVal(value)} to contain ${formatVal(substring)} (case-insensitive)`, `Expected ${formatVal(value)} not to contain ${formatVal(substring)} (case-insensitive)`)
    },
    toEqualIgnoringCase: (expected: string) => {
      if (typeof value !== 'string')
        throw new TypeError(`toEqualIgnoringCase requires a string, got ${typeof value}`)
      return check(value.toLowerCase() === expected.toLowerCase(), `Expected ${formatVal(value)} to equal ${formatVal(expected)} (case-insensitive)`, `Expected ${formatVal(value)} not to equal ${formatVal(expected)} (case-insensitive)`)
    },
    toBeUuid: () => check(typeof value === 'string' && UUID_RE.test(value), `Expected ${formatVal(value)} to be a valid UUID`, `Expected ${formatVal(value)} not to be a UUID`),
    toBeUlid: () => check(typeof value === 'string' && ULID_RE.test(value), `Expected ${formatVal(value)} to be a valid ULID`, `Expected ${formatVal(value)} not to be a ULID`),
    toBeEmail: () => check(typeof value === 'string' && EMAIL_RE.test(value), `Expected ${formatVal(value)} to be a valid email`, `Expected ${formatVal(value)} not to be an email`),
    toBeUrl: () => {
      let valid = false
      if (typeof value === 'string') {
        try {
          // eslint-disable-next-line no-new
          new URL(value)
          valid = true
        }
        catch {
          valid = false
        }
      }
      return check(valid, `Expected ${formatVal(value)} to be a valid URL`, `Expected ${formatVal(value)} not to be a URL`)
    },
    toBeSlug: () => check(typeof value === 'string' && SLUG_RE.test(value) && !value.includes('--'), `Expected ${formatVal(value)} to be a slug`, `Expected ${formatVal(value)} not to be a slug`),
    toBeJson: () => {
      let valid = false
      if (typeof value === 'string') {
        try {
          JSON.parse(value)
          valid = true
        }
        catch {
          valid = false
        }
      }
      return check(valid, `Expected ${formatVal(value)} to be valid JSON`, `Expected ${formatVal(value)} not to be valid JSON`)
    },
    toBeIsoDate: () => check(typeof value === 'string' && ISO_DATE_RE.test(value) && !Number.isNaN(Date.parse(value)), `Expected ${formatVal(value)} to be a valid ISO date string`, `Expected ${formatVal(value)} not to be an ISO date string`),
    toBeAlpha: () => check(typeof value === 'string' && ALPHA_RE.test(value), `Expected ${formatVal(value)} to contain only letters`, `Expected ${formatVal(value)} not to be alphabetic`),
    toBeAlphaNumeric: () => check(typeof value === 'string' && ALPHANUM_RE.test(value), `Expected ${formatVal(value)} to be alphanumeric`, `Expected ${formatVal(value)} not to be alphanumeric`),
    toMatchLines: (expectedLines: string[]) => {
      if (typeof value !== 'string')
        throw new TypeError(`toMatchLines requires a string, got ${typeof value}`)
      const actualLines = value.replace(/\r\n/g, '\n').split('\n')
      const matches = actualLines.length === expectedLines.length && actualLines.every((l, i) => l === expectedLines[i])
      return check(matches, `Expected lines ${formatVal(actualLines)} to match ${formatVal(expectedLines)}`, `Expected lines not to match ${formatVal(expectedLines)}`)
    },

    // Number matchers
    toBeBetween: (min: number, max: number) => check(typeof value === 'number' && value >= min && value <= max, `Expected ${formatVal(value)} to be between ${min} and ${max}`, `Expected ${formatVal(value)} not to be between ${min} and ${max}`),
    toBePositive: () => check(typeof value === 'number' && value > 0, `Expected ${formatVal(value)} to be positive`, `Expected ${formatVal(value)} not to be positive`),
    toBeNegative: () => check(typeof value === 'number' && value < 0, `Expected ${formatVal(value)} to be negative`, `Expected ${formatVal(value)} not to be negative`),
    toBeEven: () => check(typeof value === 'number' && Number.isInteger(value) && value % 2 === 0, `Expected ${formatVal(value)} to be even`, `Expected ${formatVal(value)} not to be even`),
    toBeOdd: () => check(typeof value === 'number' && Number.isInteger(value) && Math.abs(value % 2) === 1, `Expected ${formatVal(value)} to be odd`, `Expected ${formatVal(value)} not to be odd`),
    toBeWithin: (delta: number, target: number) => check(typeof value === 'number' && Math.abs(value - target) <= delta, `Expected ${formatVal(value)} to be within ${delta} of ${target}`, `Expected ${formatVal(value)} not to be within ${delta} of ${target}`),

    // Collection & object matchers
    toBeEmpty: () => {
      let size: number
      if (typeof value === 'string' || Array.isArray(value))
        size = value.length
      else if (value instanceof Map || value instanceof Set)
        size = value.size
      else if (value !== null && typeof value === 'object')
        size = Object.keys(value as object).length
      else
        throw new Error('toBeEmpty can only be used with strings, arrays, Maps, Sets, or objects')
      return check(size === 0, `Expected value to be empty, got size ${size}`, `Expected value not to be empty`)
    },
    toHaveCount: (count: number) => {
      let size = -1
      if (typeof value === 'string' || Array.isArray(value))
        size = value.length
      else if (value instanceof Map || value instanceof Set)
        size = value.size
      else if (value !== null && typeof value === 'object')
        size = Object.keys(value as object).length
      return check(size === count, `Expected count ${count}, got ${size}`, `Expected count not to be ${count}`)
    },
    toContainAll: (items: readonly unknown[]) => {
      if (!Array.isArray(value))
        throw new TypeError('toContainAll requires an array')
      const missing = items.filter(item => !value.some(v => Object.is(v, item)))
      return check(missing.length === 0, `Expected array to contain all items; missing: ${formatVal(missing)}`, `Expected array not to contain all of ${formatVal(items)}`)
    },
    toContainAny: (items: readonly unknown[]) => {
      if (!Array.isArray(value))
        throw new TypeError('toContainAny requires an array')
      const hasAny = items.some(item => value.some(v => Object.is(v, item)))
      return check(hasAny, `Expected array to contain at least one of ${formatVal(items)}`, `Expected array not to contain any of ${formatVal(items)}`)
    },
    toBeSorted: (compareFn?: (a: any, b: any) => number) => {
      if (!Array.isArray(value))
        throw new TypeError('toBeSorted requires an array')
      const cmp = compareFn ?? ((a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0))
      let sorted = true
      for (let i = 1; i < value.length; i++) {
        if (cmp(value[i - 1], value[i]) > 0) {
          sorted = false
          break
        }
      }
      return check(sorted, `Expected array to be sorted: ${formatVal(value)}`, `Expected array not to be sorted`)
    },
    toHaveUniqueItems: (keyFn?: (item: any) => unknown) => {
      if (!Array.isArray(value))
        throw new TypeError('toHaveUniqueItems requires an array')
      const seen = new Set<unknown>()
      let unique = true
      for (const item of value) {
        const key = keyFn ? keyFn(item) : item
        if (seen.has(key)) {
          unique = false
          break
        }
        seen.add(key)
      }
      return check(unique, `Expected array items to be unique`, `Expected array to contain duplicate items`)
    },
    toHaveKeys: (keys: readonly string[]) => {
      const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
      const missing = obj ? keys.filter(k => !Object.prototype.hasOwnProperty.call(obj, k)) : [...keys]
      return check(Boolean(obj) && missing.length === 0, `Expected object to have keys ${formatVal(keys)}; missing: ${formatVal(missing)}`, `Expected object not to have all keys ${formatVal(keys)}`)
    },
    toHaveOnlyKeys: (keys: readonly string[]) => {
      const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
      const actualKeys = obj ? Object.keys(obj) : []
      const missing = keys.filter(k => !actualKeys.includes(k))
      const extra = actualKeys.filter(k => !keys.includes(k))
      return check(Boolean(obj) && missing.length === 0 && extra.length === 0, `Expected object to have only keys ${formatVal(keys)}; missing=${formatVal(missing)}, extra=${formatVal(extra)}`, `Expected object not to have exact keys ${formatVal(keys)}`)
    },
    toEqualSubset: (subset: unknown) => check(isSubsetMatch(value, subset), `Expected ${formatVal(value)} to match subset ${formatVal(subset)}`, `Expected ${formatVal(value)} not to match subset ${formatVal(subset)}`),
    toMatchStructure: (structure: unknown) => {
      const err = checkStructure(value, structure)
      return check(err === null, `Structure mismatch: ${err}`, `Expected value not to match structure`)
    },
    toMatchSchema: (schema: StandardSchemaLike) => {
      if (!schema || !schema['~standard'] || typeof schema['~standard'].validate !== 'function')
        throw new TypeError('toMatchSchema requires a Standard Schema v1 object (`~standard.validate`)')
      const result = schema['~standard'].validate(value)
      if (result && typeof (result as Promise<unknown>).then === 'function')
        throw new Error('Async Standard Schema validation is not supported synchronously; await the schema before asserting.')
      const syncResult = result as StandardSchemaResult
      const issues = syncResult.issues ?? []
      return check(
        issues.length === 0,
        `Schema validation failed:\n  ${issues.map(i => i.message).join('\n  ')}`,
        `Expected value not to match schema`,
      )
    },
    each: (callback: (item: CustomMatchers<any>, index: number) => void) => {
      if (!Array.isArray(value))
        throw new TypeError('each() can only be used on arrays')
      value.forEach((item, index) => {
        callback(createExpectInstance(item, isNegated, softMode, customMessage), index)
      })
      return createExpectInstance(value, isNegated, softMode, customMessage)
    },

    // Date matchers
    toBeBefore: (other: Date | string | number) => {
      const a = toTimestamp(value as Date | string | number)
      const b = toTimestamp(other)
      return check(a < b, `Expected ${new Date(a).toISOString()} to be before ${new Date(b).toISOString()}`, `Expected ${new Date(a).toISOString()} not to be before ${new Date(b).toISOString()}`)
    },
    toBeAfter: (other: Date | string | number) => {
      const a = toTimestamp(value as Date | string | number)
      const b = toTimestamp(other)
      return check(a > b, `Expected ${new Date(a).toISOString()} to be after ${new Date(b).toISOString()}`, `Expected ${new Date(a).toISOString()} not to be after ${new Date(b).toISOString()}`)
    },
    toBeSameDayAs: (other: Date | string | number) => {
      const a = new Date(toTimestamp(value as Date | string | number)).toISOString().slice(0, 10)
      const b = new Date(toTimestamp(other)).toISOString().slice(0, 10)
      return check(a === b, `Expected date ${a} to be on the same UTC day as ${b}`, `Expected date ${a} not to be on the same UTC day as ${b}`)
    },
    toBeWithinMs: (ms: number, target: Date | string | number) => {
      const a = toTimestamp(value as Date | string | number)
      const b = toTimestamp(target)
      return check(Math.abs(a - b) <= ms, `Expected timestamp diff ${Math.abs(a - b)}ms to be <= ${ms}ms`, `Expected timestamp diff ${Math.abs(a - b)}ms to exceed ${ms}ms`)
    },

    // Custom predicates
    toPass: (fn: (v: T) => boolean, message?: string) => {
      const passed = Boolean(fn(value))
      return check(passed, message || 'Custom predicate validation failed', message || 'Expected custom predicate validation to fail')
    },
    assert: (fn: (v: T) => void) => {
      try {
        fn(value)
      }
      catch (err) {
        if (customMessage)
          fail(err instanceof Error ? err.message : String(err))
        else if (softMode)
          activeSoftErrors.push(err instanceof Error ? err : new Error(String(err)))
        else
          throw err
      }
      return createExpectInstance(value, isNegated, softMode, customMessage)
    },

    // Async matchers
    toResolve: async () => {
      try {
        const resolved = await (value as any)
        if (isNegated)
          fail(`Expected promise to reject, but it resolved with ${formatVal(resolved)}`)
        return createExpectInstance(resolved, false, softMode, customMessage)
      }
      catch (err) {
        if (!isNegated)
          fail(`Expected promise to resolve, but it rejected with: ${err instanceof Error ? err.message : String(err)}`)
        return createExpectInstance(err, false, softMode, customMessage)
      }
    },
    toResolveTo: async (expected: unknown) => {
      const resolved = await (value as any)
      const matcher = createExpectInstance(resolved, isNegated, softMode, customMessage)
      matcher.toEqual(expected)
      return matcher
    },
    toReject: async () => {
      let rejected = false
      let resolved: unknown
      let caught: unknown
      try {
        resolved = await (value as any)
      }
      catch (err) {
        rejected = true
        caught = err
      }
      if (!rejected) {
        if (!isNegated)
          fail(`Expected promise to reject, but it resolved with ${formatVal(resolved)}`)
        return createExpectInstance(resolved, false, softMode, customMessage)
      }
      if (isNegated)
        fail(`Expected promise not to reject, but it rejected with: ${caught instanceof Error ? caught.message : String(caught)}`)
      return createExpectInstance(caught, false, softMode, customMessage)
    },
    toRejectWith: async (expected?: string | RegExp | (new (...args: any[]) => Error)) => {
      let rejected = false
      let caught: unknown
      try {
        await (value as any)
      }
      catch (err) {
        rejected = true
        caught = err
      }
      if (!rejected) {
        if (!isNegated)
          fail('Expected promise to reject, but it resolved')
        return createExpectInstance(undefined, false, softMode, customMessage)
      }
      if (expected !== undefined) {
        let matched = false
        const msg = caught instanceof Error ? caught.message : String(caught)
        if (typeof expected === 'string')
          matched = msg.includes(expected)
        else if (expected instanceof RegExp)
          matched = expected.test(msg)
        else if (typeof expected === 'function')
          matched = caught instanceof expected
        check(matched, `Expected rejection ${formatVal(msg)} to match ${formatVal(expected)}`, `Expected rejection ${formatVal(msg)} not to match ${formatVal(expected)}`)
      }
      return createExpectInstance(caught, false, softMode, customMessage)
    },
    toCompleteWithin: async (ms: number) => {
      const start = performance.now()
      const task = typeof value === 'function' ? (value as () => unknown)() : value
      const resolved = await Promise.resolve(task)
      const elapsed = performance.now() - start
      check(elapsed <= ms, `Expected operation to complete within ${ms}ms, took ${elapsed.toFixed(1)}ms`, `Expected operation to take longer than ${ms}ms, took ${elapsed.toFixed(1)}ms`)
      return createExpectInstance(resolved, false, softMode, customMessage)
    },
  }

  const handler: ProxyHandler<any> = {
    get(_target, prop: string | symbol) {
      if (typeof prop === 'symbol')
        return undefined

      if (prop === 'not')
        return createExpectInstance(value, !isNegated, softMode, customMessage)

      if (prop === 'and')
        return createExpectInstance(value, false, softMode, undefined)

      if (prop === 'withMessage') {
        return (message: string): CustomMatchers<T> => {
          customMessage = message
          return createExpectInstance(value, isNegated, softMode, message)
        }
      }

      if (prop === 'resolves' || prop === 'rejects') {
        const base = bunExpect(value) as any
        return base[prop]
      }

      if (prop in builtInSemantics)
        return builtInSemantics[prop]

      const userMatcher = customMatcherRegistry.get(prop)
      if (userMatcher) {
        return (...args: any[]): CustomMatchers<T> => {
          const res = userMatcher.call({ isNot: isNegated, customMessage }, value, ...args)
          const ok = isNegated ? !res.pass : res.pass
          if (!ok)
            fail(res.message())
          return createExpectInstance(value, isNegated, softMode, customMessage)
        }
      }

      const base = isNegated ? (bunExpect(value) as any).not : (bunExpect(value) as any)
      if (typeof base[prop] === 'function')
        return (...args: any[]): CustomMatchers<T> => runBunMatcher(prop, args)

      return base[prop]
    },
  }

  return new Proxy({}, handler) as CustomMatchers<T>
}

function createPollExpectation<T>(
  fn: () => T | Promise<T>,
  options: PollOptions = {},
  isNegated: boolean = false,
): PollExpectation<T> {
  const timeout = options.timeout ?? 5000
  const interval = options.interval ?? 50

  const pollUntil = async (checkFn: (matcher: CustomMatchers<T>) => void): Promise<T> => {
    const deadline = Date.now() + timeout
    let lastError: unknown
    let lastValue: T | undefined

    while (true) {
      try {
        lastValue = await fn()
        const m = createExpectInstance(lastValue, isNegated, false, options.message)
        checkFn(m)
        return lastValue
      }
      catch (err) {
        lastError = err
        if (Date.now() >= deadline) {
          const detail = lastError instanceof Error ? lastError.message : String(lastError)
          const prefix = options.message ? `${options.message}: ` : ''
          throw new Error(`${prefix}expect.poll() timed out after ${timeout}ms (last value: ${formatVal(lastValue)}): ${detail}`)
        }
        await sleep(interval)
      }
    }
  }

  const obj: PollExpectation<T> = {
    toBe: expected => pollUntil(m => m.toBe(expected)),
    toEqual: expected => pollUntil(m => m.toEqual(expected)),
    toBeTruthy: () => pollUntil(m => m.toBeTruthy()),
    toBeFalsy: () => pollUntil(m => m.toBeFalsy()),
    toBeDefined: () => pollUntil(m => m.toBeDefined()),
    toContain: item => pollUntil(m => m.toContain(item)),
    toHaveLength: len => pollUntil(m => m.toHaveLength(len)),
    toBeGreaterThan: n => pollUntil(m => m.toBeGreaterThan(n)),
    toBeLessThan: n => pollUntil(m => m.toBeLessThan(n)),
    toPass: predicate => pollUntil(m => m.toPass(predicate)),
    get not(): PollExpectation<T> {
      return createPollExpectation(fn, options, !isNegated)
    },
  }

  return obj
}

/**
 * Create a chainable Besting expectation.
 */
export function customExpect<T>(value: T, isNegated: boolean = false): CustomMatchers<T> {
  return createExpectInstance(value, isNegated, false)
}

export const expect: BestingExpect = Object.assign(
  <T>(value: T, message?: string): CustomMatchers<T> => createExpectInstance(value, false, false, message),
  {
    soft: <T>(value: T, message?: string): CustomMatchers<T> => createExpectInstance(value, false, true, message),
    poll: <T>(fn: () => T | Promise<T>, options?: PollOptions): PollExpectation<T> => createPollExpectation(fn, options, false),
    extend: (matchers: Record<string, CustomMatcherFn>): void => {
      for (const [name, fn] of Object.entries(matchers))
        customMatcherRegistry.set(name, fn)
    },
    any: bunExpect.any,
    anything: bunExpect.anything,
    arrayContaining: bunExpect.arrayContaining,
    objectContaining: bunExpect.objectContaining,
    stringContaining: bunExpect.stringContaining,
    stringMatching: bunExpect.stringMatching,
    closeTo: bunExpect.closeTo,
    uuid: () => bunExpect.stringMatching(UUID_RE),
    ulid: () => bunExpect.stringMatching(ULID_RE),
    email: () => bunExpect.stringMatching(EMAIL_RE),
    isoDate: () => bunExpect.stringMatching(ISO_DATE_RE),
    hasAssertions: (): void => {
      requireAnyAssertion = true
    },
    assertions: (count: number): void => {
      expectedAssertionCount = count
    },
  },
)

// =============================================================================
// Datasets & Cartesian Matrix Helpers
// =============================================================================

export type DatasetInput<Row = any> = readonly Row[] | Record<string, Row>

const namedDatasets = new Map<string, DatasetInput>()

/**
 * Register or retrieve a reusable named dataset for `.with('name')`.
 */
export function dataset<Row>(name: string, rows: DatasetInput<Row>): DatasetInput<Row> {
  namedDatasets.set(name, rows)
  return rows
}

/**
 * Generate the Cartesian product of named factor arrays for matrix testing.
 */
export function cartesian<T extends Record<string, readonly unknown[]>>(
  matrix: T,
): Array<{ [K in keyof T]: T[K][number] }> {
  const entries = Object.entries(matrix)
  if (entries.length === 0)
    return []

  let results: Array<Record<string, unknown>> = [{}]
  for (const [key, values] of entries) {
    const next: Array<Record<string, unknown>> = []
    for (const acc of results) {
      for (const val of values)
        next.push({ ...acc, [key]: val })
    }
    results = next
  }
  return results as Array<{ [K in keyof T]: T[K][number] }>
}

function normalizeDataset(input: string | DatasetInput): Array<{ label: string, value: unknown }> {
  const resolved = typeof input === 'string' ? namedDatasets.get(input) : input
  if (!resolved)
    throw new Error(`Unknown Besting dataset: "${String(input)}"`)
  if (Array.isArray(resolved))
    return resolved.map((value, i) => ({ label: `#${i + 1}`, value }))
  return Object.entries(resolved).map(([label, value]) => ({ label, value }))
}

// =============================================================================
// Fluent Test Definition DSL + Typed Dependency-Injected Fixtures
// =============================================================================

export type FixtureSetup<Val, Deps> = (
  deps: Deps,
  use: (value: Val) => Promise<void>,
) => Promise<void> | void

export type FixtureDefinitions<F extends Record<string, unknown>, Base extends Record<string, unknown> = Record<string, never>> = {
  [K in keyof F]: FixtureSetup<F[K], Base & Omit<F, K>>
}

export interface FluentTestHandle {
  tags: (...tags: string[]) => FluentTestHandle
  group: (...groups: string[]) => FluentTestHandle
  timeout: (ms: number) => FluentTestHandle
  retry: (count: number, options?: { delayMs?: number }) => FluentTestHandle
  repeat: (times: number) => FluentTestHandle
  skipIf: (condition: boolean, reason?: string) => FluentTestHandle
  runIf: (condition: boolean) => FluentTestHandle
  onlyOn: (...platforms: Array<'darwin' | 'linux' | 'win32'>) => FluentTestHandle
  fails: (reason?: string) => FluentTestHandle
  with: <Row>(rows: string | DatasetInput<Row>) => FluentTestHandle
}

interface TestMetadata {
  tags: string[]
  timeoutMs?: number
  retries: number
  retryDelayMs: number
  repeatCount: number
  skipped: boolean
  skipReason?: string
  expectFailure: boolean
  dataset?: string | DatasetInput
}

function getTagFilter(): Set<string> | null {
  const raw = process.env.BESTING_TAGS?.trim()
  if (!raw)
    return null
  return new Set(raw.split(',').map(s => s.trim()).filter(Boolean))
}

async function runWithTimeout<T>(fn: () => Promise<T> | T, timeoutMs?: number): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0)
    return await fn()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Test timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  }
  finally {
    if (timer)
      clearTimeout(timer)
  }
}

async function executeWithFixtures<F extends Record<string, unknown>>(
  fixtures: Record<string, FixtureSetup<any, any>>,
  body: (ctx: F) => Promise<void> | void,
): Promise<void> {
  const keys = Object.keys(fixtures)
  const resolved: Record<string, unknown> = {}

  const runNext = async (index: number): Promise<void> => {
    if (index >= keys.length) {
      await body(resolved as F)
      return
    }
    const key = keys[index]
    const setup = fixtures[key]
    let used = false
    await setup(resolved, async (value: unknown) => {
      used = true
      resolved[key] = value
      try {
        await runNext(index + 1)
      }
      finally {
        if (value && typeof value === 'object') {
          if (typeof (value as AsyncDisposable)[Symbol.asyncDispose] === 'function')
            await (value as AsyncDisposable)[Symbol.asyncDispose]()
          else if (typeof (value as Disposable)[Symbol.dispose] === 'function')
            (value as Disposable)[Symbol.dispose]()
        }
      }
    })
    if (!used)
      throw new Error(`Fixture "${key}" did not call use(value)`)
  }

  await runNext(0)
}

export interface BestingTestFn<F extends Record<string, unknown> = Record<string, never>> {
  (name: string, fn: (ctx: F, ...args: any[]) => void | Promise<void>): FluentTestHandle
  skip: typeof bunTest.skip
  only: typeof bunTest.only
  todo: typeof bunTest.todo
  each: typeof bunTest.each
  concurrent: typeof bunTest.concurrent
  with: <Row>(rows: string | DatasetInput<Row>) => (name: string, fn: (row: Row, ctx: F) => void | Promise<void>) => void
  matrix: <T extends Record<string, readonly unknown[]>>(
    factors: T,
    name: string,
    fn: (row: { [K in keyof T]: T[K][number] }, ctx: F) => void | Promise<void>,
  ) => void
  extend: <Extra extends Record<string, unknown>>(fixtures: FixtureDefinitions<Extra, F>) => BestingTestFn<F & Extra>
}

function createTestFunction<F extends Record<string, unknown>>(
  fixtures: Record<string, FixtureSetup<any, any>> = {},
): BestingTestFn<F> {
  const register = (
    name: string,
    fn: (ctx: F, ...args: any[]) => void | Promise<void>,
  ): FluentTestHandle => {
    const meta: TestMetadata = {
      tags: [],
      retries: 0,
      retryDelayMs: 0,
      repeatCount: 1,
      skipped: false,
      expectFailure: false,
    }

    const executeOne = async (extraArgs: unknown[]): Promise<void> => {
      const totalAttempts = meta.retries + 1
      let lastError: unknown

      for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        resetSoftErrors()
        resetAssertionTracking()
        try {
          await runWithTimeout(async () => {
            if (Object.keys(fixtures).length > 0) {
              await executeWithFixtures<F>(fixtures, async (ctx) => {
                await fn(ctx, ...extraArgs)
              })
            }
            else {
              await (fn as (...a: any[]) => void | Promise<void>)(...extraArgs)
            }
            flushSoftErrors()
            verifyAssertionTracking()
          }, meta.timeoutMs)
          return
        }
        catch (err) {
          resetAssertionTracking()
          lastError = err
          if (attempt < totalAttempts && meta.retryDelayMs > 0)
            await sleep(meta.retryDelayMs)
        }
        finally {
          resetAssertionTracking()
          await runTestCleanups()
        }
      }

      throw lastError
    }

    bunTest(name, async () => {
      if (meta.skipped)
        return

      const tagFilter = getTagFilter()
      if (tagFilter && !meta.tags.some(t => tagFilter.has(t)))
        return

      const runBody = async (): Promise<void> => {
        for (let rep = 0; rep < meta.repeatCount; rep++) {
          if (meta.dataset !== undefined) {
            const cases = normalizeDataset(meta.dataset)
            for (const entry of cases) {
              try {
                const args = Array.isArray(entry.value) ? entry.value : [entry.value]
                await executeOne(args)
              }
              catch (err) {
                const detail = err instanceof Error ? err.message : String(err)
                throw new Error(`Dataset case ${entry.label} failed: ${detail}`)
              }
            }
          }
          else {
            await executeOne([])
          }
        }
      }

      if (meta.expectFailure) {
        let failed = false
        try {
          await runBody()
        }
        catch {
          failed = true
        }
        if (!failed)
          throw new Error(`Test "${name}" was marked .fails() but passed unexpectedly.`)
        return
      }

      await runBody()
    })

    const handle: FluentTestHandle = {
      tags: (...tags: string[]) => {
        meta.tags.push(...tags)
        return handle
      },
      group: (...groups: string[]) => {
        meta.tags.push(...groups)
        return handle
      },
      timeout: (ms: number) => {
        meta.timeoutMs = ms
        return handle
      },
      retry: (count: number, options?: { delayMs?: number }) => {
        meta.retries = Math.max(0, count)
        meta.retryDelayMs = options?.delayMs ?? 0
        return handle
      },
      repeat: (times: number) => {
        meta.repeatCount = Math.max(1, times)
        return handle
      },
      skipIf: (condition: boolean, reason?: string) => {
        if (condition) {
          meta.skipped = true
          meta.skipReason = reason
        }
        return handle
      },
      runIf: (condition: boolean) => {
        if (!condition)
          meta.skipped = true
        return handle
      },
      onlyOn: (...platforms: Array<'darwin' | 'linux' | 'win32'>) => {
        if (!platforms.includes(process.platform as 'darwin' | 'linux' | 'win32'))
          meta.skipped = true
        return handle
      },
      fails: () => {
        meta.expectFailure = true
        return handle
      },
      with: <Row>(rows: string | DatasetInput<Row>) => {
        meta.dataset = rows
        return handle
      },
    }

    return handle
  }

  return Object.assign(register, {
    skip: bunTest.skip,
    only: bunTest.only,
    todo: bunTest.todo,
    each: bunTest.each,
    concurrent: bunTest.concurrent,
    with: <Row>(rows: string | DatasetInput<Row>) => {
      return (name: string, fn: (row: Row, ctx: F) => void | Promise<void>): void => {
        const cases = normalizeDataset(rows)
        for (const entry of cases) {
          bunIt(`${name} [${entry.label}]`, async () => {
            resetSoftErrors()
            resetAssertionTracking()
            try {
              if (Object.keys(fixtures).length > 0) {
                await executeWithFixtures<F>(fixtures, async (ctx) => {
                  await fn(entry.value as Row, ctx)
                })
              }
              else {
                await fn(entry.value as Row, {} as F)
              }
              flushSoftErrors()
              verifyAssertionTracking()
            }
            finally {
              resetAssertionTracking()
              await runTestCleanups()
            }
          })
        }
      }
    },
    matrix: <T extends Record<string, readonly unknown[]>>(
      factors: T,
      name: string,
      fn: (row: { [K in keyof T]: T[K][number] }, ctx: F) => void | Promise<void>,
    ): void => {
      const rows = cartesian(factors)
      for (const row of rows) {
        const label = Object.entries(row).map(([k, v]) => `${k}=${String(v)}`).join(', ')
        bunIt(`${name} [${label}]`, async () => {
          resetSoftErrors()
          resetAssertionTracking()
          try {
            if (Object.keys(fixtures).length > 0) {
              await executeWithFixtures<F>(fixtures, async (ctx) => {
                await fn(row, ctx)
              })
            }
            else {
              await fn(row, {} as F)
            }
            flushSoftErrors()
            verifyAssertionTracking()
          }
          finally {
            resetAssertionTracking()
            await runTestCleanups()
          }
        })
      }
    },
    extend: <Extra extends Record<string, unknown>>(
      extraFixtures: FixtureDefinitions<Extra, F>,
    ): BestingTestFn<F & Extra> => {
      return createTestFunction<F & Extra>({ ...fixtures, ...extraFixtures })
    },
  })
}

export const test: BestingTestFn = createTestFunction()
export const it: BestingTestFn = test

/**
 * Best API - Fluent Pest-style helper bundle.
 */
export interface BestBundle {
  test: BestingTestFn
  describe: typeof describe
  expect: BestingExpect
  /** @deprecated Prefer `p.expect(value)` for assertions; kept for backwards compatibility. */
  it: <T>(value: T) => CustomMatchers<T>
}

export function best(): BestBundle {
  return {
    test,
    describe,
    expect,
    it: <T>(value: T): CustomMatchers<T> => customExpect(value),
  }
}

/**
 * Test Group API - Focus multiple assertions on a single value.
 */
export function testGroup<T>(value: T, fn: (v: CustomMatchers<T>) => void): void {
  fn(customExpect(value))
}
