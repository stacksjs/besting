/**
 * Besting Test Runner, Reporters, Doctor & Project Initializer
 */
import type { BestingConfig, BestingReporter } from './types'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { findChrome, findFirefox } from './browser'
import { resolveConfig } from './config'
import { runIsolated } from './isolated'
import { terminateSubprocess } from './process'

export interface RunnerOptions {
  cwd?: string
  patterns?: string[]
  filter?: string
  tag?: string
  project?: string
  watch?: boolean
  isolated?: boolean
  workers?: number
  shard?: string
  bail?: boolean
  coverage?: boolean
  updateSnapshots?: boolean
  randomize?: boolean
  seed?: number
  repeat?: number
  timeout?: number
  reporter?: BestingReporter
  verbose?: boolean
}

export interface FileRunSummary {
  file: string
  passed: boolean
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
}

export interface RunSummary {
  passed: boolean
  exitCode: number
  totalFiles: number
  passedFiles: number
  failedFiles: number
  durationMs: number
  files: FileRunSummary[]
}

export interface DoctorReport {
  bun: string
  platform: string
  arch: string
  chrome: string | null
  firefox: string | null
  hasStx: boolean
  hasCraft: boolean
  hasStacks: boolean
  hasConfig: boolean
}

function discoverTestFiles(rootDir: string, patterns: string[] = []): string[] {
  const out: string[] = []
  const testRe = /\.(?:test|spec)\.[cm]?[jt]sx?$/

  const walk = (dir: string): void => {
    if (!fs.existsSync(dir))
      return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist')
        continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory())
        walk(full)
      else if (testRe.test(entry.name))
        out.push(full)
    }
  }

  walk(rootDir)
  out.sort()

  if (patterns.length === 0)
    return out

  return out.filter((abs) => {
    const rel = path.relative(rootDir, abs).replaceAll('\\', '/')
    return patterns.some(p => rel.includes(p) || abs === path.resolve(rootDir, p))
  })
}

export function applyShard<T>(items: T[], shard?: string): T[] {
  if (!shard)
    return items
  const match = shard.match(/^(\d+)\/(\d+)$/)
  if (!match)
    throw new Error(`Invalid --shard format "${shard}". Expected "<index>/<total>" (e.g. "1/4").`)
  const index = Number.parseInt(match[1], 10)
  const total = Number.parseInt(match[2], 10)
  if (index < 1 || total < 1 || index > total)
    throw new Error(`Invalid --shard range "${shard}".`)
  return items.filter((_item, i) => (i % total) === (index - 1))
}

export function formatJunitXml(summary: RunSummary): string {
  const cases = summary.files.map((f) => {
    const name = f.file.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
    const sec = (f.durationMs / 1000).toFixed(3)
    if (f.passed)
      return `    <testcase name="${name}" time="${sec}" />`
    const msg = (f.stderr || f.stdout || 'Test file failed').replaceAll('&', '&amp;').replaceAll('<', '&lt;').slice(0, 1000)
    return `    <testcase name="${name}" time="${sec}">\n      <failure message="Test file failed">${msg}</failure>\n    </testcase>`
  }).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${summary.totalFiles}" failures="${summary.failedFiles}" time="${(summary.durationMs / 1000).toFixed(3)}">\n  <testsuite name="besting" tests="${summary.totalFiles}" failures="${summary.failedFiles}">\n${cases}\n  </testsuite>\n</testsuites>\n`
}

function buildBunTestArgs(options: RunnerOptions, cfg: BestingConfig): string[] {
  const args: string[] = ['test']
  if (options.watch)
    args.push('--watch')
  if (options.filter)
    args.push('-t', options.filter)
  if (options.bail || cfg.bail)
    args.push('--bail')
  if (options.coverage || cfg.coverage?.enabled)
    args.push('--coverage')
  if (options.updateSnapshots)
    args.push('-u')
  if (options.randomize || cfg.randomize)
    args.push('--randomize')
  const seed = options.seed ?? cfg.seed
  if (seed !== undefined)
    args.push(`--seed=${seed}`)
  if (options.repeat && options.repeat > 1)
    args.push(`--rerun-each=${options.repeat}`)
  const timeout = options.timeout ?? cfg.timeout
  if (timeout)
    args.push(`--timeout=${timeout}`)
  return args
}

export async function runBesting(options: RunnerOptions = {}): Promise<RunSummary> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const cfg = await resolveConfig(cwd)
  const started = performance.now()
  const reporter = options.reporter ?? cfg.reporters?.[0] ?? 'pretty'

  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(options.tag ? { BESTING_TAGS: options.tag } : {}),
    ...(options.updateSnapshots ? { UPDATE_SNAPSHOTS: 'true', BESTING_UPDATE_SNAPSHOTS: '1' } : {}),
  }

  let patterns = options.patterns ?? []
  if (options.project && cfg.projects) {
    const proj = cfg.projects.find(p => p.name === options.project)
    if (!proj)
      throw new Error(`Unknown Besting project "${options.project}". Defined projects: ${cfg.projects.map(p => p.name).join(', ')}`)
    if (proj.onlyOn && !proj.onlyOn.includes(process.platform as 'darwin' | 'linux' | 'win32')) {
      return { passed: true, exitCode: 0, totalFiles: 0, passedFiles: 0, failedFiles: 0, durationMs: 0, files: [] }
    }
    patterns = proj.include
  }

  const useIsolated = options.isolated ?? cfg.isolated ?? false

  // Isolated mode: run each test file in its own Bun process with bounded workers
  if (useIsolated || options.shard) {
    const discovered = applyShard(discoverTestFiles(cwd, patterns), options.shard)
    const workers = Math.max(1, Math.min(options.workers ?? cfg.workers ?? 2, 4))
    const bunExtraArgs = buildBunTestArgs(options, cfg).slice(1)
    const results: FileRunSummary[] = []
    let cursor = 0
    let shouldBail = false

    const runWorker = async (): Promise<void> => {
      while (cursor < discovered.length && !shouldBail) {
        const file = discovered[cursor++]
        const rel = path.relative(cwd, file).replaceAll('\\', '/')
        const res = await runIsolated(file, {
          cwd,
          mode: 'test',
          args: bunExtraArgs,
          env,
          timeoutMs: (options.timeout ?? cfg.timeout ?? 30_000) * 4,
        })
        const passed = res.code === 0 && !res.timedOut
        results.push({
          file: rel,
          passed,
          exitCode: res.code,
          durationMs: res.durationMs,
          stdout: res.stdout,
          stderr: res.stderr,
        })
        if (!passed && (options.bail || cfg.bail))
          shouldBail = true
      }
    }

    await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, discovered.length)) }, () => runWorker()))

    const failedFiles = results.filter(r => !r.passed).length
    const summary: RunSummary = {
      passed: failedFiles === 0,
      exitCode: failedFiles === 0 ? 0 : 1,
      totalFiles: results.length,
      passedFiles: results.length - failedFiles,
      failedFiles,
      durationMs: performance.now() - started,
      files: results,
    }

    emitReport(summary, reporter)
    return summary
  }

  // Standard fast native Bun test execution
  const bunArgs = [...buildBunTestArgs(options, cfg), ...patterns]
  const cleanEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined)
      cleanEnv[k] = v
  }

  const capture = reporter === 'json' || reporter === 'junit'
  const proc = Bun.spawn([process.execPath, ...bunArgs], {
    cwd,
    env: cleanEnv,
    stdin: options.watch ? 'inherit' : 'ignore',
    stdout: capture ? 'pipe' : 'inherit',
    stderr: capture ? 'pipe' : 'inherit',
  })

  const stdout = capture ? await new Response(proc.stdout).text() : ''
  const stderr = capture ? await new Response(proc.stderr).text() : ''
  const exitCode = await proc.exited
  await terminateSubprocess(proc, 200)

  const summary: RunSummary = {
    passed: exitCode === 0,
    exitCode,
    totalFiles: patterns.length || 1,
    passedFiles: exitCode === 0 ? (patterns.length || 1) : 0,
    failedFiles: exitCode === 0 ? 0 : 1,
    durationMs: performance.now() - started,
    files: [{
      file: patterns.join(' ') || '.',
      passed: exitCode === 0,
      exitCode,
      durationMs: performance.now() - started,
      stdout,
      stderr,
    }],
  }

  if (capture)
    emitReport(summary, reporter)

  return summary
}

function emitReport(summary: RunSummary, reporter: BestingReporter): void {
  if (reporter === 'json') {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(summary, null, 2))
    return
  }
  if (reporter === 'junit') {
    // eslint-disable-next-line no-console
    console.log(formatJunitXml(summary))
    return
  }
  if (reporter === 'github-actions') {
    for (const f of summary.files) {
      if (!f.passed) {
        // eslint-disable-next-line no-console
        console.log(`::error file=${f.file}::Besting test file failed (exit ${String(f.exitCode)})`)
      }
    }
    return
  }

  for (const f of summary.files) {
    const icon = f.passed ? '\x1B[32mPASS\x1B[0m' : '\x1B[31mFAIL\x1B[0m'
    // eslint-disable-next-line no-console
    console.log(`${icon} ${f.file} (${f.durationMs.toFixed(0)}ms)`)
    if (!f.passed && (f.stderr || f.stdout)) {
      // eslint-disable-next-line no-console
      console.error(f.stderr || f.stdout)
    }
  }
}

export function runDoctor(cwd: string = process.cwd()): DoctorReport {
  const root = path.resolve(cwd)
  const pkgPath = path.join(root, 'package.json')
  let pkgText = ''
  if (fs.existsSync(pkgPath))
    pkgText = fs.readFileSync(pkgPath, 'utf8')

  const hasConfig = ['besting.config.ts', 'besting.config.js', 'besting.config.json', '.config/besting.ts']
    .some(f => fs.existsSync(path.join(root, f)))

  return {
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    chrome: findChrome(),
    firefox: findFirefox(),
    hasStx: pkgText.includes('@stacksjs/stx') || fs.existsSync(path.join(root, 'stx.config.ts')),
    hasCraft: pkgText.includes('craft') || fs.existsSync(path.join(root, 'craft.toml')),
    hasStacks: fs.existsSync(path.join(root, 'buddy')) || pkgText.includes('@stacksjs/'),
    hasConfig,
  }
}

export function runInit(cwd: string = process.cwd()): { configPath: string, created: boolean } {
  const root = path.resolve(cwd)
  const configPath = path.join(root, 'besting.config.ts')
  if (fs.existsSync(configPath))
    return { configPath, created: false }

  const report = runDoctor(root)
  const content = [
    `import { defineConfig } from 'besting'`,
    ``,
    `export default defineConfig({`,
    `  timeout: 10_000,`,
    `  workers: 2,`,
    `  reporters: ['pretty'],`,
    `  browser: {`,
    `    engine: '${report.chrome ? 'chromium' : 'virtual'}',`,
    `    headless: true,`,
    `  },`,
    `})`,
    ``,
  ].join('\n')

  fs.writeFileSync(configPath, content, 'utf8')
  return { configPath, created: true }
}

export async function runTypecheck(cwd: string = process.cwd()): Promise<number> {
  const proc = Bun.spawn([process.execPath, 'x', '--bun', 'tsc', '--noEmit'], {
    cwd: path.resolve(cwd),
    stdout: 'inherit',
    stderr: 'inherit',
  })
  return await proc.exited
}
