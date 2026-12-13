/**
 * Scoped Environment, Console & Virtual Filesystem Mocks (`besting/mocks`)
 *
 * Zero-boilerplate disposable helpers supporting `using` and automatic
 * `afterEach` restoration.
 */
import { afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { registerTestCleanup } from './process'

const activeCleanups = new Set<() => void>()

try {
  afterEach(() => {
    for (const fn of [...activeCleanups])
      fn()
    activeCleanups.clear()
  })
}
catch {}

// =============================================================================
// Scoped Environment Variable Mock (`mockEnv`)
// =============================================================================

export interface EnvMockHandle extends Disposable {
  set: (key: string, value: string | undefined) => EnvMockHandle
  restore: () => void
}

export function mockEnv(overrides: Record<string, string | undefined>): EnvMockHandle {
  const previous = new Map<string, string | undefined>()
  let restored = false

  const applyOne = (key: string, val: string | undefined): void => {
    if (!previous.has(key))
      previous.set(key, process.env[key])
    if (val === undefined)
      delete process.env[key]
    else
      process.env[key] = val
  }

  for (const [k, v] of Object.entries(overrides))
    applyOne(k, v)

  const restore = (): void => {
    if (restored)
      return
    restored = true
    for (const [k, oldVal] of previous.entries()) {
      if (oldVal === undefined)
        delete process.env[k]
      else
        process.env[k] = oldVal
    }
    previous.clear()
    activeCleanups.delete(restore)
  }

  activeCleanups.add(restore)
  registerTestCleanup(restore)

  const handle: EnvMockHandle = {
    set(key: string, value: string | undefined) {
      applyOne(key, value)
      return handle
    },
    restore,
    [Symbol.dispose]: restore,
  }

  return handle
}

// =============================================================================
// Scoped Console Spy & Capture (`mockConsole`)
// =============================================================================

export interface ConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug'
  message: string
  args: unknown[]
  timestamp: number
}

export interface ConsoleMockHandle extends Disposable {
  entries: (level?: ConsoleEntry['level']) => ConsoleEntry[]
  assertLogged: (expected: string | RegExp) => ConsoleMockHandle
  assertWarned: (expected: string | RegExp) => ConsoleMockHandle
  assertErrored: (expected: string | RegExp) => ConsoleMockHandle
  assertNoErrors: () => ConsoleMockHandle
  assertNoWarnings: () => ConsoleMockHandle
  clear: () => ConsoleMockHandle
  restore: () => void
}

export function mockConsole(options: { passthrough?: boolean } = {}): ConsoleMockHandle {
  const records: ConsoleEntry[] = []
  const origLog = console.log
  const origInfo = console.info
  const origWarn = console.warn
  const origError = console.error
  const origDebug = console.debug
  let restored = false

  const capture = (level: ConsoleEntry['level'], orig: (...a: any[]) => void) => (...args: unknown[]): void => {
    const message = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' ')
    records.push({ level, message, args, timestamp: Date.now() })
    if (options.passthrough)
      orig(...args)
  }

  // eslint-disable-next-line no-console
  console.log = capture('log', origLog)
  // eslint-disable-next-line no-console
  console.info = capture('info', origInfo)
  // eslint-disable-next-line no-console
  console.warn = capture('warn', origWarn)
  // eslint-disable-next-line no-console
  console.error = capture('error', origError)
  // eslint-disable-next-line no-console
  console.debug = capture('debug', origDebug)

  const restore = (): void => {
    if (restored)
      return
    restored = true
    // eslint-disable-next-line no-console
    console.log = origLog
    // eslint-disable-next-line no-console
    console.info = origInfo
    // eslint-disable-next-line no-console
    console.warn = origWarn
    // eslint-disable-next-line no-console
    console.error = origError
    // eslint-disable-next-line no-console
    console.debug = origDebug
    activeCleanups.delete(restore)
  }

  activeCleanups.add(restore)
  registerTestCleanup(restore)

  const matches = (entry: ConsoleEntry, expected: string | RegExp): boolean =>
    expected instanceof RegExp ? expected.test(entry.message) : entry.message.includes(expected)

  const handle: ConsoleMockHandle = {
    entries: (level?: ConsoleEntry['level']) => (level ? records.filter(r => r.level === level) : [...records]),
    assertLogged(expected: string | RegExp) {
      const ok = records.some(r => (r.level === 'log' || r.level === 'info') && matches(r, expected))
      if (!ok)
        throw new Error(`Expected console.log/info matching ${String(expected)}. Captured: [${records.map(r => `${r.level}:${r.message}`).join(' | ')}]`)
      return handle
    },
    assertWarned(expected: string | RegExp) {
      const ok = records.some(r => r.level === 'warn' && matches(r, expected))
      if (!ok)
        throw new Error(`Expected console.warn matching ${String(expected)}.`)
      return handle
    },
    assertErrored(expected: string | RegExp) {
      const ok = records.some(r => r.level === 'error' && matches(r, expected))
      if (!ok)
        throw new Error(`Expected console.error matching ${String(expected)}.`)
      return handle
    },
    assertNoErrors() {
      const errs = records.filter(r => r.level === 'error')
      if (errs.length > 0)
        throw new Error(`Expected no console.error calls, got:\n  ${errs.map(e => e.message).join('\n  ')}`)
      return handle
    },
    assertNoWarnings() {
      const warns = records.filter(r => r.level === 'warn')
      if (warns.length > 0)
        throw new Error(`Expected no console.warn calls, got:\n  ${warns.map(w => w.message).join('\n  ')}`)
      return handle
    },
    clear() {
      records.length = 0
      return handle
    },
    restore,
    [Symbol.dispose]: restore,
  }

  return handle
}

// =============================================================================
// Sandboxed Temporary Filesystem Tree (`mockFs`)
// =============================================================================

export interface MockFsHandle extends Disposable {
  readonly root: string
  path: (...segments: string[]) => string
  write: (relPath: string, content: string | Uint8Array) => string
  read: (relPath: string) => string
  exists: (relPath: string) => boolean
  remove: (relPath: string) => void
  list: () => string[]
  assertExists: (relPath: string) => MockFsHandle
  assertMissing: (relPath: string) => MockFsHandle
  assertContains: (relPath: string, substring: string) => MockFsHandle
  restore: () => void
}

export function mockFs(initialFiles: Record<string, string | Uint8Array> = {}): MockFsHandle {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-fs-'))
  let restored = false

  const write = (relPath: string, content: string | Uint8Array): string => {
    const abs = path.resolve(root, relPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
    return abs
  }

  for (const [rel, content] of Object.entries(initialFiles))
    write(rel, content)

  const restore = (): void => {
    if (restored)
      return
    restored = true
    try {
      fs.rmSync(root, { recursive: true, force: true })
    }
    catch {}
    activeCleanups.delete(restore)
  }

  activeCleanups.add(restore)
  registerTestCleanup(restore)

  const listAll = (dir: string, acc: string[] = []): string[] => {
    if (!fs.existsSync(dir))
      return acc
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory())
        listAll(full, acc)
      else
        acc.push(path.relative(root, full).replaceAll('\\', '/'))
    }
    return acc.sort()
  }

  const handle: MockFsHandle = {
    root,
    path: (...segments: string[]) => path.resolve(root, ...segments),
    write,
    read: (relPath: string) => fs.readFileSync(path.resolve(root, relPath), 'utf8'),
    exists: (relPath: string) => fs.existsSync(path.resolve(root, relPath)),
    remove: (relPath: string) => { fs.rmSync(path.resolve(root, relPath), { recursive: true, force: true }) },
    list: () => listAll(root),
    assertExists(relPath: string) {
      if (!handle.exists(relPath))
        throw new Error(`Expected mockFs file "${relPath}" to exist in ${root}.`)
      return handle
    },
    assertMissing(relPath: string) {
      if (handle.exists(relPath))
        throw new Error(`Expected mockFs file "${relPath}" not to exist in ${root}.`)
      return handle
    },
    assertContains(relPath: string, substring: string) {
      handle.assertExists(relPath)
      if (!handle.read(relPath).includes(substring))
        throw new Error(`Expected mockFs file "${relPath}" to contain "${substring}".`)
      return handle
    },
    restore,
    [Symbol.dispose]: restore,
  }

  return handle
}

// =============================================================================
// Deterministic Seeded Random & Crypto Mock (`mockRandom`)
// =============================================================================

export interface RandomMockHandle extends Disposable {
  readonly seed: number
  next: () => number
  restore: () => void
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function mockRandom(seed: number = 1337): RandomMockHandle {
  const next = mulberry32(seed)
  const origRandom = Math.random
  const origRandomUUID = crypto.randomUUID?.bind(crypto)
  const origGetRandomValues = crypto.getRandomValues?.bind(crypto)
  let restored = false

  Math.random = next
  const cryptoAny = crypto as any
  cryptoAny.randomUUID = (): string => {
    const hex = (n: number): string => {
      let s = ''
      for (let i = 0; i < n; i++)
        s += Math.floor(next() * 16).toString(16)
      return s
    }
    return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`
  }
  cryptoAny.getRandomValues = <T extends ArrayBufferView>(arr: T): T => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
    for (let i = 0; i < bytes.length; i++)
      bytes[i] = Math.floor(next() * 256)
    return arr
  }

  const restore = (): void => {
    if (restored)
      return
    restored = true
    Math.random = origRandom
    if (origRandomUUID)
      cryptoAny.randomUUID = origRandomUUID
    if (origGetRandomValues)
      cryptoAny.getRandomValues = origGetRandomValues
    activeCleanups.delete(restore)
  }

  activeCleanups.add(restore)
  registerTestCleanup(restore)

  return {
    seed,
    next,
    restore,
    [Symbol.dispose]: restore,
  }
}

// =============================================================================
// Scoped Method Spy & Call-Order Assertions (`spyOn`, `assertCallOrder`)
// =============================================================================

let globalSpySeq = 0

export interface SpyCall {
  args: unknown[]
  result?: unknown
  error?: unknown
  seq: number
  timestamp: number
}

export interface SpyHandle<TArgs extends unknown[] = any[], TResult = any> extends Disposable {
  readonly calls: SpyCall[]
  readonly callCount: number
  mockImplementation: (fn: (...args: TArgs) => TResult) => SpyHandle<TArgs, TResult>
  mockReturnValue: (value: TResult) => SpyHandle<TArgs, TResult>
  mockReturnValueOnce: (value: TResult) => SpyHandle<TArgs, TResult>
  mockResolvedValue: (value: Awaited<TResult>) => SpyHandle<TArgs, TResult>
  mockResolvedValueOnce: (value: Awaited<TResult>) => SpyHandle<TArgs, TResult>
  mockRejectedValueOnce: (err: unknown) => SpyHandle<TArgs, TResult>
  assertCalled: () => SpyHandle<TArgs, TResult>
  assertNotCalled: () => SpyHandle<TArgs, TResult>
  assertCalledTimes: (expected: number) => SpyHandle<TArgs, TResult>
  assertCalledWith: (...expectedArgs: unknown[]) => SpyHandle<TArgs, TResult>
  assertCalledBefore: (other: SpyHandle<any, any>) => SpyHandle<TArgs, TResult>
  reset: () => SpyHandle<TArgs, TResult>
  restore: () => void
}

export function spyOnMethod<T extends Record<string, any>, K extends keyof T>(
  target: T,
  method: K,
): SpyHandle<any[], any> {
  const original = target[method]
  if (typeof original !== 'function')
    throw new TypeError(`Cannot spyOn "${String(method)}": property is not a function.`)

  const calls: SpyCall[] = []
  let impl: (...args: any[]) => any = (...args: any[]) => original.apply(target, args)
  const onceQueue: Array<(...args: any[]) => any> = []
  let restored = false

  const wrapped = function (this: unknown, ...args: any[]): any {
    const seq = ++globalSpySeq
    const entry: SpyCall = { args, seq, timestamp: Date.now() }
    const activeFn = onceQueue.length > 0 ? onceQueue.shift()! : impl
    try {
      const result = activeFn.apply(this, args)
      entry.result = result
      calls.push(entry)
      return result
    }
    catch (err) {
      entry.error = err
      calls.push(entry)
      throw err
    }
  }

  target[method] = wrapped as T[K]

  const restore = (): void => {
    if (restored)
      return
    restored = true
    target[method] = original
    activeCleanups.delete(restore)
  }

  activeCleanups.add(restore)
  registerTestCleanup(restore)

  const handle: SpyHandle = {
    calls,
    get callCount() { return calls.length },
    mockImplementation(fn) {
      impl = fn
      return handle
    },
    mockReturnValue(value) {
      impl = () => value
      return handle
    },
    mockReturnValueOnce(value) {
      onceQueue.push(() => value)
      return handle
    },
    mockResolvedValue(value) {
      impl = async () => value
      return handle
    },
    mockResolvedValueOnce(value) {
      onceQueue.push(async () => value)
      return handle
    },
    mockRejectedValueOnce(err) {
      onceQueue.push(async () => { throw err })
      return handle
    },
    assertCalled() {
      if (calls.length === 0)
        throw new Error(`Expected spy "${String(method)}" to be called at least once, but it was never called.`)
      return handle
    },
    assertNotCalled() {
      if (calls.length > 0)
        throw new Error(`Expected spy "${String(method)}" NOT to be called, but it was called ${calls.length} time(s).`)
      return handle
    },
    assertCalledTimes(expected: number) {
      if (calls.length !== expected)
        throw new Error(`Expected spy "${String(method)}" to be called ${expected} time(s), got ${calls.length}.`)
      return handle
    },
    assertCalledWith(...expectedArgs: unknown[]) {
      const expectedJson = JSON.stringify(expectedArgs)
      if (!calls.some(c => JSON.stringify(c.args) === expectedJson))
        throw new Error(`Expected spy "${String(method)}" to be called with ${expectedJson}. Recorded: ${JSON.stringify(calls.map(c => c.args))}`)
      return handle
    },
    assertCalledBefore(other: SpyHandle<any, any>) {
      if (calls.length === 0 || other.calls.length === 0)
        throw new Error(`Cannot compare call order: both spies must have been called at least once.`)
      if (calls[0].seq >= other.calls[0].seq)
        throw new Error(`Expected spy "${String(method)}" (seq ${calls[0].seq}) to be called before target spy (seq ${other.calls[0].seq}).`)
      return handle
    },
    reset() {
      calls.length = 0
      onceQueue.length = 0
      return handle
    },
    restore,
    [Symbol.dispose]: restore,
  }

  return handle
}

export function assertCallOrder(spies: readonly SpyHandle<any, any>[]): void {
  for (let i = 0; i < spies.length - 1; i++)
    spies[i].assertCalledBefore(spies[i + 1])
}
