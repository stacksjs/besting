/**
 * Colorized Diffs & Source Code Frame Diagnostics (`besting/diff`)
 *
 * Produces human-friendly inline string diffs, structural object diffs,
 * and 3-line source code frames pointing to the exact failing assertion.
 */
import * as fs from 'node:fs'
import process from 'node:process'

const useColor = (): boolean => !process.env.NO_COLOR && process.env.TERM !== 'dumb'

const ansi = {
  red: (s: string) => (useColor() ? `\x1B[31m${s}\x1B[0m` : s),
  green: (s: string) => (useColor() ? `\x1B[32m${s}\x1B[0m` : s),
  dim: (s: string) => (useColor() ? `\x1B[2m${s}\x1B[0m` : s),
  bold: (s: string) => (useColor() ? `\x1B[1m${s}\x1B[0m` : s),
  yellow: (s: string) => (useColor() ? `\x1B[33m${s}\x1B[0m` : s),
}

export function formatStringDiff(expected: string, actual: string): string {
  const expLines = expected.replace(/\r\n/g, '\n').split('\n')
  const actLines = actual.replace(/\r\n/g, '\n').split('\n')
  const max = Math.max(expLines.length, actLines.length)
  const out: string[] = [
    ansi.green('- Expected'),
    ansi.red('+ Received'),
    '',
  ]
  for (let i = 0; i < max; i++) {
    const e = expLines[i]
    const a = actLines[i]
    if (e === a) {
      out.push(ansi.dim(`  ${e ?? ''}`))
    }
    else {
      if (e !== undefined)
        out.push(ansi.green(`- ${e}`))
      if (a !== undefined)
        out.push(ansi.red(`+ ${a}`))
    }
  }
  return out.join('\n')
}

export function formatObjectDiff(expected: unknown, actual: unknown): string {
  const expStr = JSON.stringify(expected, null, 2) ?? String(expected)
  const actStr = JSON.stringify(actual, null, 2) ?? String(actual)
  return formatStringDiff(expStr, actStr)
}

export function formatDiff(expected: unknown, actual: unknown): string {
  if (typeof expected === 'string' && typeof actual === 'string')
    return formatStringDiff(expected, actual)
  return formatObjectDiff(expected, actual)
}

/**
 * Render a 3-line source code frame around `file:line:column`.
 */
export function formatCodeFrame(filePath: string, lineNumber: number, columnNumber?: number): string {
  if (!filePath || !fs.existsSync(filePath) || lineNumber < 1)
    return ''
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n')
    const start = Math.max(0, lineNumber - 2)
    const end = Math.min(lines.length, lineNumber + 1)
    const gutterWidth = String(end).length
    const out: string[] = [ansi.dim(`  at ${filePath}:${lineNumber}${columnNumber ? `:${columnNumber}` : ''}`)]
    for (let i = start; i < end; i++) {
      const num = String(i + 1).padStart(gutterWidth, ' ')
      const isTarget = i + 1 === lineNumber
      const marker = isTarget ? ansi.red('>') : ' '
      out.push(`${marker} ${ansi.dim(`${num} |`)} ${lines[i]}`)
      if (isTarget && columnNumber && columnNumber > 0) {
        const pad = ' '.repeat(gutterWidth + 4 + Math.max(0, columnNumber - 1))
        out.push(`${pad}${ansi.red('^')}`)
      }
    }
    return out.join('\n')
  }
  catch {
    return ''
  }
}

/**
 * Extract the first user-code stack frame (skipping Besting internals) and build a code frame.
 */
export function formatErrorWithFrame(message: string, stack?: string): string {
  if (!stack)
    return message
  const frameRe = /at\s+(?:.+?\s+\()?([^()\n]+):(\d+):(\d+)\)?/g
  let m: RegExpExecArray | null
  while ((m = frameRe.exec(stack)) !== null) {
    const file = m[1]
    if (file.includes('/src/test.ts') || file.includes('/src/diff.ts') || file.startsWith('node:') || file.startsWith('bun:'))
      continue
    const line = Number.parseInt(m[2], 10)
    const col = Number.parseInt(m[3], 10)
    const frame = formatCodeFrame(file, line, col)
    if (frame)
      return `${message}\n\n${frame}`
    break
  }
  return message
}
