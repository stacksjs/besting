/**
 * LCOV Coverage Parser, Threshold Enforcer & Git Diff-Coverage (`besting/coverage`)
 *
 * Parses standard `lcov.info` files, enforces global lines/functions/branches
 * budgets, and calculates coverage strictly across added/modified lines in a
 * `git diff` so pull requests cannot silently regress coverage.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { command } from './command'

export interface FileCoverageRecord {
  file: string
  lines: Map<number, number>
  linesFound: number
  linesHit: number
  functionsFound: number
  functionsHit: number
  branchesFound: number
  branchesHit: number
}

export interface CoverageTotals {
  linesPct: number
  functionsPct: number
  branchesPct: number
  linesFound: number
  linesHit: number
  functionsFound: number
  functionsHit: number
  branchesFound: number
  branchesHit: number
  files: FileCoverageRecord[]
}

export interface CoverageThresholds {
  lines?: number
  functions?: number
  branches?: number
}

function pct(hit: number, found: number): number {
  if (found <= 0)
    return 100
  return Math.round((hit / found) * 10000) / 100
}

/**
 * Parse an LCOV report string into structured per-file and aggregate metrics.
 */
export function parseLcov(lcovText: string): CoverageTotals {
  const files: FileCoverageRecord[] = []
  let current: FileCoverageRecord | null = null

  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line)
      continue
    if (line.startsWith('SF:')) {
      current = {
        file: line.slice(3).trim(),
        lines: new Map(),
        linesFound: 0,
        linesHit: 0,
        functionsFound: 0,
        functionsHit: 0,
        branchesFound: 0,
        branchesHit: 0,
      }
    }
    else if (line === 'end_of_record' && current) {
      if (current.linesFound === 0 && current.lines.size > 0) {
        current.linesFound = current.lines.size
        current.linesHit = Array.from(current.lines.values()).filter(c => c > 0).length
      }
      files.push(current)
      current = null
    }
    else if (current) {
      if (line.startsWith('DA:')) {
        const [ln, hits] = line.slice(3).split(',').map(n => Number.parseInt(n, 10))
        if (Number.isFinite(ln) && Number.isFinite(hits))
          current.lines.set(ln, (current.lines.get(ln) ?? 0) + hits)
      }
      else if (line.startsWith('LF:')) {
        current.linesFound = Number.parseInt(line.slice(3), 10) || 0
      }
      else if (line.startsWith('LH:')) {
        current.linesHit = Number.parseInt(line.slice(3), 10) || 0
      }
      else if (line.startsWith('FNF:')) {
        current.functionsFound = Number.parseInt(line.slice(4), 10) || 0
      }
      else if (line.startsWith('FNH:')) {
        current.functionsHit = Number.parseInt(line.slice(4), 10) || 0
      }
      else if (line.startsWith('BRF:')) {
        current.branchesFound = Number.parseInt(line.slice(4), 10) || 0
      }
      else if (line.startsWith('BRH:')) {
        current.branchesHit = Number.parseInt(line.slice(4), 10) || 0
      }
    }
  }

  const linesFound = files.reduce((s, f) => s + f.linesFound, 0)
  const linesHit = files.reduce((s, f) => s + f.linesHit, 0)
  const functionsFound = files.reduce((s, f) => s + f.functionsFound, 0)
  const functionsHit = files.reduce((s, f) => s + f.functionsHit, 0)
  const branchesFound = files.reduce((s, f) => s + f.branchesFound, 0)
  const branchesHit = files.reduce((s, f) => s + f.branchesHit, 0)

  return {
    linesPct: pct(linesHit, linesFound),
    functionsPct: pct(functionsHit, functionsFound),
    branchesPct: pct(branchesHit, branchesFound),
    linesFound,
    linesHit,
    functionsFound,
    functionsHit,
    branchesFound,
    branchesHit,
    files,
  }
}

export function assertCoverageThresholds(totals: CoverageTotals, thresholds: CoverageThresholds): CoverageTotals {
  const failures: string[] = []
  if (thresholds.lines !== undefined && totals.linesPct < thresholds.lines)
    failures.push(`lines: ${totals.linesPct}% < ${thresholds.lines}%`)
  if (thresholds.functions !== undefined && totals.functionsPct < thresholds.functions)
    failures.push(`functions: ${totals.functionsPct}% < ${thresholds.functions}%`)
  if (thresholds.branches !== undefined && totals.branchesPct < thresholds.branches)
    failures.push(`branches: ${totals.branchesPct}% < ${thresholds.branches}%`)

  if (failures.length > 0)
    throw new Error(`Coverage threshold check failed:\n  - ${failures.join('\n  - ')}`)

  return totals
}

/**
 * Parse a unified `git diff -U0` into a map of relative file path -> Set of added/modified line numbers.
 */
export function parseGitDiffAddedLines(diffText: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>()
  let currentFile: string | null = null

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim()
      if (!result.has(currentFile))
        result.set(currentFile, new Set())
    }
    else if (line.startsWith('@@ ') && currentFile) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line)
      if (!m)
        continue
      const start = Number.parseInt(m[1], 10)
      const count = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1
      const set = result.get(currentFile)!
      for (let ln = start; ln < start + count; ln++)
        set.add(ln)
    }
  }

  return result
}

export interface DiffCoverageResult {
  changedExecutableLines: number
  coveredLines: number
  pct: number
  uncovered: Array<{ file: string, line: number }>
}

export function computeDiffCoverage(
  totals: CoverageTotals,
  changedLines: Map<string, Set<number>>,
  cwd: string = process.cwd(),
): DiffCoverageResult {
  const absCwd = path.resolve(cwd)
  let changedExecutableLines = 0
  let coveredLines = 0
  const uncovered: Array<{ file: string, line: number }> = []

  for (const record of totals.files) {
    const rel = path.isAbsolute(record.file)
      ? path.relative(absCwd, record.file).replaceAll('\\', '/')
      : record.file.replaceAll('\\', '/').replace(/^\.\//, '')
    const touched = changedLines.get(rel)
    if (!touched)
      continue
    for (const ln of touched) {
      if (!record.lines.has(ln))
        continue
      changedExecutableLines++
      if ((record.lines.get(ln) ?? 0) > 0)
        coveredLines++
      else
        uncovered.push({ file: rel, line: ln })
    }
  }

  return {
    changedExecutableLines,
    coveredLines,
    pct: pct(coveredLines, changedExecutableLines),
    uncovered,
  }
}

export async function assertDiffCoverage(
  lcovPathOrText: string,
  minPct: number,
  options: { cwd?: string, since?: string, diffText?: string } = {},
): Promise<DiffCoverageResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const lcovText = fs.existsSync(path.resolve(cwd, lcovPathOrText))
    ? fs.readFileSync(path.resolve(cwd, lcovPathOrText), 'utf8')
    : lcovPathOrText
  const totals = parseLcov(lcovText)

  let diffText = options.diffText ?? ''
  if (!diffText) {
    const args = options.since ? ['diff', '-U0', `${options.since}...HEAD`] : ['diff', '-U0', 'HEAD']
    const res = await command('git', args).in(cwd).run()
    diffText = res.stdout
  }

  const changedLines = parseGitDiffAddedLines(diffText)
  const report = computeDiffCoverage(totals, changedLines, cwd)
  if (report.pct < minPct) {
    const sample = report.uncovered.slice(0, 10).map(u => `${u.file}:${u.line}`).join(', ')
    throw new Error(`Diff coverage ${report.pct}% (${report.coveredLines}/${report.changedExecutableLines}) is below minimum ${minPct}%.\nUncovered changed lines: ${sample}`)
  }
  return report
}
