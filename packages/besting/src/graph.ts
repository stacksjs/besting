/**
 * Static Import-Graph & Affected Test Discovery (`besting/graph`)
 *
 * Uses Bun's native `Bun.Transpiler.scanImports()` (zero dependencies, runs in
 * milliseconds) to build a reverse dependency graph and resolve every test file
 * affected by a set of modified files or `git diff`.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { command } from './command'

const SOURCE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

export interface DependencyGraph {
  rootDir: string
  /** Forward map: absolute file -> Set of resolved absolute imported files */
  imports: Map<string, Set<string>>
  /** Reverse map: absolute file -> Set of files that import it */
  importers: Map<string, Set<string>>
  /** All discovered test files */
  testFiles: string[]
}

function walkSourceFiles(rootDir: string): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir))
      return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === '.besting')
        continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory())
        walk(full)
      else if (SOURCE_EXTS.some(ext => entry.name.endsWith(ext)))
        files.push(full)
    }
  }
  walk(rootDir)
  files.sort()
  return files
}

function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.'))
    return null
  const base = path.resolve(path.dirname(fromFile), specifier)
  if (fs.existsSync(base) && fs.statSync(base).isFile())
    return base
  for (const ext of SOURCE_EXTS) {
    const candidate = `${base}${ext}`
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      return candidate
  }
  for (const ext of SOURCE_EXTS) {
    const indexCandidate = path.join(base, `index${ext}`)
    if (fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile())
      return indexCandidate
  }
  return null
}

/**
 * Build a static forward & reverse import graph for a workspace directory.
 */
export function buildImportGraph(rootDir: string = process.cwd()): DependencyGraph {
  const absRoot = path.resolve(rootDir)
  const files = walkSourceFiles(absRoot)
  const imports = new Map<string, Set<string>>()
  const importers = new Map<string, Set<string>>()
  const testFiles: string[] = []

  const tsTranspiler = new Bun.Transpiler({ loader: 'tsx' })
  const jsTranspiler = new Bun.Transpiler({ loader: 'jsx' })

  for (const file of files) {
    if (TEST_FILE_RE.test(file))
      testFiles.push(file)
    if (!imports.has(file))
      imports.set(file, new Set())

    try {
      const code = fs.readFileSync(file, 'utf8')
      const transpiler = file.endsWith('.ts') || file.endsWith('.tsx') || file.endsWith('.mts') || file.endsWith('.cts')
        ? tsTranspiler
        : jsTranspiler
      const scanned = transpiler.scanImports(code)
      for (const imp of scanned) {
        const resolved = resolveRelativeImport(file, imp.path)
        if (!resolved)
          continue
        imports.get(file)!.add(resolved)
        if (!importers.has(resolved))
          importers.set(resolved, new Set())
        importers.get(resolved)!.add(file)
      }
    }
    catch {
      // Ignore unparseable fixture files
    }
  }

  return { rootDir: absRoot, imports, importers, testFiles }
}

/**
 * Given a list of modified file paths, walk reverse dependencies and return
 * every affected test file (sorted, deduplicated, absolute paths).
 */
export function findAffectedTests(
  changedFiles: readonly string[],
  graphOrRoot: DependencyGraph | string = process.cwd(),
): string[] {
  const graph = typeof graphOrRoot === 'string' ? buildImportGraph(graphOrRoot) : graphOrRoot
  const visited = new Set<string>()
  const queue: string[] = []

  for (const raw of changedFiles) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(graph.rootDir, raw)
    if (!visited.has(abs)) {
      visited.add(abs)
      queue.push(abs)
    }
  }

  const affected = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()!
    if (TEST_FILE_RE.test(current) && fs.existsSync(current))
      affected.add(current)
    for (const parent of graph.importers.get(current) ?? []) {
      if (!visited.has(parent)) {
        visited.add(parent)
        queue.push(parent)
      }
    }
  }

  return Array.from(affected).sort()
}

/**
 * Collect modified/untracked files from git (`git diff --name-only` + unstaged/untracked).
 */
export async function getGitChangedFiles(cwd: string = process.cwd(), since?: string): Promise<string[]> {
  const absCwd = path.resolve(cwd)
  const files = new Set<string>()

  const diffArgs = since
    ? ['diff', '--name-only', `${since}...HEAD`]
    : ['diff', '--name-only', 'HEAD']

  const res = await command('git', diffArgs).in(absCwd).run().catch(() => null)
  if (res && res.exitCode === 0) {
    for (const line of res.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean))
      files.add(path.resolve(absCwd, line))
  }

  // Also include staged and untracked files in working tree
  const statusRes = await command('git', ['status', '--porcelain']).in(absCwd).run().catch(() => null)
  if (statusRes && statusRes.exitCode === 0) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line.length < 4)
        continue
      const filePart = line.slice(3).trim().replace(/^"|"$/g, '')
      if (filePart)
        files.add(path.resolve(absCwd, filePart))
    }
  }

  return Array.from(files).sort()
}
