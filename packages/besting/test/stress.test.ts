import { loadConfig } from '../src/config'
import { stress } from '../src/stress'
import { describe, expect, test } from '../src/test'

describe('Stress Testing Module (`besting/stress`)', () => {
  test('custom config can configure verbose mode', () => {
    const cfg = loadConfig({ verbose: false })
    expect(cfg.verbose).toBe(false)
  })

  test('executes HTTP stress test against local Bun server and evaluates latency budgets', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return Response.json({ ok: true })
      },
    })

    try {
      const result = await stress(`http://127.0.0.1:${server.port}/`)
        .for(1)
        .seconds()
        .concurrently(2)
        .get()

      expect(result.requests.count).toBeGreaterThan(0)
      expect(result.requests.failed.count).toBe(0)
      result.assertP95Under?.(500)?.assertErrorRateUnder?.(0.01)
    }
    finally {
      server.stop(true)
    }
  })
})
