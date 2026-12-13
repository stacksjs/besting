/**
 * Process-Group & Resource Lifecycle Helpers
 *
 * Ensures spawned test children (servers, browsers, native apps, CLI tools)
 * never leak orphaned grandchildren when a test finishes, fails, or times out.
 */
import type { Subprocess } from 'bun'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const perTestCleanups = new Set<() => void | Promise<void>>()

/** Register a cleanup hook that runs automatically in `finally` at the end of every Besting test. */
export function registerTestCleanup(fn: () => void | Promise<void>): () => void {
  perTestCleanups.add(fn)
  return () => {
    perTestCleanups.delete(fn)
  }
}

/** Drain and execute all registered per-test cleanup hooks. */
export async function runTestCleanups(): Promise<void> {
  const fns = [...perTestCleanups]
  perTestCleanups.clear()
  for (const fn of fns) {
    try {
      await fn()
    }
    catch {}
  }
}

/**
 * Terminate an entire process group on POSIX (falling back to direct PID),
 * or terminate the PID on Windows.
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!Number.isInteger(pid) || pid <= 0)
    return

  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    }
    catch {
      // Fall through if the process is not a group leader or already exited
    }
  }

  try {
    process.kill(pid, signal)
  }
  catch {
    // Already exited
  }
}

/**
 * Gracefully terminate a Bun subprocess and its entire process tree, escalating
 * from SIGTERM to SIGKILL if it does not exit within `graceMs`.
 */
export async function terminateSubprocess(
  proc: Subprocess | null | undefined,
  graceMs: number = 1500,
): Promise<void> {
  if (!proc)
    return

  const pid = proc.pid
  killProcessTree(pid, 'SIGTERM')

  const exited = await Promise.race([
    proc.exited.then(() => true).catch(() => true),
    sleep(graceMs).then(() => false),
  ])

  if (!exited) {
    killProcessTree(pid, 'SIGKILL')
    await Promise.race([
      proc.exited.then(() => true).catch(() => true),
      sleep(500).then(() => false),
    ])
  }
}

/**
 * Allocate an ephemeral free loopback TCP port.
 */
export function allocatePort(hostname: string = '127.0.0.1'): number {
  const probe = Bun.serve({ hostname, port: 0, fetch: () => new Response('') })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

/**
 * Disposable temporary directory handle supporting `using` / `await using`.
 */
export interface TempDirHandle extends Disposable, AsyncDisposable {
  readonly path: string
  file: (relativePath: string, content: string | Uint8Array) => string
  read: (relativePath: string) => string
  exists: (relativePath: string) => boolean
  resolve: (...segments: string[]) => string
  cleanup: () => void
}

/**
 * Create a temporary directory that cleans itself up on `cleanup()` or `using`.
 */
export function createTempDir(prefix: string = 'besting-'): TempDirHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  let removed = false

  const cleanup = (): void => {
    if (removed)
      return
    removed = true
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    catch {
      // Best-effort cleanup
    }
  }

  return {
    path: dir,
    resolve: (...segments: string[]): string => path.resolve(dir, ...segments),
    file: (relativePath: string, content: string | Uint8Array): string => {
      const target = path.resolve(dir, relativePath)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
      return target
    },
    read: (relativePath: string): string => fs.readFileSync(path.resolve(dir, relativePath), 'utf8'),
    exists: (relativePath: string): boolean => fs.existsSync(path.resolve(dir, relativePath)),
    cleanup,
    [Symbol.dispose]: cleanup,
    [Symbol.asyncDispose]: async () => {
      cleanup()
    },
  }
}
