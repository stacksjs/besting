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
