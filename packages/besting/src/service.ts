/**
 * IPC-Synchronized Managed Test Services (`besting/service`)
 *
 * Inspired by Stacks' `TestService` pattern: spawns child servers or workers
 * with a deterministic Bun IPC readiness handshake (`notifyServiceReady`)
 * instead of blind polling loops, exposing `ready`, `signal`, `exited`, and
 * automatic process-group reaping via `await using`.
 */
import type { Subprocess } from 'bun'
import process from 'node:process'
import { terminateSubprocess } from './process'

export interface ServiceReadyPayload {
  type?: 'ready'
  url?: string
  port?: number
  [key: string]: unknown
}

export interface StartServiceOptions {
  /** Command argv to spawn (e.g. `['bun', 'run', 'server.ts']`). */
  cmd: string[]
  cwd?: string
  env?: Record<string, string | undefined>
  /** Max time to wait for IPC ready message (default: 15_000ms). */
  timeout?: number
  /** Optional fallback predicate matching stdout/stderr line if child does not use IPC. */
  readyPattern?: RegExp
}

export class TestService<TReady extends ServiceReadyPayload = ServiceReadyPayload> implements AsyncDisposable {
  readonly proc: Subprocess
  readonly ready: Promise<TReady>
  readonly exited: Promise<number>
  readonly signal: AbortSignal
  private readonly controller = new AbortController()
  private stdoutBuf = ''
  private stderrBuf = ''
  private readyInfo: TReady | null = null
  private stopped = false

  constructor(options: StartServiceOptions) {
    this.signal = this.controller.signal
    const timeout = options.timeout ?? 15_000

    let resolveReady!: (payload: TReady) => void
    let rejectReady!: (err: Error) => void
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finishReady = (payload: TReady): void => {
      if (settled)
        return
      settled = true
      if (timer)
        clearTimeout(timer)
      this.readyInfo = payload
      resolveReady(payload)
    }

    const failReady = (err: Error): void => {
      if (settled)
        return
      settled = true
      if (timer)
        clearTimeout(timer)
      rejectReady(err)
    }

    this.ready = new Promise<TReady>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    timer = setTimeout(() => {
      failReady(new Error(
        `TestService [${options.cmd.join(' ')}] timed out after ${timeout}ms waiting for ready signal.\nStdout: ${this.stdoutBuf.slice(-500)}\nStderr: ${this.stderrBuf.slice(-500)}`,
      ))
    }, timeout)

    this.proc = Bun.spawn(options.cmd, {
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        BESTING_SERVICE: '1',
        ...(options.env ?? {}),
      },
      ipc: (message: unknown) => {
        if (message && typeof message === 'object') {
          const msg = message as Record<string, unknown>
          if (msg.__bestingServiceReady === true || msg.type === 'ready') {
            const payload = { ...msg } as Record<string, unknown>
            delete payload.__bestingServiceReady
            finishReady(payload as TReady)
          }
        }
      },
    })

    if (this.proc.stdout && typeof this.proc.stdout !== 'number') {
      void this.consumeStream(this.proc.stdout, 'stdout', options.readyPattern, finishReady)
    }
    if (this.proc.stderr && typeof this.proc.stderr !== 'number') {
      void this.consumeStream(this.proc.stderr, 'stderr', options.readyPattern, finishReady)
    }

    this.exited = this.proc.exited.then((code) => {
      this.controller.abort()
      if (!settled) {
        failReady(new Error(
          `TestService [${options.cmd.join(' ')}] exited prematurely with code ${code} before signaling ready.\nStderr: ${this.stderrBuf.slice(-800)}`,
        ))
      }
      return code
    })
  }

  private async consumeStream(
    stream: ReadableStream<Uint8Array>,
    kind: 'stdout' | 'stderr',
    readyPattern: RegExp | undefined,
    onReady: (payload: TReady) => void,
  ): Promise<void> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        const chunk = decoder.decode(value, { stream: true })
        if (kind === 'stdout')
          this.stdoutBuf += chunk
        else
          this.stderrBuf += chunk
        if (readyPattern && readyPattern.test(chunk))
          onReady({ type: 'ready' } as TReady)
      }
    }
    catch {}
  }

  get info(): TReady | null {
    return this.readyInfo
  }

  get url(): string | undefined {
    return this.readyInfo?.url
  }

  get port(): number | undefined {
    return this.readyInfo?.port
  }

  logs(): { stdout: string, stderr: string } {
    return { stdout: this.stdoutBuf, stderr: this.stderrBuf }
  }

  async stop(): Promise<void> {
    if (this.stopped)
      return
    this.stopped = true
    this.controller.abort()
    await terminateSubprocess(this.proc, 1500)
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop()
  }
}

/**
 * Spawn an IPC-synchronized test service and wait for its ready payload.
 */
export async function startService<TReady extends ServiceReadyPayload = ServiceReadyPayload>(
  options: StartServiceOptions,
): Promise<TestService<TReady>> {
  const svc = new TestService<TReady>(options)
  try {
    await svc.ready
    return svc
  }
  catch (err) {
    await svc.stop()
    throw err
  }
}

/**
 * Call from inside a child service process to immediately signal readiness
 * over Bun's IPC channel to `startService()`.
 */
export function notifyServiceReady(payload: ServiceReadyPayload = {}): boolean {
  const procAny = process as unknown as { send?: (msg: unknown) => void }
  if (typeof procAny.send === 'function') {
    procAny.send({ ...payload, type: 'ready', __bestingServiceReady: true })
    return true
  }
  return false
}
