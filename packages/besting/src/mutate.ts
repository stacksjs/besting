/**
 * Built-In Mutation Testing Engine (`besting/mutate`)
 *
 * Generates targeted source mutations (equality, relational, arithmetic,
 * logical, boolean literals) and executes affected tests in bounded isolated
 * processes to calculate a Mutation Score (%) and pinpoint surviving mutants.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { buildImportGraph, findAffectedTests } from './graph'
import { runIsolated } from './isolated'

export interface Mutant {
  id: string
  file: string
  line: number
  column: number
  mutator: string
  original: string
  replacement: string
  mutatedSource: string
}

export interface MutantOutcome {
  mutant: Mutant
  status: 'killed' | 'survived' | 'timeout'
  durationMs: number
}

export interface MutationRunOptions {
  /** Target source file(s) to mutate. */
  files: string[]
  /** Optional explicit test file(s) to run against each mutant. */
  testFiles?: string[]
  cwd?: string
  /** Minimum mutation score (0..100). Throws/fails when below threshold. */
  minScore?: number
  /** Cap maximum mutants per file to keep runs fast (default: 40). */
  maxMutantsPerFile?: number
  /** Per-mutant test timeout in ms (default: 10_000). */
  timeoutMs?: number
}

export interface MutationSummary {
  total: number
  killed: number
  survived: number
  timedOut: number
  score: number
  passed: boolean
  outcomes: MutantOutcome[]
}

interface MutatorRule {
  name: string
  pattern: RegExp
  replace: (match: string) => string
}

const MUTATOR_RULES: readonly MutatorRule[] = [
  { name: 'StrictEquality', pattern: /(?<![=!])===(?!=)/g, replace: () => '!==' },
  { name: 'StrictInequality', pattern: /(?<![=!])!==(?!=)/g, replace: () => '===' },
  { name: 'LogicalAnd', pattern: /&&/g, replace: () => '||' },
  { name: 'LogicalOr', pattern: /\|\|/g, replace: () => '&&' },
  { name: 'LessOrEqual', pattern: /<=/g, replace: () => '<' },
  { name: 'GreaterOrEqual', pattern: />=/g, replace: () => '>' },
  { name: 'BooleanTrue', pattern: /\btrue\b/g, replace: () => 'false' },
  { name: 'BooleanFalse', pattern: /\bfalse\b/g, replace: () => 'true' },
  { name: 'ArraySomeToEvery', pattern: /\.some\(/g, replace: () => '.every(' },
  { name: 'ArrayEveryToSome', pattern: /\.every\(/g, replace: () => '.some(' },
  { name: 'AddToSub', pattern: /(?<=\w)\s+\+\s+(?=\w)/g, replace: () => ' - ' },
]

/**
 * Mask string literals, template literals, and comments with spaces of identical
 * length so mutator regexes never corrupt non-code tokens while preserving exact
 * character offsets into the original source.
 */
function maskNonCodeTokens(source: string): string {
  const chars = source.split('')
  let i = 0
  while (i < chars.length) {
    const ch = chars[i]
    const next = chars[i + 1]
    if (ch === '/' && next === '/') {
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' '
        i++
      }
      continue
    }
    if (ch === '/' && next === '*') {
      chars[i] = ' '
      chars[i + 1] = ' '
      i += 2
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n')
          chars[i] = ' '
        i++
      }
      if (i < chars.length) {
        chars[i] = ' '
        if (i + 1 < chars.length)
          chars[i + 1] = ' '
        i += 2
      }
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      chars[i] = ' '
      i++
      while (i < chars.length) {
        if (chars[i] === '\\' && i + 1 < chars.length) {
          if (chars[i] !== '\n')
            chars[i] = ' '
          if (chars[i + 1] !== '\n')
            chars[i + 1] = ' '
          i += 2
          continue
        }
        const cur = chars[i]
        if (cur !== '\n')
          chars[i] = ' '
        i++
        if (cur === quote)
          break
      }
      continue
    }
    i++
  }
  return chars.join('')
}

function isCommentOrImportLine(lineText: string): boolean {
  const trimmed = lineText.trim()
  return trimmed.startsWith('//')
    || trimmed.startsWith('/*')
    || trimmed.startsWith('*')
    || trimmed.startsWith('import ')
    || trimmed.startsWith('export type ')
    || trimmed.startsWith('type ')
    || trimmed.startsWith('interface ')
}

/**
 * Generate source code mutants for a single TS/JS file.
 */
export function generateMutants(filePath: string, source?: string, maxMutants: number = 40): Mutant[] {
  const abs = path.resolve(filePath)
  const content = source ?? fs.readFileSync(abs, 'utf8')
  const masked = maskNonCodeTokens(content)
  const lines = content.split('\n')
  const maskedLines = masked.split('\n')
  const mutants: Mutant[] = []
  let seq = 1

  let offset = 0
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineText = lines[lineIdx]
    const scanLine = maskedLines[lineIdx]
    if (!isCommentOrImportLine(lineText)) {
      for (const rule of MUTATOR_RULES) {
        rule.pattern.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = rule.pattern.exec(scanLine)) !== null) {
          if (mutants.length >= maxMutants)
            return mutants
          const original = match[0]
          const replacement = rule.replace(original)
          if (original === replacement)
            continue
          const start = offset + match.index
          const end = start + original.length
          const mutatedSource = `${content.slice(0, start)}${replacement}${content.slice(end)}`
          mutants.push({
            id: `M${seq++}`,
            file: abs,
            line: lineIdx + 1,
            column: match.index + 1,
            mutator: rule.name,
            original,
            replacement,
            mutatedSource,
          })
        }
      }
    }
    offset += lineText.length + 1
  }

  return mutants
}

/**
 * Run mutation testing sequentially per source file (safely restoring original
 * source in `finally`) and compute the mutation score.
 */
export async function runMutationTesting(options: MutationRunOptions): Promise<MutationSummary> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const timeoutMs = options.timeoutMs ?? 10_000
  const maxPerFile = options.maxMutantsPerFile ?? 40
  const graph = options.testFiles ? null : buildImportGraph(cwd)
  const outcomes: MutantOutcome[] = []

  for (const rawFile of options.files) {
    const absFile = path.resolve(cwd, rawFile)
    if (!fs.existsSync(absFile))
      continue

    const originalSource = fs.readFileSync(absFile, 'utf8')
    const mutants = generateMutants(absFile, originalSource, maxPerFile)
    const testTargets = options.testFiles && options.testFiles.length > 0
      ? options.testFiles.map(t => path.resolve(cwd, t))
      : findAffectedTests([absFile], graph!)

    if (testTargets.length === 0) {
      for (const m of mutants)
        outcomes.push({ mutant: m, status: 'survived', durationMs: 0 })
      continue
    }

    try {
      for (const mutant of mutants) {
        fs.writeFileSync(absFile, mutant.mutatedSource, 'utf8')
        const start = performance.now()
        let killed = false
        let timedOut = false

        for (const testFile of testTargets) {
          const res = await runIsolated(testFile, {
            cwd,
            mode: 'test',
            timeoutMs,
          })
          if (res.timedOut) {
            timedOut = true
            killed = true
            break
          }
          if (res.code !== 0) {
            killed = true
            break
          }
        }

        outcomes.push({
          mutant,
          status: timedOut ? 'timeout' : (killed ? 'killed' : 'survived'),
          durationMs: performance.now() - start,
        })
      }
    }
    finally {
      fs.writeFileSync(absFile, originalSource, 'utf8')
    }
  }

  const total = outcomes.length
  const killed = outcomes.filter(o => o.status === 'killed').length
  const timedOut = outcomes.filter(o => o.status === 'timeout').length
  const survived = outcomes.filter(o => o.status === 'survived').length
  const score = total === 0 ? 100 : Math.round(((killed + timedOut) / total) * 1000) / 10
  const minScore = options.minScore ?? 0

  return {
    total,
    killed,
    survived,
    timedOut,
    score,
    passed: score >= minScore,
    outcomes,
  }
}

export function formatMutationReport(summary: MutationSummary, cwd: string = process.cwd()): string {
  const lines = [
    `Mutation Testing Score: ${summary.score.toFixed(1)}% (${summary.killed + summary.timedOut}/${summary.total} killed, ${summary.survived} survived)`,
  ]
  const survivors = summary.outcomes.filter(o => o.status === 'survived')
  if (survivors.length > 0) {
    lines.push('Surviving mutants:')
    for (const s of survivors) {
      const rel = path.relative(cwd, s.mutant.file)
      lines.push(`  [${s.mutant.id}] ${rel}:${s.mutant.line}:${s.mutant.column} (${s.mutant.mutator}): "${s.mutant.original}" -> "${s.mutant.replacement}"`)
    }
  }
  return lines.join('\n')
}
