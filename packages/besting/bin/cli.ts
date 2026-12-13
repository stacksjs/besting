#!/usr/bin/env bun
/* eslint-disable no-console */
import type { BestingReporter } from '../src/types'
import process from 'node:process'
import { CLI } from '@stacksjs/clapp'
import { version } from '../package.json'
import { auditTestSuite, formatAuditReport, pruneOrphanSnapshots } from '../src/audit'
import { findChrome, findFirefox } from '../src/browser'
import { downloadChromeForTesting } from '../src/chrome'
import { assertCoverageThresholds, assertDiffCoverage, parseLcov } from '../src/coverage'
import { getGitChangedFiles } from '../src/graph'
import { startUiServer } from '../src/html-report'
import { startMcpStdioServer } from '../src/mcp'
import { formatMutationReport, runMutationTesting } from '../src/mutate'
import { runBesting, runDoctor, runInit, runTypecheck } from '../src/runner'
import { runStressCommand } from '../src/stress'

const cli = new CLI('besting')

interface TestCliOptions {
  config?: string
  filter?: string
  tag?: string
  project?: string
  watch?: boolean
  isolated?: boolean
  workers?: string | number
  shard?: string
  bail?: boolean
  coverage?: boolean
  updateSnapshots?: boolean
  randomize?: boolean
  seed?: string | number
  repeat?: string | number
  retries?: string | number
  timeout?: string | number
  reporter?: BestingReporter
  reportPath?: string
  traceOut?: string
  changed?: boolean
  since?: string
  failed?: boolean
  failedFirst?: boolean
  detectLeaks?: boolean
  failOnLeak?: boolean
  verbose?: boolean
}

function attachTestOptions(cmd: ReturnType<CLI['command']>): ReturnType<CLI['command']> {
  return cmd
    .option('-c, --config <file>', 'Explicit path to besting.config.ts')
    .option('-t, --filter <pattern>', 'Filter tests by name pattern')
    .option('--tag <tags>', 'Run only tests matching comma-separated tags')
    .option('--project <name>', 'Run a named project from besting.config.ts')
    .option('-w, --watch', 'Watch files and re-run on change')
    .option('--isolated', 'Run each test file in its own isolated Bun process')
    .option('--workers <n>', 'Maximum parallel isolated workers (default: 2)')
    .option('--shard <index/total>', 'Run a duration-balanced shard of test files (e.g. 1/4)')
    .option('--changed', 'Run only test files affected by git-changed files (import graph)')
    .option('--since <ref>', 'Git base ref for --changed (e.g. origin/main)')
    .option('--failed', 'Re-run only test files that failed in the previous run')
    .option('--failed-first', 'Run previously failing test files first')
    .option('--retries <n>', 'Retry failing test files up to N times and track flakes')
    .option('--detect-leaks', 'Monitor RSS growth / handle leaks per test file')
    .option('--fail-on-leak', 'Fail test files that trigger a leak warning')
    .option('--bail', 'Stop after the first failing test')
    .option('--coverage', 'Collect code coverage')
    .option('-u, --update-snapshots', 'Update HTML, JSON, and visual snapshots')
    .option('--randomize', 'Randomize test execution order')
    .option('--seed <n>', 'Deterministic seed for --randomize')
    .option('--repeat <n>', 'Repeat each test N times for flake detection')
    .option('--timeout <ms>', 'Per-test timeout in milliseconds')
    .option('--reporter <type>', 'Reporter: pretty | json | junit | html | ndjson | github-actions | github-summary')
    .option('--report-path <file>', 'Output path for --reporter html')
    .option('--trace-out <file>', 'Write Chrome/Perfetto trace JSON to file')
    .option('--verbose', 'Enable verbose logging')
}

async function handleRunTests(patterns: string[], options: TestCliOptions): Promise<void> {
  const summary = await runBesting({
    configFile: options.config,
    patterns: Array.isArray(patterns) ? patterns.filter(Boolean) : [],
    filter: options.filter,
    tag: options.tag,
    project: options.project,
    watch: Boolean(options.watch),
    isolated: options.isolated !== undefined ? Boolean(options.isolated) : undefined,
    workers: options.workers !== undefined ? Number(options.workers) : undefined,
    shard: options.shard,
    changed: Boolean(options.changed),
    since: options.since,
    failedOnly: Boolean(options.failed),
    failedFirst: Boolean(options.failedFirst),
    retries: options.retries !== undefined ? Number(options.retries) : undefined,
    detectLeaks: Boolean(options.detectLeaks),
    failOnLeak: Boolean(options.failOnLeak),
    bail: Boolean(options.bail),
    coverage: Boolean(options.coverage),
    updateSnapshots: Boolean(options.updateSnapshots),
    randomize: Boolean(options.randomize),
    seed: options.seed !== undefined ? Number(options.seed) : undefined,
    repeat: options.repeat !== undefined ? Number(options.repeat) : undefined,
    timeout: options.timeout !== undefined ? Number(options.timeout) : undefined,
    reporter: options.reporter,
    reportPath: options.reportPath,
    traceOut: options.traceOut,
    verbose: Boolean(options.verbose),
  })

  if (!summary.passed)
    process.exit(summary.exitCode || 1)
}

attachTestOptions(cli.command('[...patterns]', 'Run tests (default command)'))
  .action(async (patterns: string[], options: TestCliOptions) => {
    await handleRunTests(patterns, options)
  })

attachTestOptions(cli.command('test [...patterns]', 'Run the test suite'))
  .example('besting test --isolated --workers 2')
  .example('besting test --tag api --reporter junit')
  .action(async (patterns: string[], options: TestCliOptions) => {
    await handleRunTests(patterns, options)
  })

cli
  .command('types', 'Run TypeScript compile-time type tests (`expectTypeOf`)')
  .action(async () => {
    const code = await runTypecheck()
    if (code !== 0)
      process.exit(code)
  })

cli
  .command('stress <url>', 'Run an HTTP load/stress test against a URL')
  .option('--duration <seconds>', 'Duration in seconds (default: 5)')
  .option('--concurrency <n>', 'Concurrent connections (default: 1)')
  .action(async (url: string, options: { duration?: string, concurrency?: string }) => {
    const args = [url]
    if (options.duration)
      args.push('--duration', String(options.duration))
    if (options.concurrency)
      args.push('--concurrency', String(options.concurrency))
    await runStressCommand(args)
  })

cli
  .command('doctor', 'Inspect local environment for Bun, browsers, STX, Craft, and Stacks')
  .option('--json', 'Output diagnostics as JSON')
  .action((options: { json?: boolean }) => {
    const report = runDoctor()
    if (options.json) {
      console.log(JSON.stringify(report, null, 2))
      return
    }
    console.log(`Besting Doctor v${version}`)
    console.log(`  Bun:       v${report.bun} (${report.platform}/${report.arch})`)
    console.log(`  Chrome:    ${report.chrome ?? 'not found (VirtualPage still works)'}`)
    console.log(`  Firefox:   ${report.firefox ?? 'not found'}`)
    console.log(`  Config:    ${report.hasConfig ? 'found' : 'none (run "besting init")'}`)
    console.log(`  Detected:  ${[report.hasStx && 'STX', report.hasCraft && 'Craft', report.hasStacks && 'Stacks'].filter(Boolean).join(', ') || 'JS/TS'}`)
  })

cli
  .command('init', 'Create a besting.config.ts file for this project')
  .action(() => {
    const res = runInit()
    console.log(res.created ? `Created ${res.configPath}` : `Config already exists at ${res.configPath}`)
  })

cli
  .command('mutate [...files]', 'Run built-in mutation testing against source files')
  .option('--changed', 'Mutate git-changed source files automatically')
  .option('--since <ref>', 'Git base ref for --changed')
  .option('--min-score <pct>', 'Fail if mutation score falls below percentage (default: 0)')
  .option('--max-mutants <n>', 'Maximum mutants per file (default: 40)')
  .action(async (files: string[], options: { changed?: boolean, since?: string, minScore?: string, maxMutants?: string }) => {
    let targets = Array.isArray(files) ? files.filter(Boolean) : []
    if (options.changed || targets.length === 0) {
      const changed = await getGitChangedFiles(process.cwd(), options.since)
      targets = changed.filter(f => /\.[cm]?[jt]sx?$/.test(f) && !/\.(?:test|spec)\./.test(f))
    }
    if (targets.length === 0) {
      console.log('No source files to mutate.')
      return
    }
    const summary = await runMutationTesting({
      files: targets,
      minScore: options.minScore ? Number(options.minScore) : 0,
      maxMutantsPerFile: options.maxMutants ? Number(options.maxMutants) : 40,
    })
    console.log(formatMutationReport(summary))
    if (!summary.passed)
      process.exit(1)
  })

cli
  .command('ui', 'Start Besting live interactive web test runner UI')
  .option('--port <n>', 'Port to serve UI on (default: 51204)')
  .action(async (options: { port?: string }) => {
    const server = startUiServer({
      port: options.port ? Number(options.port) : 51204,
      runTests: async (patterns?: string[]) => runBesting({ patterns, isolated: true, reporter: 'pretty' }),
    })
    console.log(`Besting Live UI running at ${server.url}`)
    await new Promise(() => {})
  })

cli
  .command('setup-browser', 'Verify or auto-download Chromium/Chrome for Testing for CDP testing')
  .option('--download', 'Download Chrome for Testing into ~/.besting/browsers')
  .action(async (options: { download?: boolean }) => {
    if (options.download) {
      console.log('Downloading Chrome for Testing...')
      const res = await downloadChromeForTesting()
      console.log(`Chrome for Testing v${res.version} ready at ${res.executablePath}`)
      return
    }
    const chrome = findChrome()
    const firefox = findFirefox()
    if (chrome) {
      console.log(`Chrome/Chromium ready: ${chrome}`)
      return
    }
    if (firefox) {
      console.log(`Firefox ready: ${firefox}`)
      return
    }
    console.log('No system Chrome/Chromium or Firefox found.')
    console.log('Run `besting setup-browser --download` to install Chrome for Testing, or use VirtualPage (zero browser download needed).')
    process.exit(1)
  })

cli
  .command('audit', 'Audit test suite for zero-assertion tests, .only/.skip/.todo, duplicates & orphan snapshots')
  .option('--json', 'Output audit report as JSON')
  .action((options: { json?: boolean }) => {
    const report = auditTestSuite()
    if (options.json)
      console.log(JSON.stringify(report, null, 2))
    else
      console.log(formatAuditReport(report))
  })

cli
  .command('snapshots', 'Inspect or prune orphaned snapshot files')
  .option('--prune', 'Delete orphaned snapshot files')
  .option('--dry-run', 'Show orphaned snapshots without deleting')
  .action((options: { prune?: boolean, dryRun?: boolean }) => {
    const orphans = pruneOrphanSnapshots(process.cwd(), !options.prune || Boolean(options.dryRun))
    if (orphans.length === 0) {
      console.log('No orphaned snapshots found.')
      return
    }
    const action = options.prune && !options.dryRun ? 'Deleted' : 'Found'
    console.log(`${action} ${orphans.length} orphaned snapshot(s):`)
    for (const o of orphans)
      console.log(`  - ${o}`)
  })

cli
  .command('coverage', 'Enforce LCOV coverage thresholds and git diff-coverage')
  .option('--lcov <file>', 'Path to lcov.info (default: coverage/lcov.info)')
  .option('--min-lines <pct>', 'Minimum global line coverage percentage')
  .option('--diff-coverage <pct>', 'Minimum coverage percentage on git-changed lines')
  .option('--since <ref>', 'Git base ref for --diff-coverage')
  .action(async (options: { lcov?: string, minLines?: string, diffCoverage?: string, since?: string }) => {
    const lcovFile = options.lcov ?? 'coverage/lcov.info'
    if (options.minLines) {
      const fsMod = await import('node:fs')
      const totals = parseLcov(fsMod.readFileSync(lcovFile, 'utf8'))
      assertCoverageThresholds(totals, { lines: Number(options.minLines) })
      console.log(`Global line coverage passed: ${totals.linesPct}% >= ${options.minLines}%`)
    }
    if (options.diffCoverage) {
      const diffRes = await assertDiffCoverage(lcovFile, Number(options.diffCoverage), { since: options.since })
      console.log(`Diff coverage passed: ${diffRes.pct}% (${diffRes.coveredLines}/${diffRes.changedExecutableLines})`)
    }
  })

cli
  .command('mcp', 'Start Besting local MCP stdio server for AI coding agents')
  .action(async () => {
    await startMcpStdioServer()
  })

cli.command('version', 'Show the version of Besting').action(() => {
  console.log(version)
})

cli.version(version)
cli.help()
cli.parse()
