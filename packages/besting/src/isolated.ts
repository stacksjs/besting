/**
 * Isolated Subprocess Test Runner (`besting/isolated`)
 *
 * Runs any test file or script in a fresh Bun process with clean module cache,
 * custom env, bounded timeout, and guaranteed process-group reaping.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { sleep, terminateSubprocess } from './process'

export interface RunIsolatedOptions {
  env?: Record<string, string | undefined>
  inheritEnv?: boolean
  timeoutMs?: number
  args?: string[]
  cwd?: string
  mode?: 'auto' | 'test' | 'run'
  preload?: string[]
  bunfig?: string
  envFile?: boolean
  stdin?: string
}

export interface IsolatedResult {
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
  command: string[]
}

export function isolatedCommand(
  file: string,
  options: Pick<RunIsolatedOptions, 'mode' | 'args' | 'envFile'> & { config?: string } = {},
): string[] {
  const mode = options.mode && options.mode !== 'auto'
    ? options.mode
    : /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) ? 'test' : 'run'

  return [
    process.execPath,
    ...(options.config ? [`--config=${options.config}`] : []),
    ...(options.envFile === false ? ['--no-env-file'] : []),
    ...(mode === 'test' ? ['test'] : []),
    file,
    ...(options.args ?? []),
  ]
}

function buildEnv(options: RunIsolatedOptions): Record<string, string> {
  const base: Record<string, string | undefined> = options.inheritEnv === false ? {} : { ...process.env }
  for (const [k, v] of Object.entries(options.env ?? {})) {
    if (v === undefined)
      delete base[k]
    else
      base[k] = v
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined)
      out[k] = v
  }
  return out
}

export async function runIsolated(file: string, options: RunIsolatedOptions = {}): Promise<IsolatedResult> {
  if (!file || typeof file !== 'string')
    throw new TypeError('runIsolated() requires a file path')

  const timeoutMs = options.timeoutMs ?? 60_000
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd()
  let tempConfigDir: string | null = null
  let configPath = options.bunfig ? path.resolve(cwd, options.bunfig) : undefined

  if (options.preload !== undefined) {
    tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-isolated-'))
    configPath = path.join(tempConfigDir, 'bunfig.toml')
    const preloads = options.preload.map(p => JSON.stringify(path.resolve(cwd, p))).join(', ')
    fs.writeFileSync(configPath, `[test]\npreload = [${preloads}]\n`)
  }

  const cmd = isolatedCommand(file, {
    mode: options.mode,
    args: options.args,
    envFile: options.envFile,
    config: configPath,
  })

  const started = performance.now()
  const proc = Bun.spawn(cmd, {
    cwd,
    env: buildEnv(options),
    stdin: options.stdin !== undefined ? 'pipe' : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  if (options.stdin !== undefined && proc.stdin) {
    proc.stdin.write(options.stdin)
    proc.stdin.end()
  }

  let timedOut = false
  const stdoutPromise = new Response(proc.stdout).text().catch(() => '')
  const stderrPromise = new Response(proc.stderr).text().catch(() => '')

  try {
    const done = await Promise.race([
      proc.exited.then(() => true),
      sleep(timeoutMs).then(() => false),
    ])

    if (!done) {
      timedOut = true
      await terminateSubprocess(proc, 500)
    }

    const [stdout, stderr, exitCode] = await Promise.all([
      stdoutPromise,
      stderrPromise,
      proc.exited.catch(() => null),
    ])

    return {
      code: timedOut ? null : exitCode,
      signal: proc.signalCode ?? (timedOut ? 'SIGKILL' : null),
      stdout,
      stderr,
      timedOut,
      durationMs: performance.now() - started,
      command: cmd,
    }
  }
  finally {
    if (tempConfigDir) {
      try {
        fs.rmSync(tempConfigDir, { recursive: true, force: true })
      }
      catch {}
    }
  }
}
