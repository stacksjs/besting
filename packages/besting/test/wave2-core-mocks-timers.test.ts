import { arch } from '../src/arch'
import { formatDiff, formatErrorWithFrame } from '../src/diff'
import { mockConsole, mockEnv, mockFs } from '../src/mocks'
import { createTempDir } from '../src/process'
import { describe, expect, mock, test } from '../src/test'
import { clock } from '../src/time'

describe('Wave 2 Core: Fake Timers, Diffs, Code Frames & Scoped Mocks', () => {
  test('drives setTimeout, setInterval, and requestAnimationFrame deterministically via clock.useFakeTimers()', async () => {
    clock.useFakeTimers('2026-06-01T00:00:00Z')
    expect(clock.areTimersFake()).toBe(true)

    const events: string[] = []
    setTimeout(() => events.push('timeout-100'), 100)
    const intervalId = setInterval(() => events.push('tick-50'), 50)
    ;(globalThis as any).requestAnimationFrame(() => events.push('raf'))

    expect(clock.pendingTimersCount()).toBe(3)

    await clock.advanceBy(120)
    expect(events).toEqual(['raf', 'tick-50', 'timeout-100', 'tick-50'])

    clearInterval(intervalId)
    const cb = mock()
    setTimeout(() => cb('done'), 500)
    const ran = await clock.runAllTimers()
    expect(ran).toBe(1)
    expect(cb).toHaveBeenCalledWith('done')

    clock.restoreTimers()
    expect(clock.areTimersFake()).toBe(false)
  })

  test('renders colorized string/object diffs and source code frames', () => {
    const diff = formatDiff({ a: 1, b: 'old' }, { a: 1, b: 'new' })
    expect(diff).toContain('- Expected')
    expect(diff).toContain('+ Received')
    expect(diff).toContain('old')
    expect(diff).toContain('new')

    const err = new Error('boom')
    const framed = formatErrorWithFrame('Assertion failed', err.stack)
    expect(framed).toContain('Assertion failed')
    expect(framed).toContain('wave2-core-mocks-timers.test.ts')
  })

  test('provides disposable mockEnv(), mockConsole(), and mockFs()', () => {
    const orig = process.env.BESTING_WAVE2_FLAG
    {
      using env = mockEnv({ BESTING_WAVE2_FLAG: 'enabled' })
      expect(process.env.BESTING_WAVE2_FLAG).toBe('enabled')
      env.set('BESTING_WAVE2_FLAG', 'updated')
      expect(process.env.BESTING_WAVE2_FLAG).toBe('updated')
    }
    expect(process.env.BESTING_WAVE2_FLAG).toBe(orig)

    {
      using con = mockConsole()
      // eslint-disable-next-line no-console
      console.log('boot complete')
      console.warn('deprecated flag')
      con.assertLogged('boot complete').assertWarned(/deprecated/).assertNoErrors()
    }

    {
      using vfs = mockFs({ 'src/a.ts': 'export const a = 1\n' })
      vfs.assertExists('src/a.ts').assertContains('src/a.ts', 'export const a = 1').assertMissing('src/b.ts')
      expect(vfs.list()).toEqual(['src/a.ts'])
    }
  })

  test('snapshots public package exports via arch.assertPackageExportsSnapshot()', () => {
    using tmp = createTempDir('besting-pkg-snap-')
    tmp.file('package.json', JSON.stringify({ name: 'demo', exports: { '.': './dist/index.js' } }))
    const snaps = tmp.resolve('__snapshots__')

    arch('demo-pkg').in(tmp.path).assertPackageExportsSnapshot('package.json', 'demo-exports', { snapshotDir: snaps })
    arch('demo-pkg').in(tmp.path).assertPackageExportsSnapshot('package.json', 'demo-exports', { snapshotDir: snaps })
  })
})
