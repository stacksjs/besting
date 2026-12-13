import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { startBestingDesktopAgent } from '../../desktop/src/agent'
import {
  buildMutantAiFixPrompt,
  buildTestAiFixPrompt,
  computeAuditIssueCount,
  computePassRate,
  formatDuration,
} from '../../desktop/src/client'

describe('Besting Native Desktop Agent', () => {
  let tmpDir: string
  let configPath: string
  let agent: ReturnType<typeof startBestingDesktopAgent>
  let sessionCookie = ''
  const openedEditors: Array<{ editor: string, file: string, line?: number }> = []

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-desktop-agent-'))
    configPath = path.join(tmpDir, 'desktop-config.json')
    const projectDir = path.join(tmpDir, 'demo-project')
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(projectDir, 'test', '__snapshots__'), { recursive: true })

    fs.writeFileSync(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'demo-project', version: '1.0.0' }, null, 2),
      'utf8',
    )
    fs.writeFileSync(
      path.join(projectDir, 'src', 'math.ts'),
      'export function isPositive(n: number): boolean {\n  return n >= 1\n}\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(projectDir, 'test', 'math.test.ts'),
      [
        `import { describe, expect, it } from 'bun:test'`,
        `import { isPositive } from '../src/math'`,
        `describe('math', () => {`,
        `  it('detects positive numbers', () => {`,
        `    expect(isPositive(1)).toBe(true)`,
        `    expect(isPositive(0)).toBe(false)`,
        `  })`,
        `})`,
        ``,
      ].join('\n'),
      'utf8',
    )
    fs.writeFileSync(
      path.join(projectDir, 'test', '__snapshots__', 'stale-orphan.snap'),
      'orphaned snapshot content\n',
      'utf8',
    )

    agent = startBestingDesktopAgent({
      port: 0,
      initialWorkspace: projectDir,
      configPath,
      requireSession: true,
      openEditorCommand: async (args) => {
        openedEditors.push(args)
        return true
      },
    })
  })

  afterAll(() => {
    agent.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('responds to /health and enforces HttpOnly native session cookie on /api/*', async () => {
    const healthRes = await fetch(`${agent.url}/health`)
    expect(healthRes.status).toBe(200)
    const health = await healthRes.json() as { ok: boolean, service: string }
    expect(health.ok).toBe(true)
    expect(health.service).toBe('besting-desktop')

    const unauthorized = await fetch(`${agent.url}/api/workspaces`)
    expect(unauthorized.status).toBe(401)

    const sessionRes = await fetch(`${agent.url}/native/session`)
    expect(sessionRes.status).toBe(200)
    const setCookie = sessionRes.headers.get('set-cookie') ?? ''
    expect(setCookie).toContain(`${agent.sessionCookieName}=`)
    expect(setCookie).toContain('HttpOnly')
    sessionCookie = setCookie.split(';')[0] ?? ''
    expect(sessionCookie.length).toBeGreaterThan(10)
  })

  it('discovers workspaces, loads state, and updates settings', async () => {
    const wsRes = await fetch(`${agent.url}/api/workspaces`, {
      headers: { Cookie: sessionCookie },
    })
    expect(wsRes.status).toBe(200)
    const wsData = await wsRes.json() as { workspaces: Array<{ name: string }>, activeWorkspace: string }
    expect(wsData.workspaces.some(w => w.name === 'demo-project')).toBe(true)

    const settingsRes = await fetch(`${agent.url}/api/settings`, {
      method: 'POST',
      headers: { 'Cookie': sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredEditor: 'zed', defaultWorkers: 2 }),
    })
    expect(settingsRes.status).toBe(200)
    const settingsData = await settingsRes.json() as { settings: { preferredEditor: string, defaultWorkers: number } }
    expect(settingsData.settings.preferredEditor).toBe('zed')
    expect(settingsData.settings.defaultWorkers).toBe(2)

    const stateRes = await fetch(`${agent.url}/api/state`, {
      headers: { Cookie: sessionCookie },
    })
    expect(stateRes.status).toBe(200)
    const state = await stateRes.json() as {
      workspace: { name: string }
      testFiles: Array<{ file: string }>
      audit: { orphanSnapshots: string[] }
      doctor: { bun: string }
    }
    expect(state.workspace.name).toBe('demo-project')
    expect(state.testFiles.map(f => f.file)).toContain('test/math.test.ts')
    expect(state.audit.orphanSnapshots).toContain('test/__snapshots__/stale-orphan.snap')
    expect(state.doctor.bun.length).toBeGreaterThan(0)
  })

  it('runs tests, mutations, orphan snapshot pruning, and open-in-editor', async () => {
    const runRes = await fetch(`${agent.url}/api/run`, {
      method: 'POST',
      headers: { 'Cookie': sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ patterns: ['test/math.test.ts'] }),
    })
    expect(runRes.status).toBe(200)
    const runData = await runRes.json() as { summary: { passed: boolean, passedFiles: number } }
    expect(runData.summary.passed).toBe(true)
    expect(runData.summary.passedFiles).toBe(1)

    const mutRes = await fetch(`${agent.url}/api/mutate`, {
      method: 'POST',
      headers: { 'Cookie': sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: ['src/math.ts'], maxMutantsPerFile: 5 }),
    })
    expect(mutRes.status).toBe(200)
    const mutData = await mutRes.json() as { summary: { total: number, killed: number, score: number } }
    expect(mutData.summary.total).toBeGreaterThanOrEqual(1)
    expect(mutData.summary.killed).toBe(mutData.summary.total)
    expect(mutData.summary.score).toBe(100)

    const pruneRes = await fetch(`${agent.url}/api/snapshots/prune`, {
      method: 'POST',
      headers: { 'Cookie': sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(pruneRes.status).toBe(200)
    const pruneData = await pruneRes.json() as { pruned: string[], audit: { orphanSnapshots: string[] } }
    expect(pruneData.pruned).toContain('test/__snapshots__/stale-orphan.snap')
    expect(pruneData.audit.orphanSnapshots.length).toBe(0)

    const editorRes = await fetch(`${agent.url}/api/open-editor`, {
      method: 'POST',
      headers: { 'Cookie': sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: 'test/math.test.ts', line: 4 }),
    })
    expect(editorRes.status).toBe(200)
    expect(openedEditors.length).toBe(1)
    expect(openedEditors[0]?.editor).toBe('zed')
    expect(openedEditors[0]?.line).toBe(4)
  })

  it('formats durations, pass rates, audit issues, and AI fix prompts cleanly', () => {
    expect(formatDuration(450)).toBe('450ms')
    expect(formatDuration(2340)).toBe('2.34s')
    expect(computePassRate([
      { file: 'a.test.ts', absPath: '/a', status: 'passed', durationMs: 10, flakeCount: 0, attempts: 1, exitCode: 0, stdout: '', stderr: '' },
      { file: 'b.test.ts', absPath: '/b', status: 'failed', durationMs: 20, flakeCount: 0, attempts: 1, exitCode: 1, stdout: '', stderr: 'boom' },
    ])).toBe(50)
    expect(computeAuditIssueCount({
      scannedFiles: 1,
      totalTests: 2,
      onlyMarkers: [{ file: 'a.test.ts', line: 1 }],
      skippedMarkers: [],
      todoMarkers: [],
      zeroAssertionTests: [],
      duplicateTitles: [],
      slowestFiles: [],
      flakyFiles: [],
      orphanSnapshots: ['x.snap'],
    })).toBe(2)

    const prompt = buildTestAiFixPrompt('demo', {
      file: 'test/a.test.ts',
      absPath: '/tmp/test/a.test.ts',
      status: 'failed',
      durationMs: 120,
      flakeCount: 0,
      attempts: 1,
      exitCode: 1,
      stdout: '',
      stderr: 'Expected 1 to be 2',
    })
    expect(prompt).toContain('test/a.test.ts')
    expect(prompt).toContain('Expected 1 to be 2')

    const mutPrompt = buildMutantAiFixPrompt('demo', {
      mutant: { id: 'm1', file: 'src/math.ts', line: 2, column: 10, mutator: 'GreaterOrEqual', original: '>=', replacement: '>' },
      status: 'survived',
      durationMs: 42,
    })
    expect(mutPrompt).toContain('src/math.ts:2:10')
    expect(mutPrompt).toContain('GreaterOrEqual')
  })
})
