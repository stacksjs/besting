#!/usr/bin/env bun
/* eslint-disable no-console */
import type { BestingReporter } from '../src/types'
import process from 'node:process'
import { CLI } from '@stacksjs/clapp'
import { version } from '../package.json'
import { findChrome, findFirefox } from '../src/browser'
import { runBesting, runDoctor, runInit, runTypecheck } from '../src/runner'
import { runStressCommand } from '../src/stress'

const cli = new CLI('besting')

interface TestCliOptions {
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
  timeout?: string | number
  reporter?: BestingReporter
  verbose?: boolean
}

function attachTestOptions(cmd: ReturnType<CLI['command']>): ReturnType<CLI['command']> {
  return cmd
    .option('-t, --filter <pattern>', 'Filter tests by name pattern')
    .option('--tag <tags>', 'Run only tests matching comma-separated tags')
    .option('--project <name>', 'Run a named project from besting.config.ts')
    .option('-w, --watch', 'Watch files and re-run on change')
    .option('--isolated', 'Run each test file in its own isolated Bun process')
    .option('--workers <n>', 'Maximum parallel isolated workers (default: 2)')
    .option('--shard <index/total>', 'Run a shard of test files (e.g. 1/4)')
    .option('--bail', 'Stop after the first failing test')
    .option('--coverage', 'Collect code coverage')
    .option('-u, --update-snapshots', 'Update HTML, JSON, and visual snapshots')
    .option('--randomize', 'Randomize test execution order')
    .option('--seed <n>', 'Deterministic seed for --randomize')
    .option('--repeat <n>', 'Repeat each test N times for flake detection')
    .option('--timeout <ms>', 'Per-test timeout in milliseconds')
    .option('--reporter <type>', 'Reporter: pretty | json | junit | github-actions')
    .option('--verbose', 'Enable verbose logging')
}

async function handleRunTests(patterns: string[], options: TestCliOptions): Promise<void> {
  const summary = await runBesting({
    patterns: Array.isArray(patterns) ? patterns.filter(Boolean) : [],
    filter: options.filter,
    tag: options.tag,
    project: options.project,
    watch: Boolean(options.watch),
    isolated: Boolean(options.isolated),
    workers: options.workers !== undefined ? Number(options.workers) : undefined,
    shard: options.shard,
    bail: Boolean(options.bail),
    coverage: Boolean(options.coverage),
    updateSnapshots: Boolean(options.updateSnapshots),
    randomize: Boolean(options.randomize),
    seed: options.seed !== undefined ? Number(options.seed) : undefined,
    repeat: options.repeat !== undefined ? Number(options.repeat) : undefined,
    timeout: options.timeout !== undefined ? Number(options.timeout) : undefined,
    reporter: options.reporter,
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
  .command('setup-browser', 'Verify installed Chromium/Firefox browser binaries for CDP testing')
  .action(() => {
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
    console.log('Install Chrome or set BESTING_CHROME_PATH=/path/to/chrome, or use VirtualPage (zero browser download needed).')
    process.exit(1)
  })

cli.command('version', 'Show the version of Besting').action(() => {
  console.log(version)
})

cli.version(version)
cli.help()
cli.parse()
