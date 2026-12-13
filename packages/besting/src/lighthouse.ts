/**
 * Lighthouse & Core Web Vitals Audit Harness (`besting/lighthouse`)
 *
 * Runs Lighthouse CLI against live URLs (or wraps an existing Lighthouse LHR
 * JSON report) with fluent score & Core Web Vitals budget assertions.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { findChrome } from './browser'
import { command } from './command'

export interface LighthouseScores {
  performance: number
  accessibility: number
  bestPractices: number
  seo: number
  pwa?: number
}

export interface LighthouseMetrics {
  lcpMs?: number
  fcpMs?: number
  cls?: number
  tbtMs?: number
  siMs?: number
}

export interface LighthouseAuditOptions {
  device?: 'mobile' | 'desktop'
  chromePath?: string
  categories?: Array<'performance' | 'accessibility' | 'best-practices' | 'seo'>
  timeout?: number
  /** Inject a pre-computed Lighthouse JSON report (useful for unit tests / offline CI). */
  report?: Record<string, any>
}

export class LighthouseAuditResult {
  readonly url: string
  readonly scores: LighthouseScores
  readonly metrics: LighthouseMetrics
  readonly rawReport: Record<string, any>

  constructor(url: string, rawReport: Record<string, any>) {
    this.url = url
    this.rawReport = rawReport
    const cats = rawReport.categories ?? {}
    const toPct = (v: unknown): number => {
      const n = Number(v ?? 0)
      return n <= 1 ? Math.round(n * 100) : Math.round(n)
    }
    this.scores = {
      performance: toPct(cats.performance?.score),
      accessibility: toPct(cats.accessibility?.score),
      bestPractices: toPct(cats['best-practices']?.score ?? cats.bestPractices?.score),
      seo: toPct(cats.seo?.score),
      ...(cats.pwa ? { pwa: toPct(cats.pwa.score) } : {}),
    }

    const audits = rawReport.audits ?? {}
    this.metrics = {
      lcpMs: audits['largest-contentful-paint']?.numericValue,
      fcpMs: audits['first-contentful-paint']?.numericValue,
      cls: audits['cumulative-layout-shift']?.numericValue,
      tbtMs: audits['total-blocking-time']?.numericValue,
      siMs: audits['speed-index']?.numericValue,
    }
  }

  assertScores(minScores: Partial<LighthouseScores>): this {
    const failures: string[] = []
    for (const [key, min] of Object.entries(minScores) as Array<[keyof LighthouseScores, number | undefined]>) {
      if (min === undefined)
        continue
      const actual = this.scores[key] ?? 0
      if (actual < min)
        failures.push(`${key}: ${actual} < ${min}`)
    }
    if (failures.length > 0)
      throw new Error(`Lighthouse score thresholds failed for ${this.url}:\n  - ${failures.join('\n  - ')}`)
    return this
  }

  assertLcpUnder(maxMs: number): this {
    if (this.metrics.lcpMs === undefined)
      throw new Error(`Lighthouse report for ${this.url} does not include LCP metric.`)
    if (this.metrics.lcpMs > maxMs)
      throw new Error(`Lighthouse LCP (${Math.round(this.metrics.lcpMs)}ms) exceeded budget (${maxMs}ms) on ${this.url}.`)
    return this
  }

  assertFcpUnder(maxMs: number): this {
    if (this.metrics.fcpMs === undefined)
      throw new Error(`Lighthouse report for ${this.url} does not include FCP metric.`)
    if (this.metrics.fcpMs > maxMs)
      throw new Error(`Lighthouse FCP (${Math.round(this.metrics.fcpMs)}ms) exceeded budget (${maxMs}ms) on ${this.url}.`)
    return this
  }

  assertClsUnder(maxCls: number): this {
    if (this.metrics.cls === undefined)
      throw new Error(`Lighthouse report for ${this.url} does not include CLS metric.`)
    if (this.metrics.cls > maxCls)
      throw new Error(`Lighthouse CLS (${this.metrics.cls.toFixed(3)}) exceeded budget (${maxCls}) on ${this.url}.`)
    return this
  }

  assertTbtUnder(maxMs: number): this {
    if (this.metrics.tbtMs === undefined)
      throw new Error(`Lighthouse report for ${this.url} does not include TBT metric.`)
    if (this.metrics.tbtMs > maxMs)
      throw new Error(`Lighthouse TBT (${Math.round(this.metrics.tbtMs)}ms) exceeded budget (${maxMs}ms) on ${this.url}.`)
    return this
  }
}

export interface LighthouseHelper {
  audit: (url: string, options?: LighthouseAuditOptions) => Promise<LighthouseAuditResult>
  fromReport: (url: string, report: Record<string, any>) => LighthouseAuditResult
}

export const lighthouse: LighthouseHelper = {
  fromReport(url: string, report: Record<string, any>): LighthouseAuditResult {
    return new LighthouseAuditResult(url, report)
  },

  async audit(url: string, options: LighthouseAuditOptions = {}): Promise<LighthouseAuditResult> {
    if (options.report)
      return new LighthouseAuditResult(url, options.report)

    const chromePath = options.chromePath ?? findChrome()
    if (!chromePath)
      throw new Error('Lighthouse audit requires Chrome/Chromium. Run `besting setup-browser` or pass `chromePath`.')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-lh-'))
    const outFile = path.join(tmpDir, 'report.json')
    try {
      const categories = options.categories ?? ['performance', 'accessibility', 'best-practices', 'seo']
      const args = [
        'x',
        'lighthouse',
        url,
        '--output=json',
        `--output-path=${outFile}`,
        '--quiet',
        '--chrome-flags=--headless=new --no-sandbox --disable-gpu',
        ...categories.map(c => `--only-categories=${c}`),
        ...(options.device === 'desktop' ? ['--preset=desktop'] : []),
      ]

      const res = await command('bun', args)
        .withEnv({ CHROME_PATH: chromePath })
        .timeout(options.timeout ?? 60_000)
        .run()

      if (res.exitCode !== 0 || !fs.existsSync(outFile))
        throw new Error(`Lighthouse CLI failed (exit ${res.exitCode}):\n${res.stderr || res.stdout}`)

      const report = JSON.parse(fs.readFileSync(outFile, 'utf8')) as Record<string, any>
      return new LighthouseAuditResult(url, report)
    }
    finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  },
}
