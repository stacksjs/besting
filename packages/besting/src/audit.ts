/**
 * Test Suite Health Auditor & Orphan Snapshot Pruner (`besting/audit`)
 *
 * Scans test files and `.besting/cache.json` to flag zero-assertion tests,
 * leftover `.only`/`.skip`/`.todo` markers, duplicate test names, slowest/flaky
 * files, and unreferenced snapshot artifacts.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { loadRunCache } from './runner'

export interface SuiteAuditReport {
  scannedFiles: number
  totalTests: number
  onlyMarkers: Array<{ file: string, line: number }>
  skippedMarkers: Array<{ file: string, line: number }>
  todoMarkers: Array<{ file: string, line: number }>
  zeroAssertionTests: Array<{ file: string, title: string, line: number }>
  duplicateTitles: Array<{ file: string, title: string }>
  slowestFiles: Array<{ file: string, durationMs: number }>
  flakyFiles: Array<{ file: string, flakeCount: number }>
  orphanSnapshots: string[]
}

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

function walkFiles(dir: string, predicate: (name: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir))
    return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist')
      continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      walkFiles(full, predicate, out)
    else if (predicate(entry.name))
      out.push(full)
  }
  return out
}

/**
 * Find snapshot files inside `__snapshots__` directories that are no longer
 * referenced by any test file in `cwd`.
 */
export function findOrphanSnapshots(cwd: string = process.cwd()): string[] {
  const absRoot = path.resolve(cwd)
  const testFiles = walkFiles(absRoot, n => TEST_FILE_RE.test(n))
  const combinedTestSource = testFiles.map(f => fs.readFileSync(f, 'utf8')).join('\n')

  const snapDirs: string[] = []
  const findSnapDirs = (dir: string): void => {
    if (!fs.existsSync(dir))
      return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist')
        continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__snapshots__')
          snapDirs.push(full)
        else
          findSnapDirs(full)
      }
    }
  }
  findSnapDirs(absRoot)

  const orphans: string[] = []
  for (const sdir of snapDirs) {
    for (const file of walkFiles(sdir, () => true)) {
      const base = path.basename(file)
      const stem = base.replace(/\.(?:snap|html|json|png|diff\.png|txt)$/i, '')
      if (!combinedTestSource.includes(stem) && !combinedTestSource.includes(base))
        orphans.push(path.relative(absRoot, file).replaceAll('\\', '/'))
    }
  }

  return orphans.sort()
}

export function pruneOrphanSnapshots(cwd: string = process.cwd(), dryRun: boolean = false): string[] {
  const absRoot = path.resolve(cwd)
  const orphans = findOrphanSnapshots(absRoot)
  if (!dryRun) {
    for (const rel of orphans) {
      try {
        fs.unlinkSync(path.join(absRoot, rel))
      }
      catch {}
    }
  }
  return orphans
}

/**
 * Audit test files for quality hazards, slowness, flakiness, and orphan snapshots.
 */
export function auditTestSuite(cwd: string = process.cwd()): SuiteAuditReport {
  const absRoot = path.resolve(cwd)
  const testFiles = walkFiles(absRoot, n => TEST_FILE_RE.test(n)).sort()

  const onlyMarkers: Array<{ file: string, line: number }> = []
  const skippedMarkers: Array<{ file: string, line: number }> = []
  const todoMarkers: Array<{ file: string, line: number }> = []
  const zeroAssertionTests: Array<{ file: string, title: string, line: number }> = []
  const duplicateTitles: Array<{ file: string, title: string }> = []
  let totalTests = 0

  for (const file of testFiles) {
    const rel = path.relative(absRoot, file).replaceAll('\\', '/')
    const content = fs.readFileSync(file, 'utf8')
    const lines = content.split(/\r?\n/)
    const seenTitles = new Set<string>()

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/\b(?:test|it|describe)\.only\s*\(/.test(line))
        onlyMarkers.push({ file: rel, line: i + 1 })
      if (/\b(?:test|it|describe)\.skip\s*\(/.test(line))
        skippedMarkers.push({ file: rel, line: i + 1 })
      if (/\b(?:test|it)\.todo\s*\(/.test(line))
        todoMarkers.push({ file: rel, line: i + 1 })

      const testMatch = /\b(?:test|it)\s*\(\s*(['"`])([^'"`]+)\1/.exec(line)
      if (testMatch) {
        totalTests++
        const title = testMatch[2]
        if (seenTitles.has(title))
          duplicateTitles.push({ file: rel, title })
        seenTitles.add(title)

        // Inspect body slice until next test/it or EOF to detect zero-assertion tests
        let bodySlice = line
        for (let j = i + 1; j < Math.min(lines.length, i + 80); j++) {
          if (/^\s*(?:test|it|describe)\s*(?:\.\w+)?\s*\(/.test(lines[j]))
            break
          bodySlice += `\n${lines[j]}`
        }
        if (!/\b(?:expect|expectTypeOf|assert\w*|forAll|stateMachine|verifyContract|testPolicyMatrix|verifyUpdateLifecycle)\b/.test(bodySlice))
          zeroAssertionTests.push({ file: rel, title, line: i + 1 })
      }
    }
  }

  const cache = loadRunCache(absRoot)
  const slowestFiles = Object.entries(cache.durations)
    .map(([file, durationMs]) => ({ file, durationMs }))
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 10)

  const flakyFiles = Object.entries(cache.flaky)
    .map(([file, flakeCount]) => ({ file, flakeCount }))
    .sort((a, b) => b.flakeCount - a.flakeCount)

  return {
    scannedFiles: testFiles.length,
    totalTests,
    onlyMarkers,
    skippedMarkers,
    todoMarkers,
    zeroAssertionTests,
    duplicateTitles,
    slowestFiles,
    flakyFiles,
    orphanSnapshots: findOrphanSnapshots(absRoot),
  }
}

export function formatAuditReport(report: SuiteAuditReport): string {
  const lines = [
    `Besting Suite Audit (${report.scannedFiles} file(s), ${report.totalTests} test(s))`,
    `  .only markers:        ${report.onlyMarkers.length}`,
    `  .skip markers:        ${report.skippedMarkers.length}`,
    `  .todo markers:        ${report.todoMarkers.length}`,
    `  Zero-assertion tests: ${report.zeroAssertionTests.length}`,
    `  Duplicate titles:     ${report.duplicateTitles.length}`,
    `  Orphan snapshots:     ${report.orphanSnapshots.length}`,
  ]
  if (report.slowestFiles.length > 0) {
    lines.push('  Slowest files:')
    for (const s of report.slowestFiles.slice(0, 5))
      lines.push(`    - ${s.file}: ${s.durationMs}ms`)
  }
  return lines.join('\n')
}
