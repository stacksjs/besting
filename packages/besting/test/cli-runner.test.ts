import * as path from 'node:path'
import { command } from '../src/command'
import { createTempDir } from '../src/process'
import { applyShard, formatJunitXml, runBesting, runDoctor, runInit } from '../src/runner'
import { describe, expect, test } from '../src/test'

const cliPath = path.resolve(import.meta.dir, '../bin/cli.ts')

describe('Besting CLI, Runner, Reporters, Doctor & Init', () => {
  test('applies sharding deterministically and formats JUnit XML', () => {
    const items = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts']
    expect(applyShard(items, '1/2')).toEqual(['a.test.ts', 'c.test.ts'])
    expect(applyShard(items, '2/2')).toEqual(['b.test.ts', 'd.test.ts'])

    const xml = formatJunitXml({
      passed: false,
      exitCode: 1,
      totalFiles: 2,
      passedFiles: 1,
      failedFiles: 1,
      durationMs: 120,
      files: [
        { file: 'ok.test.ts', passed: true, exitCode: 0, durationMs: 40, stdout: '', stderr: '' },
        { file: 'bad.test.ts', passed: false, exitCode: 1, durationMs: 80, stdout: '', stderr: 'Assertion failed' },
      ],
    })
    expect(xml).toContain('<testsuites tests="2" failures="1"')
    expect(xml).toContain('<failure message="Test file failed">Assertion failed</failure>')
  })

  test('runs doctor and init cleanly in a fresh project directory', () => {
    using tmp = createTempDir('besting-init-')
    const doc = runDoctor(tmp.path)
    expect(doc.bun).toBeString()
    expect(doc.hasConfig).toBe(false)

    const init1 = runInit(tmp.path)
    expect(init1.created).toBe(true)
    expect(tmp.exists('besting.config.ts')).toBe(true)
    expect(tmp.read('besting.config.ts')).toContain('defineConfig')

    const init2 = runInit(tmp.path)
    expect(init2.created).toBe(false)
  })

  test('runs isolated tests and accurately propagates pass/fail exit codes via CLI', async () => {
    using tmp = createTempDir('besting-runner-')
    tmp.file('pass.test.ts', `import { expect, test } from 'bun:test'\ntest('ok', () => { expect(1 + 1).toBe(2) })\n`)
    tmp.file('fail.test.ts', `import { expect, test } from 'bun:test'\ntest('nope', () => { expect(1).toBe(2) })\n`)

    const passSummary = await runBesting({ cwd: tmp.path, patterns: ['pass.test.ts'], isolated: true, workers: 1, reporter: 'pretty' })
    expect(passSummary.passed).toBe(true)
    expect(passSummary.exitCode).toBe(0)

    const failSummary = await runBesting({ cwd: tmp.path, patterns: ['fail.test.ts'], isolated: true, workers: 1, reporter: 'json' })
    expect(failSummary.passed).toBe(false)
    expect(failSummary.exitCode).toBe(1)

    const doctorCmd = await command('bun', [cliPath, 'doctor', '--json']).in(tmp.path).assertExitCode(0)
    doctorCmd.assertOutputContains('"bun"')

    const cliFail = await command('bun', [cliPath, 'test', 'fail.test.ts', '--isolated']).in(tmp.path).run()
    cliFail.assertFailed()
  })
})
