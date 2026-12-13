import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { resolveConfig, validateConfig } from '../src/config'
import { buildImportGraph, findAffectedTests } from '../src/graph'
import { formatNdjsonEvents, generateHtmlReport, startUiServer, writeHtmlReport } from '../src/html-report'
import { formatMutationReport, generateMutants, runMutationTesting } from '../src/mutate'
import { applyBalancedShard, loadRunCache, runBesting, type RunSummary } from '../src/runner'
import { describe, expect, test } from '../src/test'

describe('Wave 2 Runner & DX: Import Graph, Mutation Testing, Balanced Sharding, HTML/NDJSON & Live UI', () => {
  test('builds static reverse import graph and finds transitively affected tests', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-graph-'))
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true })
      fs.mkdirSync(path.join(tmp, 'test'), { recursive: true })

      fs.writeFileSync(path.join(tmp, 'src/math.ts'), 'export const add = (a: number, b: number) => a + b\n')
      fs.writeFileSync(path.join(tmp, 'src/calc.ts'), 'import { add } from "./math"\nexport const doubleAdd = (a: number, b: number) => add(a, b) * 2\n')
      fs.writeFileSync(path.join(tmp, 'src/unrelated.ts'), 'export const ok = true\n')
      fs.writeFileSync(path.join(tmp, 'test/calc.test.ts'), 'import { doubleAdd } from "../src/calc"\nconsole.log(doubleAdd(1, 2))\n')
      fs.writeFileSync(path.join(tmp, 'test/other.test.ts'), 'import { ok } from "../src/unrelated"\nconsole.log(ok)\n')

      const graph = buildImportGraph(tmp)
      const affected = findAffectedTests([path.join(tmp, 'src/math.ts')], graph)

      expect(affected).toEqual([path.join(tmp, 'test/calc.test.ts')])
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('runs built-in mutation testing, scores killed/survived mutants, and restores source', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-mutate-'))
    try {
      const srcFile = path.join(tmp, 'guard.ts')
      const testFile = path.join(tmp, 'guard.test.ts')
      const original = [
        'export function isAdult(age: number): boolean {',
        '  return age >= 18 && age <= 120',
        '}',
        '',
      ].join('\n')
      fs.writeFileSync(srcFile, original)
      fs.writeFileSync(testFile, [
        'import { expect, test } from "bun:test"',
        'import { isAdult } from "./guard"',
        'test("adult check", () => {',
        '  expect(isAdult(18)).toBe(true)',
        '  expect(isAdult(17)).toBe(false)',
        '  expect(isAdult(120)).toBe(true)',
        '  expect(isAdult(121)).toBe(false)',
        '})',
        '',
      ].join('\n'))

      const generated = generateMutants(srcFile)
      expect(generated.length).toBeGreaterThanOrEqual(3)

      const summary = await runMutationTesting({
        cwd: tmp,
        files: [srcFile],
        testFiles: [testFile],
        minScore: 90,
      })

      expect(summary.passed).toBe(true)
      expect(summary.score).toBe(100)
      expect(fs.readFileSync(srcFile, 'utf8')).toBe(original)
      expect(formatMutationReport(summary, tmp)).toContain('100.0%')
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('balances shards by historical duration and validates config errors', async () => {
    const files = ['heavy.test.ts', 'mid1.test.ts', 'mid2.test.ts', 'light.test.ts']
    const durations = {
      'heavy.test.ts': 1000,
      'mid1.test.ts': 500,
      'mid2.test.ts': 450,
      'light.test.ts': 100,
    }
    const shard1 = applyBalancedShard(files, '1/2', durations, '.')
    const shard2 = applyBalancedShard(files, '2/2', durations, '.')
    expect([...shard1, ...shard2].sort()).toEqual([...files].sort())
    // heavy (1000) + light (100) vs mid1 (500) + mid2 (450)
    expect(shard1).toContain('heavy.test.ts')
    expect(shard2).toContain('mid1.test.ts')
    expect(shard2).toContain('mid2.test.ts')

    expect(validateConfig({ timeout: -5, workers: 0, reporters: ['bogus' as any] })).toHaveLength(3)
    await expect(resolveConfig(process.cwd(), { timeout: -1 })).rejects.toThrow(/Invalid besting configuration/)
  })

  test('generates self-contained HTML report, NDJSON events, cache, and live UI server', async () => {
    const sampleSummary: RunSummary = {
      passed: false,
      exitCode: 1,
      totalFiles: 2,
      passedFiles: 1,
      failedFiles: 1,
      flakyFiles: 1,
      durationMs: 420,
      files: [
        { file: 'a.test.ts', passed: true, exitCode: 0, durationMs: 120, stdout: 'ok', stderr: '', flaky: true },
        { file: 'b.test.ts', passed: false, exitCode: 1, durationMs: 300, stdout: '', stderr: 'Assertion failed' },
      ],
    }

    const html = generateHtmlReport(sampleSummary, { title: 'Demo Suite' })
    expect(html).toContain('Demo Suite')
    expect(html).toContain('a.test.ts')
    expect(html).not.toContain('https://cdn.')

    const ndjson = formatNdjsonEvents(sampleSummary).trim().split('\n').map(l => JSON.parse(l))
    expect(ndjson[0].type).toBe('run:start')
    expect(ndjson[ndjson.length - 1].type).toBe('run:end')
    expect(ndjson[ndjson.length - 1].flakyFiles).toBe(1)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-html-'))
    try {
      const reportFile = writeHtmlReport(sampleSummary, path.join(tmp, 'report/index.html'))
      expect(fs.existsSync(reportFile)).toBe(true)

      fs.writeFileSync(path.join(tmp, 'sample.test.ts'), 'import { expect, test } from "bun:test"\ntest("ok", () => expect(1).toBe(1))\n')
      const runRes = await runBesting({
        cwd: tmp,
        isolated: true,
        reporter: 'html',
        reportPath: path.join(tmp, '.besting/report/index.html'),
      })
      expect(runRes.passed).toBe(true)
      expect(fs.existsSync(path.join(tmp, '.besting/report/index.html'))).toBe(true)
      const cache = loadRunCache(tmp)
      expect(cache.durations['sample.test.ts']).toBeGreaterThanOrEqual(0)

      await using ui = startUiServer({
        runTests: async () => runRes,
      })
      const pageRes = await fetch(ui.url)
      expect(pageRes.status).toBe(200)
      expect(await pageRes.text()).toContain('Besting Live Test Runner UI')

      const apiRun = await fetch(`${ui.url}/api/run`, { method: 'POST', body: '{}' })
      expect((await apiRun.json() as RunSummary).passed).toBe(true)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
