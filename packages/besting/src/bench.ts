/**
 * Micro-Benchmarking & Performance Budget Assertions (`besting/bench`)
 *
 * Measure latency percentiles (min/median/p90/p95/p99/max) and heap deltas
 * with readable CI-gating assertions.
 */
import process from 'node:process'

export interface BenchResult {
  name: string
  iterations: number
  minMs: number
  maxMs: number
  meanMs: number
  medianMs: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
  opsPerSec: number
  heapDeltaBytes: number
  assertMedianUnder: (ms: number) => BenchResult
  assertP95Under: (ms: number) => BenchResult
  assertP99Under: (ms: number) => BenchResult
  assertOpsAbove: (ops: number) => BenchResult
  assertMemoryUnder: (budget: number | string) => BenchResult
}

export interface BenchBuilder {
  warmup: (count: number) => BenchBuilder
  iterations: (count: number) => BenchBuilder
  run: () => Promise<BenchResult>
  assertMedianUnder: (ms: number) => Promise<BenchResult>
  assertP95Under: (ms: number) => Promise<BenchResult>
  assertP99Under: (ms: number) => Promise<BenchResult>
  assertOpsAbove: (ops: number) => Promise<BenchResult>
  assertMemoryUnder: (budget: number | string) => Promise<BenchResult>
}

export function parseByteSize(value: number | string): number {
  if (typeof value === 'number')
    return value
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i)
  if (!m)
    throw new TypeError(`Invalid byte size: "${value}"`)
  const num = Number.parseFloat(m[1])
  const unit = (m[2] ?? 'B').toUpperCase()
  const mult: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }
  return Math.round(num * (mult[unit] ?? 1))
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0)
    return 0
  const idx = Math.ceil((p / 100) * sorted.length) - 1
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))]
}

export function bench(name: string, fn: () => unknown | Promise<unknown>): BenchBuilder {
  let warmupCount = 5
  let iterationCount = 50

  const run = async (): Promise<BenchResult> => {
    for (let i = 0; i < warmupCount; i++)
      await fn()

    const beforeHeap = process.memoryUsage().heapUsed
    const samples: number[] = []

    for (let i = 0; i < iterationCount; i++) {
      const start = performance.now()
      await fn()
      samples.push(performance.now() - start)
    }

    const heapDeltaBytes = Math.max(0, process.memoryUsage().heapUsed - beforeHeap)
    samples.sort((a, b) => a - b)

    const sum = samples.reduce((a, b) => a + b, 0)
    const meanMs = sum / samples.length
    const medianMs = percentile(samples, 50)
    const p90Ms = percentile(samples, 90)
    const p95Ms = percentile(samples, 95)
    const p99Ms = percentile(samples, 99)
    const minMs = samples[0] ?? 0
    const maxMs = samples[samples.length - 1] ?? 0
    const opsPerSec = meanMs > 0 ? 1000 / meanMs : Number.POSITIVE_INFINITY

    const result: BenchResult = {
      name,
      iterations: iterationCount,
      minMs,
      maxMs,
      meanMs,
      medianMs,
      p90Ms,
      p95Ms,
      p99Ms,
      opsPerSec,
      heapDeltaBytes,
      assertMedianUnder(ms: number) {
        if (medianMs > ms)
          throw new Error(`Benchmark "${name}" median ${medianMs.toFixed(3)}ms exceeded budget ${ms}ms`)
        return result
      },
      assertP95Under(ms: number) {
        if (p95Ms > ms)
          throw new Error(`Benchmark "${name}" p95 ${p95Ms.toFixed(3)}ms exceeded budget ${ms}ms`)
        return result
      },
      assertP99Under(ms: number) {
        if (p99Ms > ms)
          throw new Error(`Benchmark "${name}" p99 ${p99Ms.toFixed(3)}ms exceeded budget ${ms}ms`)
        return result
      },
      assertOpsAbove(ops: number) {
        if (opsPerSec < ops)
          throw new Error(`Benchmark "${name}" throughput ${opsPerSec.toFixed(1)} ops/s below budget ${ops} ops/s`)
        return result
      },
      assertMemoryUnder(budget: number | string) {
        const limit = parseByteSize(budget)
        if (heapDeltaBytes > limit)
          throw new Error(`Benchmark "${name}" heap delta ${heapDeltaBytes} bytes exceeded budget ${limit} bytes`)
        return result
      },
    }

    return result
  }

  const builder: BenchBuilder = {
    warmup: (count: number) => {
      warmupCount = Math.max(0, count)
      return builder
    },
    iterations: (count: number) => {
      iterationCount = Math.max(1, count)
      return builder
    },
    run,
    assertMedianUnder: async (ms: number) => (await run()).assertMedianUnder(ms),
    assertP95Under: async (ms: number) => (await run()).assertP95Under(ms),
    assertP99Under: async (ms: number) => (await run()).assertP99Under(ms),
    assertOpsAbove: async (ops: number) => (await run()).assertOpsAbove(ops),
    assertMemoryUnder: async (budget: number | string) => (await run()).assertMemoryUnder(budget),
  }

  return builder
}
