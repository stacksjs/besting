/**
 * Laravel-Inspired Fluent JSON Assertion Engine (`AssertableJson`)
 *
 * Supports dot-path resolution, strict interaction tracking (`.etc()`),
 * subset/fragment matching, type checks, and recursive structure descriptors.
 */

export type JsonValueType =
  | 'string'
  | 'number'
  | 'integer'
  | 'double'
  | 'float'
  | 'boolean'
  | 'array'
  | 'object'
  | 'null'
  | 'undefined'

export type AssertableJsonCallback = (json: AssertableJson) => void
export type AssertableJsonPredicate = (value: unknown) => boolean

export interface JsonStructureObject {
  [key: string]: JsonStructure
}

export type JsonStructure =
  | readonly (string | JsonStructureObject)[]
  | JsonStructureObject

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b))
    return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
    return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length)
    return false
  return keysA.every(k => Object.prototype.hasOwnProperty.call(objB, k) && deepEqual(objA[k], objB[k]))
}

export function resolveJsonPath(root: unknown, dotPath: string): { exists: boolean, value: unknown } {
  if (dotPath === '')
    return { exists: true, value: root }

  if (root !== null && typeof root === 'object' && !Array.isArray(root)) {
    if (Object.prototype.hasOwnProperty.call(root, dotPath))
      return { exists: true, value: (root as Record<string, unknown>)[dotPath] }
  }

  let current: unknown = root
  for (const segment of dotPath.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object')
      return { exists: false, value: undefined }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment))
        return { exists: false, value: undefined }
      const idx = Number(segment)
      if (idx < 0 || idx >= current.length)
        return { exists: false, value: undefined }
      current = current[idx]
      continue
    }
    const rec = current as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(rec, segment))
      return { exists: false, value: undefined }
    current = rec[segment]
  }
  return { exists: true, value: current }
}

export function hasJsonPath(root: unknown, dotPath: string): boolean {
  return resolveJsonPath(root, dotPath).exists
}

export function getJsonPath(root: unknown, dotPath: string): unknown {
  return resolveJsonPath(root, dotPath).value
}

export function isJsonSubset(actual: unknown, subset: unknown): boolean {
  if (Object.is(actual, subset))
    return true
  if (subset === null || typeof subset !== 'object' || actual === null || typeof actual !== 'object')
    return false
  if (Array.isArray(subset)) {
    if (!Array.isArray(actual) || actual.length !== subset.length)
      return false
    return subset.every((v, i) => isJsonSubset(actual[i], v))
  }
  if (Array.isArray(actual))
    return false
  const a = actual as Record<string, unknown>
  const b = subset as Record<string, unknown>
  return Object.entries(b).every(([k, v]) => Object.prototype.hasOwnProperty.call(a, k) && isJsonSubset(a[k], v))
}

export function containsJsonFragment(root: unknown, fragment: Record<string, unknown>): boolean {
  if (root === null || typeof root !== 'object')
    return false
  if (!Array.isArray(root) && isJsonSubset(root, fragment))
    return true
  if (Array.isArray(root))
    return root.some(item => containsJsonFragment(item, fragment))
  return Object.values(root as Record<string, unknown>).some(v => containsJsonFragment(v, fragment))
}

function describeType(value: unknown): string {
  if (value === null)
    return 'null'
  if (Array.isArray(value))
    return 'array'
  return typeof value
}

function matchesJsonType(value: unknown, expected: JsonValueType): boolean {
  switch (expected) {
    case 'null': return value === null
    case 'undefined': return value === undefined
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'double':
    case 'float': return typeof value === 'number' && Number.isFinite(value)
    case 'number': return typeof value === 'number' && !Number.isNaN(value)
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
  }
}

export function assertJsonMatchesStructure(actual: unknown, structure: JsonStructure, prefix: string = ''): void {
  const describe = (k: string): string => (prefix ? `${prefix}.${k}` : k)

  if (Array.isArray(structure)) {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual))
      throw new Error(`Expected JSON object at "${prefix || '<root>'}", got ${describeType(actual)}.`)
    const obj = actual as Record<string, unknown>
    for (const item of structure) {
      if (typeof item === 'string') {
        if (!Object.prototype.hasOwnProperty.call(obj, item))
          throw new Error(`Expected JSON structure to contain key "${describe(item)}", but it was missing.`)
      }
      else if (item && typeof item === 'object') {
        assertJsonMatchesStructure(obj, item, prefix)
      }
    }
    return
  }

  for (const [key, sub] of Object.entries(structure)) {
    if (key === '*') {
      if (!Array.isArray(actual))
        throw new Error(`Expected JSON array at "${prefix || '<root>'}" for wildcard "*", got ${describeType(actual)}.`)
      for (let i = 0; i < actual.length; i++)
        assertJsonMatchesStructure(actual[i], sub, describe(String(i)))
      continue
    }

    if (actual === null || typeof actual !== 'object' || Array.isArray(actual))
      throw new Error(`Expected JSON object at "${prefix || '<root>'}", got ${describeType(actual)}.`)
    const obj = actual as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(obj, key))
      throw new Error(`Expected JSON structure to contain key "${describe(key)}", but it was missing.`)
    assertJsonMatchesStructure(obj[key], sub, describe(key))
  }
}

export class AssertableJson {
  private readonly data: unknown
  private readonly interactedKeys = new Set<string>()
  private allowUninteracted = false

  constructor(data: unknown) {
    this.data = data
  }

  private markInteracted(key: string): void {
    const top = key.split('.')[0]
    if (top)
      this.interactedKeys.add(top)
  }

  toArray(): unknown {
    return this.data
  }

  etc(): this {
    this.allowUninteracted = true
    return this
  }

  where(key: string, expected: unknown | AssertableJsonPredicate): this {
    const { exists, value } = resolveJsonPath(this.data, key)
    if (!exists)
      throw new Error(`Expected JSON path "${key}" to exist, but it was missing.`)
    this.markInteracted(key)
    if (typeof expected === 'function') {
      if (!(expected as AssertableJsonPredicate)(value))
        throw new Error(`JSON predicate failed at "${key}" for value ${JSON.stringify(value)}.`)
      return this
    }
    if (!deepEqual(value, expected))
      throw new Error(`Expected JSON path "${key}" to equal ${JSON.stringify(expected)}, got ${JSON.stringify(value)}.`)
    return this
  }

  whereNot(key: string, unexpected: unknown): this {
    const { exists, value } = resolveJsonPath(this.data, key)
    if (!exists)
      throw new Error(`Expected JSON path "${key}" to exist, but it was missing.`)
    this.markInteracted(key)
    if (deepEqual(value, unexpected))
      throw new Error(`Expected JSON path "${key}" not to equal ${JSON.stringify(unexpected)}.`)
    return this
  }

  whereType(key: string, expected: JsonValueType | readonly JsonValueType[]): this {
    const { exists, value } = resolveJsonPath(this.data, key)
    if (!exists)
      throw new Error(`Expected JSON path "${key}" to exist, but it was missing.`)
    this.markInteracted(key)
    const allowed = Array.isArray(expected) ? expected : [expected]
    if (!allowed.some(t => matchesJsonType(value, t)))
      throw new Error(`Expected JSON path "${key}" to have type ${allowed.join(' | ')}, got ${describeType(value)}.`)
    return this
  }

  whereAll(entries: Record<string, unknown | AssertableJsonPredicate>): this {
    for (const [k, v] of Object.entries(entries))
      this.where(k, v)
    return this
  }

  whereAllType(entries: Record<string, JsonValueType | readonly JsonValueType[]>): this {
    for (const [k, v] of Object.entries(entries))
      this.whereType(k, v)
    return this
  }

  has(key: string, lengthOrCallback?: number | AssertableJsonCallback, callback?: AssertableJsonCallback): this {
    const { exists, value } = resolveJsonPath(this.data, key)
    if (!exists)
      throw new Error(`Expected JSON path "${key}" to exist, but it was missing.`)
    this.markInteracted(key)

    if (typeof lengthOrCallback === 'number') {
      const actualLen = Array.isArray(value)
        ? value.length
        : (value && typeof value === 'object' ? Object.keys(value).length : -1)
      if (actualLen !== lengthOrCallback)
        throw new Error(`Expected JSON path "${key}" to have length ${lengthOrCallback}, got ${actualLen}.`)
      if (callback) {
        const sub = new AssertableJson(value)
        callback(sub)
        sub.interacted()
      }
      return this
    }

    if (typeof lengthOrCallback === 'function') {
      const sub = new AssertableJson(value)
      lengthOrCallback(sub)
      sub.interacted()
    }
    return this
  }

  hasAll(keys: readonly string[]): this {
    for (const k of keys)
      this.has(k)
    return this
  }

  hasAny(keys: readonly string[]): this {
    const found = keys.find(k => hasJsonPath(this.data, k))
    if (!found)
      throw new Error(`Expected JSON to contain at least one of [${keys.join(', ')}].`)
    this.markInteracted(found)
    return this
  }

  missing(key: string): this {
    if (hasJsonPath(this.data, key))
      throw new Error(`Expected JSON path "${key}" to be missing, but it was present.`)
    return this
  }

  missingAll(keys: readonly string[]): this {
    for (const k of keys)
      this.missing(k)
    return this
  }

  count(expected: number): this {
    const len = Array.isArray(this.data)
      ? this.data.length
      : (this.data && typeof this.data === 'object' ? Object.keys(this.data).length : -1)
    if (len !== expected)
      throw new Error(`Expected JSON root count to be ${expected}, got ${len}.`)
    this.allowUninteracted = true
    return this
  }

  first(callback: AssertableJsonCallback): this {
    if (!Array.isArray(this.data) || this.data.length === 0)
      throw new Error('Expected non-empty JSON array for first().')
    this.markInteracted('0')
    const sub = new AssertableJson(this.data[0])
    callback(sub)
    sub.interacted()
    this.allowUninteracted = true
    return this
  }

  each(callback: (item: AssertableJson, index: number) => void): this {
    if (!Array.isArray(this.data))
      throw new Error('Expected JSON array for each().')
    this.data.forEach((item, idx) => {
      const sub = new AssertableJson(item)
      callback(sub, idx)
      sub.interacted()
    })
    this.allowUninteracted = true
    return this
  }

  interacted(): this {
    if (this.allowUninteracted)
      return this
    if (this.data && typeof this.data === 'object' && !Array.isArray(this.data)) {
      const keys = Object.keys(this.data as Record<string, unknown>)
      const missing = keys.filter(k => !this.interactedKeys.has(k))
      if (missing.length > 0)
        throw new Error(`Unexpected unasserted JSON properties: [${missing.join(', ')}]. Call .etc() to allow extra properties.`)
    }
    return this
  }
}

export function assertableJson(data: unknown, callback: AssertableJsonCallback): AssertableJson {
  const json = new AssertableJson(data)
  callback(json)
  json.interacted()
  return json
}
