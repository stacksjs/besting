/**
 * Besting Test Runner, Reporters, Doctor & Project Initializer
 */
import type { BestingConfig, BestingProjectConfig, BestingReporter } from './types'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { findChrome, findFirefox } from './browser'
import { resolveConfig } from './config'
import { findAffectedTests, getGitChangedFiles } from './graph'
import { formatNdjsonEvents, writeHtmlReport } from './html-report'
import { runIsolated } from './isolated'
import { terminateSubprocess } from './process'

export interface RunnerOptions {
  cwd?: string
  configFile?: string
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
  retries?: number
  timeout?: number
  reporter?: BestingReporter
  reportPath?: string
  traceOut?: string
  changed?: boolean
  since?: string
  failedOnly?: boolean
  failedFirst?: boolean
  detectLeaks?: boolean
  failOnLeak?: boolean
  verbose?: boolean
}

export interface FileRunSummary {
  file: string
  passed: boolean
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
  attempts?: number
  flaky?: boolean
  leakWarning?: string
  visualDiff?: {
    name?: string
    baselineDataUrl: string
    actualDataUrl: string
    diffDataUrl?: string
  }
  screencastFrames?: string[]
}

export interface RunSummary {
  passed: boolean
  exitCode: number
  totalFiles: number
  passedFiles: number
  failedFiles: number
  flakyFiles?: number
  durationMs: number
  files: FileRunSummary[]
  htmlReportPath?: string
}

export interface BestingRunCache {
  updatedAt: string
  durations: Record<string, number>
  lastFailed: string[]
  flaky: Record<string, number>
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

/**
 * Duration-balanced greedy bin-packing sharding using `.besting/cache.json`
 * historical file runtimes to minimize slowest-shard CI tail latency.
 */
export function applyBalancedShard(
  files: string[],
  shard: string | undefined,
  durations: Record<string, number> = {},
  cwd: string = process.cwd(),
): string[] {
  if (!shard)
    return files
  const match = shard.match(/^(\d+)\/(\d+)$/)
  if (!match)
    throw new Error(`Invalid --shard format "${shard}". Expected "<index>/<total>" (e.g. "1/4").`)
  const index = Number.parseInt(match[1], 10)
  const total = Number.parseInt(match[2], 10)
  if (index < 1 || total < 1 || index > total)
    throw new Error(`Invalid --shard range "${shard}".`)

  const hasTiming = Object.keys(durations).length > 0
  if (!hasTiming)
    return applyShard(files, shard)

  const bins: Array<{ load: number, items: string[] }> = Array.from({ length: total }, () => ({ load: 0, items: [] }))
  const weighted = files.map((file) => {
    const rel = path.relative(cwd, file).replaceAll('\\', '/')
    const weight = durations[rel] ?? durations[file] ?? 250
    return { file, weight }
  }).sort((a, b) => b.weight - a.weight)

  for (const item of weighted) {
    let minBin = bins[0]
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].load < minBin.load)
        minBin = bins[i]
    }
    minBin.items.push(item.file)
    minBin.load += item.weight
  }

  return bins[index - 1].items.sort()
}

export function loadRunCache(cwd: string = process.cwd()): BestingRunCache {
  const cachePath = path.join(path.resolve(cwd), '.besting/cache.json')
  if (!fs.existsSync(cachePath))
    return { updatedAt: '', durations: {}, lastFailed: [], flaky: {} }
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8')) as BestingRunCache
  }
  catch {
    return { updatedAt: '', durations: {}, lastFailed: [], flaky: {} }
  }
}

export function saveRunCache(cwd: string, summary: RunSummary): void {
  const cachePath = path.join(path.resolve(cwd), '.besting/cache.json')
  const prev = loadRunCache(cwd)
  const durations = { ...prev.durations }
  const flaky = { ...prev.flaky }
  const lastFailed: string[] = []

  for (const f of summary.files) {
    if (f.file === '.')
      continue
    durations[f.file] = Math.round(f.durationMs)
    if (!f.passed)
      lastFailed.push(f.file)
    if (f.flaky)
      flaky[f.file] = (flaky[f.file] ?? 0) + 1
  }

  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true })
    fs.writeFileSync(cachePath, `${JSON.stringify({
      updatedAt: new Date().toISOString(),
      durations,
      lastFailed,
      flaky,
    } satisfies BestingRunCache, null, 2)}\n`, 'utf8')
  }
  catch {}
}

async function runZigProject(proj: BestingProjectConfig, cwd: string, reporter: BestingReporter): Promise<RunSummary> {
  const started = performance.now()
  const projectCwd = proj.cwd ? path.resolve(cwd, proj.cwd) : cwd
  const zigBin = process.env.CRAFT_ZIG || process.env.ZIG_BIN || 'zig'
  // Strictly bound concurrency to 1-2 jobs for workstation safety
  const jobs = Math.max(1, Math.min(proj.jobs ?? proj.workers ?? 2, 2))
  const proc = Bun.spawn([zigBin, 'build', 'test', `-j${jobs}`], {
    cwd: projectCwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = await new Response(proc.stdout).text()
  const stderr = await new Response(proc.stderr).text()
  const exitCode = await proc.exited
  await terminateSubprocess(proc, 300)

  const summary: RunSummary = {
    passed: exitCode === 0,
    exitCode,
    totalFiles: 1,
    passedFiles: exitCode === 0 ? 1 : 0,
    failedFiles: exitCode === 0 ? 0 : 1,
    flakyFiles: 0,
    durationMs: performance.now() - started,
    files: [{
      file: `${proj.name} (zig build test -j${jobs})`,
      passed: exitCode === 0,
      exitCode,
      durationMs: performance.now() - started,
      stdout,
      stderr,
    }],
  }

  emitReport(summary, reporter)
  return summary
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

export function formatGithubSummary(summary: RunSummary): string {
  const statusBadge = summary.passed ? 'PASSED' : 'FAILED'
  const rows = [
    `## Besting Test Summary — ${statusBadge}`,
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Total Files | ${summary.totalFiles} |`,
    `| Passed | ${summary.passedFiles} |`,
    `| Failed | ${summary.failedFiles} |`,
    `| Flaky | ${summary.flakyFiles ?? 0} |`,
    `| Duration | ${(summary.durationMs / 1000).toFixed(2)}s |`,
  ]
  const failed = summary.files.filter(f => !f.passed)
  if (failed.length > 0) {
    rows.push('', '### Failed Files', '')
    for (const f of failed)
      rows.push(`- \`${f.file}\` (${Math.round(f.durationMs)}ms)`)
  }
  return `${rows.join('\n')}\n`
}

export function formatPerfettoTrace(summary: RunSummary): string {
  let tsUs = 0
  const traceEvents = summary.files.map((f, idx) => {
    const durUs = Math.max(100, Math.round(f.durationMs * 1000))
    const ev = {
      name: f.file,
      cat: f.passed ? 'test.pass' : 'test.fail',
      ph: 'X',
      ts: tsUs,
      dur: durUs,
      pid: 1,
      tid: (idx % 2) + 1,
      args: { exitCode: f.exitCode, flaky: Boolean(f.flaky) },
    }
    tsUs += durUs
    return ev
  })
  return `${JSON.stringify({ traceEvents }, null, 2)}\n`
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
  const cfg = await resolveConfig(cwd, {}, { configFile: options.configFile })
  const started = performance.now()
  const reporter = options.reporter ?? cfg.reporters?.[0] ?? 'pretty'

  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(options.tag ? { BESTING_TAGS: options.tag } : {}),
    ...(options.updateSnapshots ? { UPDATE_SNAPSHOTS: 'true', BESTING_UPDATE_SNAPSHOTS: '1' } : {}),
  }

  let patterns = options.patterns ?? []
  let activeProject: BestingProjectConfig | undefined
  if (options.project && cfg.projects) {
    activeProject = cfg.projects.find(p => p.name === options.project)
    if (!activeProject)
      throw new Error(`Unknown Besting project "${options.project}". Defined projects: ${cfg.projects.map(p => p.name).join(', ')}`)
    if (activeProject.onlyOn && !activeProject.onlyOn.includes(process.platform as 'darwin' | 'linux' | 'win32')) {
      return { passed: true, exitCode: 0, totalFiles: 0, passedFiles: 0, failedFiles: 0, flakyFiles: 0, durationMs: 0, files: [] }
    }
    if (activeProject.runner === 'zig')
      return await runZigProject(activeProject, cwd, reporter)
    if (activeProject.runner === 'typecheck') {
      const code = await runTypecheck(activeProject.cwd ? path.resolve(cwd, activeProject.cwd) : cwd)
      return {
        passed: code === 0,
        exitCode: code,
        totalFiles: 1,
        passedFiles: code === 0 ? 1 : 0,
        failedFiles: code === 0 ? 0 : 1,
        flakyFiles: 0,
        durationMs: performance.now() - started,
        files: [{ file: `${activeProject.name} (typecheck)`, passed: code === 0, exitCode: code, durationMs: performance.now() - started, stdout: '', stderr: '' }],
      }
    }
    patterns = activeProject.include
  }

  // Git-diff + static import-graph `--changed` test selection
  if (options.changed) {
    const changedFiles = await getGitChangedFiles(cwd, options.since)
    const affected = findAffectedTests(changedFiles, cwd)
    if (affected.length === 0) {
      return { passed: true, exitCode: 0, totalFiles: 0, passedFiles: 0, failedFiles: 0, flakyFiles: 0, durationMs: performance.now() - started, files: [] }
    }
    patterns = affected.map(f => path.relative(cwd, f).replaceAll('\\', '/'))
  }

  const runCache = loadRunCache(cwd)
  const retries = options.retries ?? cfg.retries ?? 0
  const detectLeaks = options.detectLeaks ?? cfg.detectLeaks ?? false
  const useIsolated = options.isolated
    ?? cfg.isolated
    ?? Boolean(options.shard || options.failedOnly || options.failedFirst || retries > 0 || detectLeaks || reporter === 'html' || reporter === 'ndjson')

  // Isolated mode: run each test file in its own Bun process with bounded workers
  if (useIsolated) {
    let discovered = discoverTestFiles(cwd, patterns)
    if (options.failedOnly) {
      const failedSet = new Set(runCache.lastFailed)
      discovered = discovered.filter(f => failedSet.has(path.relative(cwd, f).replaceAll('\\', '/')))
    }
    else if (options.failedFirst && runCache.lastFailed.length > 0) {
      const failedSet = new Set(runCache.lastFailed)
      discovered.sort((a, b) => {
        const aFail = failedSet.has(path.relative(cwd, a).replaceAll('\\', '/')) ? 0 : 1
        const bFail = failedSet.has(path.relative(cwd, b).replaceAll('\\', '/')) ? 0 : 1
        return aFail - bFail
      })
    }

    discovered = applyBalancedShard(discovered, options.shard, runCache.durations, cwd)
    const workers = Math.max(1, Math.min(options.workers ?? cfg.workers ?? 2, 2))
    const bunExtraArgs = buildBunTestArgs(options, cfg).slice(1)
    const results: FileRunSummary[] = []
    let cursor = 0
    let shouldBail = false

    const runWorker = async (): Promise<void> => {
      while (cursor < discovered.length && !shouldBail) {
        const file = discovered[cursor++]
        const rel = path.relative(cwd, file).replaceAll('\\', '/')
        const rssBefore = detectLeaks ? process.memoryUsage().rss : 0
        let attempts = 0
        let lastRes = await runIsolated(file, {
          cwd,
          mode: 'test',
          args: bunExtraArgs,
          env,
          timeoutMs: (options.timeout ?? cfg.timeout ?? 30_000) * 4,
        })
        attempts++

        while ((lastRes.code !== 0 || lastRes.timedOut) && attempts <= retries) {
          lastRes = await runIsolated(file, {
            cwd,
            mode: 'test',
            args: bunExtraArgs,
            env,
            timeoutMs: (options.timeout ?? cfg.timeout ?? 30_000) * 4,
          })
          attempts++
        }

        const rssDeltaMb = detectLeaks ? (process.memoryUsage().rss - rssBefore) / (1024 * 1024) : 0
        const leakWarning = detectLeaks && rssDeltaMb > 50
          ? `Retained RSS grew by ${rssDeltaMb.toFixed(1)} MB during ${rel}`
          : undefined

        const rawPassed = lastRes.code === 0 && !lastRes.timedOut
        const passed = rawPassed && !(options.failOnLeak && leakWarning)
        const flaky = rawPassed && attempts > 1

        results.push({
          file: rel,
          passed,
          exitCode: lastRes.code,
          durationMs: lastRes.durationMs,
          stdout: lastRes.stdout,
          stderr: lastRes.stderr,
          attempts,
          flaky,
          ...(leakWarning ? { leakWarning } : {}),
        })
        if (!passed && (options.bail || cfg.bail))
          shouldBail = true
      }
    }

    await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, discovered.length)) }, () => runWorker()))

    const failedFiles = results.filter(r => !r.passed).length
    const flakyFiles = results.filter(r => r.flaky).length
    const summary: RunSummary = {
      passed: failedFiles === 0,
      exitCode: failedFiles === 0 ? 0 : 1,
      totalFiles: results.length,
      passedFiles: results.length - failedFiles,
      failedFiles,
      flakyFiles,
      durationMs: performance.now() - started,
      files: results,
    }

    saveRunCache(cwd, summary)
    if (options.traceOut) {
      const absTrace = path.resolve(cwd, options.traceOut)
      fs.mkdirSync(path.dirname(absTrace), { recursive: true })
      fs.writeFileSync(absTrace, formatPerfettoTrace(summary), 'utf8')
    }
    emitReport(summary, reporter, options.reportPath ?? path.join(cwd, '.besting/report/index.html'))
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

function emitReport(summary: RunSummary, reporter: BestingReporter, htmlOutPath?: string): void {
  if (reporter === 'silent')
    return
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
  if (reporter === 'ndjson') {
    process.stdout.write(formatNdjsonEvents(summary))
    return
  }
  if (reporter === 'html') {
    const out = writeHtmlReport(summary, htmlOutPath ?? '.besting/report/index.html')
    summary.htmlReportPath = out
    // eslint-disable-next-line no-console
    console.log(`HTML report written to ${out}`)
    return
  }
  if (reporter === 'github-summary') {
    const md = formatGithubSummary(summary)
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, 'utf8')
      }
      catch {}
    }
    // eslint-disable-next-line no-console
    console.log(md)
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
    const flakyBadge = f.flaky ? ' \x1B[33m[FLAKY]\x1B[0m' : ''
    // eslint-disable-next-line no-console
    console.log(`${icon}${flakyBadge} ${f.file} (${f.durationMs.toFixed(0)}ms)`)
    if (f.leakWarning) {
      // eslint-disable-next-line no-console
      console.warn(`\x1B[33mWARN\x1B[0m ${f.leakWarning}`)
    }
    if (!f.passed && (f.stderr || f.stdout)) {
      // eslint-disable-next-line no-console
      console.error(f.stderr || f.stdout)
    }
  }

  if ((summary.flakyFiles ?? 0) > 0) {
    // eslint-disable-next-line no-console
    console.log(`\x1B[33mFLAKY SUMMARY:\x1B[0m ${summary.flakyFiles} file(s) failed initially and passed on retry.`)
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
