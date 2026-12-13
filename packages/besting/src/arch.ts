/**
 * Pest-Inspired Architecture & Codebase Contract Testing (`besting/arch`)
 *
 * Enforce clean architectural boundaries, forbidden imports/APIs, naming
 * conventions, and cycle-free dependency graphs in readable fluent assertions.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { assertJsonSnapshot, type SnapshotOptions } from './snapshots'

export interface ArchViolation {
  file: string
  rule: string
  detail: string
}

export interface ArchRuleBuilder {
  in: (cwd: string) => ArchRuleBuilder
  files: (...globs: string[]) => ArchRuleBuilder
  excluding: (...globs: string[]) => ArchRuleBuilder
  expectNotToImport: (...patterns: Array<string | RegExp>) => ArchRuleBuilder
  expectOnlyToImport: (...patterns: Array<string | RegExp>) => ArchRuleBuilder
  expectNotToUse: (...identifiers: string[]) => ArchRuleBuilder
  expectNoCircularDependencies: () => ArchRuleBuilder
  expectFileNamesToMatch: (pattern: RegExp) => ArchRuleBuilder
  expectMaxLines: (limit: number) => ArchRuleBuilder
  assertPackageExportsSnapshot: (packageJsonPath?: string, snapshotName?: string, options?: SnapshotOptions) => void
  check: () => ArchViolation[]
  assert: () => void
}

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g

function extractImports(source: string): string[] {
  const out: string[] = []
  let m: RegExpExecArray | null
  IMPORT_RE.lastIndex = 0
  while ((m = IMPORT_RE.exec(source)) !== null) {
    const spec = m[1] || m[2] || m[3]
    if (spec)
      out.push(spec)
  }
  return out
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*|\?/g, (token) => {
      if (token === '**/')
        return '(?:.+/)?'
      if (token === '**')
        return '.*'
      if (token === '*')
        return '[^/]*'
      return '.'
    })
  return new RegExp(`^${escaped}$`)
}

function walkFiles(dir: string, root: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir))
    return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist')
      continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      walkFiles(full, root, out)
    else
      out.push(path.relative(root, full).replaceAll('\\', '/'))
  }
  return out
}

function matchesPattern(value: string, pattern: string | RegExp): boolean {
  if (pattern instanceof RegExp)
    return pattern.test(value)
  if (pattern.includes('*'))
    return globToRegex(pattern).test(value)
  return value === pattern || value.startsWith(`${pattern}/`) || value.includes(pattern)
}

export function arch(name: string): ArchRuleBuilder {
  let cwd = process.cwd()
  const includeGlobs: string[] = []
  const excludeGlobs: string[] = []
  const rules: Array<(files: Array<{ rel: string, abs: string, content: string, imports: string[] }>) => ArchViolation[]> = []

  const collectFiles = (): Array<{ rel: string, abs: string, content: string, imports: string[] }> => {
    const all = walkFiles(cwd, cwd)
    const incRegexes = includeGlobs.length > 0 ? includeGlobs.map(globToRegex) : [/\.tsx?$/]
    const excRegexes = excludeGlobs.map(globToRegex)
    const matched = all.filter(rel => incRegexes.some(r => r.test(rel)) && !excRegexes.some(r => r.test(rel)))
    return matched.map((rel) => {
      const abs = path.join(cwd, rel)
      const content = fs.readFileSync(abs, 'utf8')
      return { rel, abs, content, imports: extractImports(content) }
    })
  }

  const builder: ArchRuleBuilder = {
    in: (dir: string) => {
      cwd = path.resolve(dir)
      return builder
    },
    files: (...globs: string[]) => {
      includeGlobs.push(...globs)
      return builder
    },
    excluding: (...globs: string[]) => {
      excludeGlobs.push(...globs)
      return builder
    },
    expectNotToImport: (...patterns: Array<string | RegExp>) => {
      rules.push((files) => {
        const violations: ArchViolation[] = []
        for (const f of files) {
          for (const spec of f.imports) {
            for (const pat of patterns) {
              if (matchesPattern(spec, pat))
                violations.push({ file: f.rel, rule: 'expectNotToImport', detail: `Forbidden import "${spec}" matches ${String(pat)}` })
            }
          }
        }
        return violations
      })
      return builder
    },
    expectOnlyToImport: (...patterns: Array<string | RegExp>) => {
      rules.push((files) => {
        const violations: ArchViolation[] = []
        for (const f of files) {
          for (const spec of f.imports) {
            if (!patterns.some(pat => matchesPattern(spec, pat)))
              violations.push({ file: f.rel, rule: 'expectOnlyToImport', detail: `Disallowed import "${spec}"` })
          }
        }
        return violations
      })
      return builder
    },
    expectNotToUse: (...identifiers: string[]) => {
      rules.push((files) => {
        const violations: ArchViolation[] = []
        for (const f of files) {
          for (const ident of identifiers) {
            if (f.content.includes(ident))
              violations.push({ file: f.rel, rule: 'expectNotToUse', detail: `Forbidden token "${ident}" found` })
          }
        }
        return violations
      })
      return builder
    },
    expectNoCircularDependencies: () => {
      rules.push((files) => {
        const fileSet = new Set(files.map(f => f.rel))
        const graph = new Map<string, string[]>()

        for (const f of files) {
          const edges: string[] = []
          for (const spec of f.imports) {
            if (!spec.startsWith('.'))
              continue
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), spec))
            const candidates = [resolved, `${resolved}.ts`, `${resolved}.tsx`, `${resolved}.js`, `${resolved}/index.ts`]
            const hit = candidates.find(c => fileSet.has(c))
            if (hit)
              edges.push(hit)
          }
          graph.set(f.rel, edges)
        }

        const violations: ArchViolation[] = []
        const visited = new Set<string>()
        const stack = new Set<string>()

        const dfs = (node: string, trail: string[]): void => {
          visited.add(node)
          stack.add(node)
          for (const next of graph.get(node) ?? []) {
            if (stack.has(next)) {
              const cycle = [...trail.slice(trail.indexOf(next)), next].join(' -> ')
              violations.push({ file: node, rule: 'expectNoCircularDependencies', detail: `Circular dependency: ${cycle}` })
            }
            else if (!visited.has(next)) {
              dfs(next, [...trail, next])
            }
          }
          stack.delete(node)
        }

        for (const f of files) {
          if (!visited.has(f.rel))
            dfs(f.rel, [f.rel])
        }
        return violations
      })
      return builder
    },
    expectFileNamesToMatch: (pattern: RegExp) => {
      rules.push((files) => {
        const violations: ArchViolation[] = []
        for (const f of files) {
          const base = path.basename(f.rel)
          if (!pattern.test(base))
            violations.push({ file: f.rel, rule: 'expectFileNamesToMatch', detail: `Filename "${base}" does not match ${pattern}` })
        }
        return violations
      })
      return builder
    },
    expectMaxLines: (limit: number) => {
      rules.push((files) => {
        const violations: ArchViolation[] = []
        for (const f of files) {
          const count = f.content.split('\n').length
          if (count > limit)
            violations.push({ file: f.rel, rule: 'expectMaxLines', detail: `${count} lines exceeds limit of ${limit}` })
        }
        return violations
      })
      return builder
    },
    assertPackageExportsSnapshot: (packageJsonPath: string = 'package.json', snapshotName?: string, options?: SnapshotOptions) => {
      const fullPath = path.resolve(cwd, packageJsonPath)
      if (!fs.existsSync(fullPath))
        throw new Error(`package.json not found for exports snapshot: ${fullPath}`)
      const pkg = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as { name?: string, exports?: unknown, bin?: unknown }
      const snap = {
        name: pkg.name ?? name,
        exports: pkg.exports ?? null,
        bin: pkg.bin ?? null,
      }
      assertJsonSnapshot(snap, snapshotName ?? `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-exports`, options)
    },
    check: () => {
      const files = collectFiles()
      return rules.flatMap(rule => rule(files))
    },
    assert: () => {
      const violations = builder.check()
      if (violations.length > 0) {
        const lines = violations.map(v => `  - [${v.rule}] ${v.file}: ${v.detail}`).join('\n')
        throw new Error(`Architecture rule "${name}" failed with ${violations.length} violation(s):\n${lines}`)
      }
    },
  }

  return builder
}
