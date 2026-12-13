/**
 * Interactive CLI / Command Testing (`besting/command`)
 *
 * Fluent Laravel-style command testing for CLIs (`buddy`, `stx`, `craft`, `besting`)
 * with temp-dir sandboxing, stdin prompt scripting, ANSI stripping, filesystem
 * assertions, and guaranteed process-group reaping.
 */
import type { AssertableJsonCallback } from './assertable-json'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { AssertableJson } from './assertable-json'
import { sleep, terminateSubprocess } from './process'

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B\[[0-9;]*[a-zA-Z]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

export class CommandResult implements Disposable {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly output: string
  readonly cleanOutput: string
  readonly timedOut: boolean
  readonly durationMs: number
  readonly cwd: string
  private readonly cleanupDir: string | null

  constructor(options: {
    exitCode: number | null
    stdout: string
    stderr: string
    timedOut: boolean
    durationMs: number
    cwd: string
    cleanupDir: string | null
  }) {
    this.exitCode = options.exitCode
    this.stdout = options.stdout
    this.stderr = options.stderr
    this.output = `${options.stdout}${options.stderr}`
    this.cleanOutput = stripAnsi(this.output)
    this.timedOut = options.timedOut
    this.durationMs = options.durationMs
    this.cwd = options.cwd
    this.cleanupDir = options.cleanupDir
  }

  assertExitCode(expected: number): this {
    if (this.exitCode !== expected)
      throw new Error(`Expected command exit code ${expected}, got ${String(this.exitCode)}.\nOutput:\n${this.cleanOutput.slice(0, 600)}`)
    return this
  }

  assertSucceeded(): this {
    return this.assertExitCode(0)
  }

  assertFailed(): this {
    if (this.exitCode === 0)
      throw new Error(`Expected command to fail (non-zero exit), got 0.\nOutput:\n${this.cleanOutput.slice(0, 400)}`)
    return this
  }

  assertOutput(expected: string | RegExp): this {
    const trimmed = this.cleanOutput.trim()
    if (expected instanceof RegExp) {
      if (!expected.test(trimmed))
        throw new Error(`Expected command output to match ${expected}.\nActual:\n${trimmed}`)
    }
    else if (trimmed !== expected) {
      throw new Error(`Expected command output "${expected}", got "${trimmed}".`)
    }
    return this
  }

  assertOutputContains(substring: string): this {
    if (!this.cleanOutput.includes(substring))
      throw new Error(`Expected command output to contain "${substring}".\nActual:\n${this.cleanOutput.slice(0, 600)}`)
    return this
  }

  assertOutputDoesntContain(substring: string): this {
    if (this.cleanOutput.includes(substring))
      throw new Error(`Did not expect command output to contain "${substring}".`)
    return this
  }

  assertStderrContains(substring: string): this {
    if (!stripAnsi(this.stderr).includes(substring))
      throw new Error(`Expected command stderr to contain "${substring}".\nStderr:\n${this.stderr.slice(0, 600)}`)
    return this
  }

  assertFileExists(relativePath: string): this {
    const target = path.resolve(this.cwd, relativePath)
    if (!fs.existsSync(target))
      throw new Error(`Expected file "${relativePath}" to exist in ${this.cwd}.`)
    return this
  }

  assertFileMissing(relativePath: string): this {
    const target = path.resolve(this.cwd, relativePath)
    if (fs.existsSync(target))
      throw new Error(`Expected file "${relativePath}" not to exist in ${this.cwd}.`)
    return this
  }

  assertFileContains(relativePath: string, substring: string): this {
    this.assertFileExists(relativePath)
    const content = fs.readFileSync(path.resolve(this.cwd, relativePath), 'utf8')
    if (!content.includes(substring))
      throw new Error(`Expected file "${relativePath}" to contain "${substring}".`)
    return this
  }

  assertJsonFile(relativePath: string, callback: AssertableJsonCallback): this {
    this.assertFileExists(relativePath)
    const parsed = JSON.parse(fs.readFileSync(path.resolve(this.cwd, relativePath), 'utf8'))
    const aj = new AssertableJson(parsed)
    callback(aj)
    aj.interacted()
    return this
  }

  cleanup(): void {
    if (this.cleanupDir) {
      try {
        fs.rmSync(this.cleanupDir, { recursive: true, force: true })
      }
      catch {}
    }
  }

  [Symbol.dispose](): void {
    this.cleanup()
  }
}

export class CommandTestBuilder implements PromiseLike<CommandResult> {
  private readonly argv: string[]
  private workDir: string = process.cwd()
  private useTempDir = false
  private tempSeedFiles: Array<{ path: string, content: string }> = []
  private envOverrides: Record<string, string | undefined> = {}
  private stdinLines: string[] = []
  private expectedOutputs: Array<string | RegExp> = []
  private forbiddenOutputs: string[] = []
  private expectedQuestions: Array<{ prompt: string, answer: string }> = []
  private expectedExitCode?: number
  private expectedFiles: string[] = []
  private timeoutMs = 30_000
  private resultPromise: Promise<CommandResult> | null = null

  constructor(cmd: string, args: string[] = []) {
    this.argv = [cmd, ...args]
  }

  in(dir: string): this {
    this.workDir = path.resolve(dir)
    this.useTempDir = false
    return this
  }

  inTempDir(): this {
    this.useTempDir = true
    return this
  }

  withFile(relativePath: string, content: string): this {
    this.tempSeedFiles.push({ path: relativePath, content })
    return this
  }

  withEnv(env: Record<string, string | undefined>): this {
    this.envOverrides = { ...this.envOverrides, ...env }
    return this
  }

  withInput(input: string): this {
    this.stdinLines.push(input)
    return this
  }

  expectsQuestion(prompt: string, answer: string): this {
    this.expectedQuestions.push({ prompt, answer })
    this.stdinLines.push(`${answer}\n`)
    return this
  }

  expectsChoice(prompt: string, answer: string): this {
    return this.expectsQuestion(prompt, answer)
  }

  expectsOutputToContain(text: string): this {
    this.expectedOutputs.push(text)
    return this
  }

  expectsOutput(pattern: string | RegExp): this {
    this.expectedOutputs.push(pattern)
    return this
  }

  doesntExpectOutput(text: string): this {
    this.forbiddenOutputs.push(text)
    return this
  }

  assertExitCode(code: number): this {
    this.expectedExitCode = code
    return this
  }

  assertFileExists(relativePath: string): this {
    this.expectedFiles.push(relativePath)
    return this
  }

  timeout(ms: number): this {
    this.timeoutMs = ms
    return this
  }

  async run(): Promise<CommandResult> {
    let cleanupDir: string | null = null
    let cwd = this.workDir
    if (this.useTempDir) {
      cleanupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-cmd-'))
      cwd = cleanupDir
    }

    for (const seed of this.tempSeedFiles) {
      const target = path.resolve(cwd, seed.path)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, seed.content)
    }

    const env: Record<string, string> = {}
    const merged: Record<string, string | undefined> = { ...process.env, ...this.envOverrides }
    for (const [k, v] of Object.entries(merged)) {
      if (v !== undefined)
        env[k] = v
    }

    const started = performance.now()
    const proc = Bun.spawn(this.argv, {
      cwd,
      env,
      stdin: this.stdinLines.length > 0 ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })

    if (this.stdinLines.length > 0 && proc.stdin) {
      for (const line of this.stdinLines)
        proc.stdin.write(line)
      proc.stdin.end()
    }

    const stdoutPromise = new Response(proc.stdout).text().catch(() => '')
    const stderrPromise = new Response(proc.stderr).text().catch(() => '')

    let timedOut = false
    const done = await Promise.race([
      proc.exited.then(() => true),
      sleep(this.timeoutMs).then(() => false),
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

    const result = new CommandResult({
      exitCode: timedOut ? null : exitCode,
      stdout,
      stderr,
      timedOut,
      durationMs: performance.now() - started,
      cwd,
      cleanupDir,
    })

    try {
      if (this.expectedExitCode !== undefined)
        result.assertExitCode(this.expectedExitCode)
      for (const q of this.expectedQuestions)
        result.assertOutputContains(q.prompt)
      for (const exp of this.expectedOutputs) {
        if (exp instanceof RegExp) {
          if (!exp.test(result.cleanOutput))
            throw new Error(`Expected command output to match ${exp}.\nActual:\n${result.cleanOutput.slice(0, 600)}`)
        }
        else {
          result.assertOutputContains(exp)
        }
      }
      for (const bad of this.forbiddenOutputs)
        result.assertOutputDoesntContain(bad)
      for (const file of this.expectedFiles)
        result.assertFileExists(file)
    }
    catch (err) {
      result.cleanup()
      throw err
    }

    return result
  }

  then<TResult1 = CommandResult, TResult2 = never>(
    // eslint-disable-next-line pickier/no-unused-vars
    onfulfilled?: ((value: CommandResult) => TResult1 | PromiseLike<TResult1>) | null,
    // eslint-disable-next-line pickier/no-unused-vars
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    this.resultPromise ??= this.run()
    return this.resultPromise.then(onfulfilled, onrejected)
  }
}

export function command(cmd: string, args: string[] = []): CommandTestBuilder {
  return new CommandTestBuilder(cmd, args)
}
