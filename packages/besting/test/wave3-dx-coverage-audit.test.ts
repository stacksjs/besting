import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { auditTestSuite, formatAuditReport, pruneOrphanSnapshots } from '../src/audit'
import { assertCoverageThresholds, assertDiffCoverage, parseLcov } from '../src/coverage'
import { generateMutants } from '../src/mutate'
import { formatGithubSummary, formatPerfettoTrace, runBesting, type RunSummary } from '../src/runner'
import { describe, expect, test } from '../src/test'

describe('Wave 3 DX & Quality Gates: Token Mutation 2.0, LCOV Diff-Coverage, Suite Audit, GitHub Summary & Perfetto Trace', () => {
  test('token-aware mutator skips string literals & comments while mutating code tokens', () => {
    const src = [
      '/* block comment with === and true */',
      'export function check(arr: number[], a: number, b: number) {',
      '  const msg = "true === false && a + b"',
      '  return arr.some(x => x === a + b)',
      '}',
    ].join('\n')

    const mutants = generateMutants('demo.ts', src)
    // Nothing from line 1 (block comment) or line 3 (string literal)
    expect(mutants.every(m => m.line === 4)).toBe(true)
    expect(mutants.some(m => m.mutator === 'ArraySomeToEvery')).toBe(true)
    expect(mutants.some(m => m.mutator === 'AddToSub')).toBe(true)
    expect(mutants.some(m => m.mutator === 'StrictEquality')).toBe(true)
  })

  test('parses LCOV, enforces global thresholds, and computes git diff-coverage', async () => {
    const lcov = [
      'SF:src/billing.ts',
      'DA:1,5',
      'DA:2,5',
      'DA:3,0',
      'DA:4,3',
      'LF:4',
      'LH:3',
      'FNF:2',
      'FNH:2',
      'BRF:2',
      'BRH:2',
      'end_of_record',
    ].join('\n')

    const totals = parseLcov(lcov)
    expect(totals.linesPct).toBe(75)
    assertCoverageThresholds(totals, { lines: 70, functions: 100, branches: 100 })
    expect(() => assertCoverageThresholds(totals, { lines: 80 })).toThrow(/lines: 75% < 80%/)

    const fakeDiff = [
      '+++ b/src/billing.ts',
      '@@ -1,0 +1,2 @@',
      '+const x = 1',
      '+const y = 2',
    ].join('\n')
    const diffOk = await assertDiffCoverage(lcov, 100, { diffText: fakeDiff })
    expect(diffOk.pct).toBe(100)

    const diffUncovered = [
      '+++ b/src/billing.ts',
      '@@ -3,0 +3,1 @@',
      '+const dead = 3',
    ].join('\n')
    await expect(assertDiffCoverage(lcov, 80, { diffText: diffUncovered })).rejects.toThrow(/Diff coverage 0%/)
  })

  test('audits test suite for .only/.skip/.todo, zero-assertion tests, duplicate titles & orphan snapshots', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-audit-'))
    try {
      fs.mkdirSync(path.join(tmp, 'test/__snapshots__'), { recursive: true })
      fs.writeFileSync(path.join(tmp, 'test/sample.test.ts'), [
        'import { expect, test } from "besting"',
        'test("good test", () => { expect(1).toBe(1) })',
        'test("good test", () => { expect(2).toBe(2) })',
        'test("empty test", () => { const a = 1 + 1; console.log(a) })',
        'test.skip("skipped", () => {})',
        'test.todo("later")',
        '// references valid-snap',
      ].join('\n'))
      fs.writeFileSync(path.join(tmp, 'test/__snapshots__/valid-snap.html'), '<p>ok</p>')
      fs.writeFileSync(path.join(tmp, 'test/__snapshots__/dead-orphan.html'), '<p>old</p>')

      const report = auditTestSuite(tmp)
      expect(report.scannedFiles).toBe(1)
      expect(report.skippedMarkers).toHaveLength(1)
      expect(report.todoMarkers).toHaveLength(1)
      expect(report.duplicateTitles).toHaveLength(1)
      expect(report.zeroAssertionTests).toHaveLength(1)
      expect(report.orphanSnapshots).toEqual(['test/__snapshots__/dead-orphan.html'])
      expect(formatAuditReport(report)).toContain('Orphan snapshots:     1')

      const pruned = pruneOrphanSnapshots(tmp)
      expect(pruned).toEqual(['test/__snapshots__/dead-orphan.html'])
      expect(fs.existsSync(path.join(tmp, 'test/__snapshots__/dead-orphan.html'))).toBe(false)
      expect(fs.existsSync(path.join(tmp, 'test/__snapshots__/valid-snap.html'))).toBe(true)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('generates GitHub step summaries and Chrome/Perfetto trace JSON', async () => {
    const summary: RunSummary = {
      passed: true,
      exitCode: 0,
      totalFiles: 2,
      passedFiles: 2,
      failedFiles: 0,
      flakyFiles: 0,
      durationMs: 250,
      files: [
        { file: 'a.test.ts', passed: true, exitCode: 0, durationMs: 100, stdout: '', stderr: '' },
        { file: 'b.test.ts', passed: true, exitCode: 0, durationMs: 150, stdout: '', stderr: '' },
      ],
    }

    const md = formatGithubSummary(summary)
    expect(md).toContain('Besting Test Summary — PASSED')
    expect(md).toContain('| Passed | 2 |')

    const trace = JSON.parse(formatPerfettoTrace(summary)) as { traceEvents: Array<{ name: string, ph: string }> }
    expect(trace.traceEvents).toHaveLength(2)
    expect(trace.traceEvents[0].ph).toBe('X')

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-trace-'))
    try {
      fs.writeFileSync(path.join(tmp, 'ok.test.ts'), 'import { expect, test } from "bun:test"\ntest("ok", () => expect(1).toBe(1))\n')
      await runBesting({ cwd: tmp, isolated: true, traceOut: '.besting/trace.json', reporter: 'json' })
      expect(fs.existsSync(path.join(tmp, '.besting/trace.json'))).toBe(true)
    }
    finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
