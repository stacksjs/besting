/**
 * HTML, JSON & Visual Screenshot Snapshot Engine (`besting/snapshots`)
 *
 * Normalizes HTML/JSON, generates readable line diffs, supports `UPDATE_SNAPSHOTS=true`,
 * and compares screenshot PNG/JPEG buffers with configurable byte/pixel tolerance.
 */
import type { MaskRect } from './png'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { diffPngBuffers, isBlankPng, isPngBuffer } from './png'

export interface SnapshotOptions {
  snapshotDir?: string
  update?: boolean
  normalize?: boolean
}

export interface SnapshotMatchResult {
  passed: boolean
  created: boolean
  updated: boolean
  snapshotPath: string
  diff?: string
}

export interface VisualSnapshotOptions {
  snapshotDir?: string
  diffDir?: string
  update?: boolean
  /** Fraction (0..1) of differing pixels/bytes allowed before failing (default: 0.01). */
  threshold?: number
  /** Perceptual YIQ color threshold (0..1) for PNG pixel diffs (default: 0.1). */
  colorThreshold?: number
  /** Rectangular `[x, y, width, height]` regions to ignore in PNG comparisons. */
  maskRects?: readonly MaskRect[]
}

export interface VisualSnapshotResult {
  passed: boolean
  created: boolean
  updated: boolean
  baselinePath: string
  actualPath?: string
  diffPath?: string
  diffRatio: number
  diffPixels?: number
}

export function normalizeHtml(html: string): string {
  return html
    .replace(/\r\n/g, '\n')
    .replace(/>\s*</g, '>\n<')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

export function generateLineDiff(expected: string, actual: string): string {
  const expLines = expected.split('\n')
  const actLines = actual.split('\n')
  const max = Math.max(expLines.length, actLines.length)
  const lines: string[] = []
  for (let i = 0; i < max; i++) {
    const e = expLines[i]
    const a = actLines[i]
    if (e === a) {
      lines.push(`  ${e ?? ''}`)
    }
    else {
      if (e !== undefined)
        lines.push(`- ${e}`)
      if (a !== undefined)
        lines.push(`+ ${a}`)
    }
  }
  return lines.join('\n')
}

function shouldUpdate(explicit?: boolean): boolean {
  return explicit ?? (process.env.UPDATE_SNAPSHOTS === 'true' || process.env.BESTING_UPDATE_SNAPSHOTS === '1')
}

export function matchTextSnapshot(
  actual: string,
  name: string,
  extension: string = 'snap',
  options: SnapshotOptions = {},
): SnapshotMatchResult {
  const dir = path.resolve(options.snapshotDir ?? '__snapshots__')
  const snapshotPath = path.join(dir, `${name}.${extension}`)
  const content = options.normalize ? normalizeHtml(actual) : actual.replace(/\r\n/g, '\n').trim()

  if (!fs.existsSync(snapshotPath)) {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true })
    fs.writeFileSync(snapshotPath, `${content}\n`, 'utf8')
    return { passed: true, created: true, updated: false, snapshotPath }
  }

  const existingRaw = fs.readFileSync(snapshotPath, 'utf8')
  const existing = options.normalize ? normalizeHtml(existingRaw) : existingRaw.replace(/\r\n/g, '\n').trim()

  if (existing === content)
    return { passed: true, created: false, updated: false, snapshotPath }

  if (shouldUpdate(options.update)) {
    fs.writeFileSync(snapshotPath, `${content}\n`, 'utf8')
    return { passed: true, created: false, updated: true, snapshotPath }
  }

  return {
    passed: false,
    created: false,
    updated: false,
    snapshotPath,
    diff: generateLineDiff(existing, content),
  }
}

export function assertHtmlSnapshot(html: string, name: string, options: SnapshotOptions = {}): SnapshotMatchResult {
  const res = matchTextSnapshot(html, name, 'html', { normalize: true, ...options })
  if (!res.passed)
    throw new Error(`HTML snapshot "${name}" mismatch (${res.snapshotPath}):\n${res.diff}`)
  return res
}

export function assertJsonSnapshot(data: unknown, name: string, options: SnapshotOptions = {}): SnapshotMatchResult {
  const res = matchTextSnapshot(JSON.stringify(data, null, 2), name, 'json', { normalize: false, ...options })
  if (!res.passed)
    throw new Error(`JSON snapshot "${name}" mismatch (${res.snapshotPath}):\n${res.diff}`)
  return res
}

export function compareBinaryBuffers(expected: Uint8Array, actual: Uint8Array): number {
  const maxLen = Math.max(expected.byteLength, actual.byteLength)
  if (maxLen === 0)
    return 0
  const minLen = Math.min(expected.byteLength, actual.byteLength)
  let diffs = maxLen - minLen
  for (let i = 0; i < minLen; i++) {
    if (expected[i] !== actual[i])
      diffs++
  }
  return diffs / maxLen
}

export function assertVisualSnapshot(
  actual: Uint8Array,
  name: string,
  options: VisualSnapshotOptions = {},
): VisualSnapshotResult {
  const snapshotDir = path.resolve(options.snapshotDir ?? '__screenshots__')
  const diffDir = path.resolve(options.diffDir ?? '.besting/diffs')
  const threshold = options.threshold ?? 0.01
  const baselinePath = path.join(snapshotDir, `${name}.png`)

  if (!fs.existsSync(baselinePath)) {
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true })
    fs.writeFileSync(baselinePath, actual)
    return { passed: true, created: true, updated: false, baselinePath, diffRatio: 0 }
  }

  const baseline = new Uint8Array(fs.readFileSync(baselinePath))
  let diffRatio: number
  let diffPixels: number | undefined
  let diffPng: Uint8Array | undefined

  if (isPngBuffer(baseline) && isPngBuffer(actual)) {
    const pixelResult = diffPngBuffers(baseline, actual, {
      colorThreshold: options.colorThreshold,
      maskRects: options.maskRects,
      generateDiff: true,
    })
    diffRatio = pixelResult.diffRatio
    diffPixels = pixelResult.diffPixels
    diffPng = pixelResult.diffPng
  }
  else {
    diffRatio = compareBinaryBuffers(baseline, actual)
  }

  if (diffRatio <= threshold)
    return { passed: true, created: false, updated: false, baselinePath, diffRatio, diffPixels }

  if (shouldUpdate(options.update)) {
    fs.writeFileSync(baselinePath, actual)
    return { passed: true, created: false, updated: true, baselinePath, diffRatio, diffPixels }
  }

  fs.mkdirSync(diffDir, { recursive: true })
  const actualPath = path.join(diffDir, `${name}.actual.png`)
  fs.writeFileSync(actualPath, actual)
  let diffPath: string | undefined
  if (diffPng) {
    diffPath = path.join(diffDir, `${name}.diff.png`)
    fs.writeFileSync(diffPath, diffPng)
  }
  throw new Error(
    `Visual snapshot "${name}" differed by ${(diffRatio * 100).toFixed(2)}%${diffPixels !== undefined ? ` (${diffPixels} px)` : ''} (threshold ${(threshold * 100).toFixed(2)}%).\nBaseline: ${baselinePath}\nActual:   ${actualPath}${diffPath ? `\nDiff:     ${diffPath}` : ''}`,
  )
}

export function assertNonBlankImage(pngBytes: Uint8Array, label: string = 'screenshot'): void {
  if (isPngBuffer(pngBytes) && isBlankPng(pngBytes))
    throw new Error(`Expected ${label} to contain visible rendered content, but the PNG image is completely blank/uniform.`)
}
