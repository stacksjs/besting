import type { SuiteAuditReport } from '../../besting/src/audit'
import type { MutationSummary } from '../../besting/src/mutate'
import type { DoctorReport, FileRunSummary, RunSummary } from '../../besting/src/runner'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { auditTestSuite, pruneOrphanSnapshots } from '../../besting/src/audit'
import { getGitChangedFiles } from '../../besting/src/graph'
import { runMutationTesting } from '../../besting/src/mutate'
import { loadRunCache, runBesting, runDoctor, runInit } from '../../besting/src/runner'

export type PreferredEditor = 'cursor' | 'vscode' | 'zed' | 'antigravity' | 'system'

export interface DesktopSettings {
  scanRoots: string[]
  preferredEditor: PreferredEditor
  defaultWorkers: number
  defaultIsolated: boolean
  autoRefreshSec: number
}

export interface WorkspaceSummary {
  id: string
  name: string
  path: string
  hasConfig: boolean
  hasStx: boolean
  hasCraft: boolean
  hasStacks: boolean
  testFileCount: number
  lastRunAt?: string
  lastPassRate?: number
  lastFailedCount?: number
}

export interface TestFileRow {
  file: string
  absPath: string
  status: 'passed' | 'failed' | 'flaky' | 'unrun'
  durationMs: number
  flakeCount: number
  attempts: number
  exitCode: number | null
  stdout: string
  stderr: string
  leakWarning?: string
}

export interface WorkspaceStateResponse {
  workspace: WorkspaceSummary
  running: boolean
  runningTask: string | null
  testFiles: TestFileRow[]
  lastRun: RunSummary | null
  lastMutation: MutationSummary | null
  audit: SuiteAuditReport
  doctor: DoctorReport
  gitChangedSources: string[]
  updatedAt: string
}

export interface PersistedDesktopConfig {
  activeWorkspace: string
  savedWorkspaces: string[]
  settings: DesktopSettings
}

export interface DesktopAgentOptions {
  port?: number
  hostname?: string
  initialWorkspace?: string
  configPath?: string
  requireSession?: boolean
  openEditorCommand?: (args: { editor: PreferredEditor, file: string, line?: number }) => Promise<boolean>
}

export interface DesktopAgentHandle {
  url: string
  port: number
  sessionCookieName: string
  stop: () => void
}

const SESSION_COOKIE_NAME = 'besting_native_session'
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache', '.besting', 'coverage', 'storage', 'zig-cache', '.zig-cache', 'zig-out', 'target'])

function defaultSettings(): DesktopSettings {
  return {
    scanRoots: ['~/Code/Tools', '~/Code/Apps', '~/Code'],
    preferredEditor: 'cursor',
    defaultWorkers: 2,
    defaultIsolated: false,
    autoRefreshSec: 0,
  }
}

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~')
    return os.homedir()
  if (trimmed.startsWith('~/'))
    return path.join(os.homedir(), trimmed.slice(2))
  return path.resolve(trimmed)
}

function makeWorkspaceId(absPath: string): string {
  return absPath.replaceAll('\\', '/').toLowerCase()
}

function walkTestFiles(rootDir: string, maxFiles: number = 400): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (out.length >= maxFiles || depth > 5 || !fs.existsSync(dir))
      return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= maxFiles)
        break
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.'))
        continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory())
        walk(full, depth + 1)
      else if (TEST_FILE_RE.test(entry.name))
        out.push(full)
    }
  }
  walk(rootDir, 0)
  out.sort()
  return out
}

function walkSourceFiles(rootDir: string, maxFiles: number = 100): string[] {
  const out: string[] = []
  const candidates = [path.join(rootDir, 'src'), path.join(rootDir, 'packages')]
  const roots = candidates.filter(dir => fs.existsSync(dir))
  const startDirs = roots.length > 0 ? roots : [rootDir]

  const walk = (dir: string, depth: number): void => {
    if (out.length >= maxFiles || depth > 4 || !fs.existsSync(dir))
      return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= maxFiles)
        break
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.') || entry.name === 'test' || entry.name === 'tests' || entry.name === '__tests__')
        continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      }
      else if (SOURCE_FILE_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        out.push(path.relative(rootDir, full).replaceAll('\\', '/'))
      }
    }
  }

  for (const dir of startDirs)
    walk(dir, 0)
  out.sort()
  return out
}

function inspectWorkspace(absPath: string, lastRun?: RunSummary): WorkspaceSummary {
  const resolved = path.resolve(absPath)
  const pkgPath = path.join(resolved, 'package.json')
  let pkgText = ''
  let pkgName = ''
  if (fs.existsSync(pkgPath)) {
    try {
      pkgText = fs.readFileSync(pkgPath, 'utf8')
      const parsed = JSON.parse(pkgText) as { name?: string }
      if (typeof parsed.name === 'string' && parsed.name.trim())
        pkgName = parsed.name.trim()
    }
    catch {}
  }

  const hasConfig = ['besting.config.ts', 'besting.config.js', 'besting.config.json', '.config/besting.ts']
    .some(f => fs.existsSync(path.join(resolved, f)))
  const testFiles = walkTestFiles(resolved, 250)
  const cache = loadRunCache(resolved)

  let lastPassRate: number | undefined
  let lastFailedCount: number | undefined
  let lastRunAt: string | undefined

  if (lastRun) {
    lastRunAt = new Date().toISOString()
    lastFailedCount = lastRun.failedFiles
    lastPassRate = lastRun.totalFiles > 0 ? Math.round((lastRun.passedFiles / lastRun.totalFiles) * 100) : 100
  }
  else if (cache.updatedAt) {
    lastRunAt = cache.updatedAt
    lastFailedCount = cache.lastFailed.length
    const knownCount = Math.max(Object.keys(cache.durations).length, testFiles.length)
    if (knownCount > 0) {
      const passedEst = Math.max(0, knownCount - lastFailedCount)
      lastPassRate = Math.round((passedEst / knownCount) * 100)
    }
  }

  return {
    id: makeWorkspaceId(resolved),
    name: pkgName || path.basename(resolved),
    path: resolved,
    hasConfig,
    hasStx: pkgText.includes('@stacksjs/stx') || fs.existsSync(path.join(resolved, 'stx.config.ts')),
    hasCraft: pkgText.includes('craft') || fs.existsSync(path.join(resolved, 'craft.toml')),
    hasStacks: fs.existsSync(path.join(resolved, 'buddy')) || pkgText.includes('@stacksjs/'),
    testFileCount: testFiles.length,
    ...(lastRunAt ? { lastRunAt } : {}),
    ...(lastPassRate !== undefined ? { lastPassRate } : {}),
    ...(lastFailedCount !== undefined ? { lastFailedCount } : {}),
  }
}

function isTestableProjectDir(dirPath: string): boolean {
  if (!fs.existsSync(dirPath))
    return false
  if (['besting.config.ts', 'besting.config.js', '.config/besting.ts'].some(f => fs.existsSync(path.join(dirPath, f))))
    return true
  if (!fs.existsSync(path.join(dirPath, 'package.json')))
    return false
  return walkTestFiles(dirPath, 1).length > 0
}

function discoverWorkspaces(
  scanRoots: string[],
  savedWorkspaces: string[],
  initialWorkspace: string,
  runCacheMap: Map<string, RunSummary>,
): WorkspaceSummary[] {
  const seen = new Set<string>()
  const orderedPaths: string[] = []

  const addCandidate = (dir: string): void => {
    const resolved = path.resolve(dir)
    if (seen.has(resolved) || !fs.existsSync(resolved))
      return
    try {
      if (!fs.statSync(resolved).isDirectory())
        return
    }
    catch {
      return
    }
    seen.add(resolved)
    orderedPaths.push(resolved)
  }

  addCandidate(initialWorkspace)
  for (const saved of savedWorkspaces)
    addCandidate(expandHomePath(saved))

  for (const rawRoot of scanRoots) {
    const rootDir = expandHomePath(rawRoot)
    if (!fs.existsSync(rootDir))
      continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true })
    }
    catch {
      continue
    }
    for (const entry of entries) {
      if (orderedPaths.length >= 28)
        break
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name))
        continue
      const candidate = path.join(rootDir, entry.name)
      if (!seen.has(candidate) && isTestableProjectDir(candidate))
        addCandidate(candidate)
    }
  }

  return orderedPaths.map(p => inspectWorkspace(p, runCacheMap.get(p)))
}

function readPersistedConfig(configPath: string, initialWorkspace: string): PersistedDesktopConfig {
  const fallback: PersistedDesktopConfig = {
    activeWorkspace: path.resolve(initialWorkspace),
    savedWorkspaces: [path.resolve(initialWorkspace)],
    settings: defaultSettings(),
  }
  if (!fs.existsSync(configPath))
    return fallback
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<PersistedDesktopConfig>
    const settings: DesktopSettings = {
      scanRoots: Array.isArray(parsed.settings?.scanRoots) && parsed.settings.scanRoots.length > 0
        ? parsed.settings.scanRoots.map(String)
        : defaultSettings().scanRoots,
      preferredEditor: (parsed.settings?.preferredEditor ?? 'cursor') as PreferredEditor,
      defaultWorkers: Math.min(Math.max(Number(parsed.settings?.defaultWorkers ?? 2), 1), 2),
      defaultIsolated: Boolean(parsed.settings?.defaultIsolated),
      autoRefreshSec: Math.max(0, Number(parsed.settings?.autoRefreshSec ?? 0)),
    }
    const active = typeof parsed.activeWorkspace === 'string' && fs.existsSync(parsed.activeWorkspace)
      ? path.resolve(parsed.activeWorkspace)
      : fallback.activeWorkspace
    const saved = Array.isArray(parsed.savedWorkspaces)
      ? parsed.savedWorkspaces.map(p => path.resolve(String(p))).filter(p => fs.existsSync(p))
      : fallback.savedWorkspaces
    if (!saved.includes(active))
      saved.unshift(active)
    return { activeWorkspace: active, savedWorkspaces: saved, settings }
  }
  catch {
    return fallback
  }
}

function writePersistedConfig(configPath: string, config: PersistedDesktopConfig): void {
  try {
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  }
  catch {}
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!cookieHeader)
    return out
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1)
      continue
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key)
      out[key] = val
  }
  return out
}

function jsonResponse(payload: unknown, status: number = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  })
}

async function defaultOpenInEditor(args: { editor: PreferredEditor, file: string, line?: number }): Promise<boolean> {
  const target = args.line && args.line > 0 ? `${args.file}:${args.line}` : args.file
  const candidates: Array<{ cmd: string, args: string[] }> = []

  if (args.editor === 'cursor')
    candidates.push({ cmd: 'cursor', args: ['--goto', target] })
  else if (args.editor === 'vscode')
    candidates.push({ cmd: 'code', args: ['--goto', target] })
  else if (args.editor === 'zed')
    candidates.push({ cmd: 'zed', args: [target] })
  else if (args.editor === 'antigravity')
    candidates.push({ cmd: 'agy', args: ['--goto', target] })

  candidates.push({ cmd: 'open', args: [args.file] })

  for (const candidate of candidates) {
    try {
      const proc = Bun.spawn([candidate.cmd, ...candidate.args], {
        stdout: 'ignore',
        stderr: 'ignore',
      })
      const code = await proc.exited
      if (code === 0)
        return true
    }
    catch {}
  }
  return false
}

function buildTestFileRows(workspacePath: string, lastRun: RunSummary | null): TestFileRow[] {
  const absFiles = walkTestFiles(workspacePath, 400)
  const cache = loadRunCache(workspacePath)
  const failedSet = new Set(cache.lastFailed)
  const lastRunByFile = new Map<string, FileRunSummary>()
  if (lastRun) {
    for (const f of lastRun.files)
      lastRunByFile.set(f.file.replaceAll('\\', '/'), f)
  }

  const rows: TestFileRow[] = []
  const seen = new Set<string>()

  for (const abs of absFiles) {
    const rel = path.relative(workspacePath, abs).replaceAll('\\', '/')
    seen.add(rel)
    const runInfo = lastRunByFile.get(rel)
    const flakeCount = cache.flaky[rel] ?? 0

    let status: TestFileRow['status'] = 'unrun'
    if (runInfo) {
      status = runInfo.passed ? (runInfo.flaky ? 'flaky' : 'passed') : 'failed'
    }
    else if (failedSet.has(rel)) {
      status = 'failed'
    }
    else if (flakeCount > 0) {
      status = 'flaky'
    }
    else if (cache.durations[rel] !== undefined) {
      status = 'passed'
    }

    rows.push({
      file: rel,
      absPath: abs,
      status,
      durationMs: Math.round(runInfo?.durationMs ?? cache.durations[rel] ?? 0),
      flakeCount,
      attempts: runInfo?.attempts ?? 1,
      exitCode: runInfo ? runInfo.exitCode : (status === 'passed' ? 0 : null),
      stdout: runInfo?.stdout ?? '',
      stderr: runInfo?.stderr ?? '',
      ...(runInfo?.leakWarning ? { leakWarning: runInfo.leakWarning } : {}),
    })
  }

  for (const [rel, runInfo] of lastRunByFile) {
    if (seen.has(rel))
      continue
    rows.push({
      file: rel,
      absPath: path.resolve(workspacePath, rel),
      status: runInfo.passed ? (runInfo.flaky ? 'flaky' : 'passed') : 'failed',
      durationMs: Math.round(runInfo.durationMs),
      flakeCount: cache.flaky[rel] ?? 0,
      attempts: runInfo.attempts ?? 1,
      exitCode: runInfo.exitCode,
      stdout: runInfo.stdout,
      stderr: runInfo.stderr,
      ...(runInfo.leakWarning ? { leakWarning: runInfo.leakWarning } : {}),
    })
  }

  return rows
}

/**
 * Start the local loopback Besting Desktop Agent that powers the pure native
 * Craft + stx macOS app (`Besting.app`).
 */
export function startBestingDesktopAgent(options: DesktopAgentOptions = {}): DesktopAgentHandle {
  const hostname = options.hostname ?? '127.0.0.1'
  const port = options.port ?? 0
  const initialWorkspace = path.resolve(options.initialWorkspace ?? process.cwd())
  const configPath = options.configPath ?? path.join(os.homedir(), '.config', 'besting', 'desktop.json')
  const requireSession = options.requireSession ?? true
  const openEditor = options.openEditorCommand ?? defaultOpenInEditor

  const sessionToken = randomBytes(24).toString('hex')
  let persisted = readPersistedConfig(configPath, initialWorkspace)

  const lastRuns = new Map<string, RunSummary>()
  const lastMutations = new Map<string, MutationSummary>()
  const lastAudits = new Map<string, SuiteAuditReport>()
  let runningTask: string | null = null
  let cachedWorkspaces: WorkspaceSummary[] = discoverWorkspaces(
    persisted.settings.scanRoots,
    persisted.savedWorkspaces,
    initialWorkspace,
    lastRuns,
  )

  const resolveWorkspacePath = (raw?: string | null): string => {
    if (raw && raw.trim()) {
      const candidate = expandHomePath(raw)
      if (fs.existsSync(candidate))
        return candidate
    }
    return persisted.activeWorkspace
  }

  const refreshWorkspaces = (): WorkspaceSummary[] => {
    cachedWorkspaces = discoverWorkspaces(
      persisted.settings.scanRoots,
      persisted.savedWorkspaces,
      initialWorkspace,
      lastRuns,
    )
    return cachedWorkspaces
  }

  const buildState = async (workspacePath: string): Promise<WorkspaceStateResponse> => {
    const abs = path.resolve(workspacePath)
    const lastRun = lastRuns.get(abs) ?? null
    const audit = lastAudits.get(abs) ?? auditTestSuite(abs)
    lastAudits.set(abs, audit)
    const doctor = runDoctor(abs)
    const testFiles = buildTestFileRows(abs, lastRun)

    let gitChangedSources: string[] = []
    try {
      const changed = await getGitChangedFiles(abs)
      gitChangedSources = changed
        .map((f: string) => path.isAbsolute(f) ? path.relative(abs, f).replaceAll('\\', '/') : f.replaceAll('\\', '/'))
        .filter((f: string) => !f.startsWith('..') && SOURCE_FILE_RE.test(f) && !TEST_FILE_RE.test(f) && !f.endsWith('.d.ts'))
        .slice(0, 20)
    }
    catch {}
    if (gitChangedSources.length === 0)
      gitChangedSources = walkSourceFiles(abs, 16)

    return {
      workspace: inspectWorkspace(abs, lastRun ?? undefined),
      running: runningTask !== null,
      runningTask,
      testFiles,
      lastRun,
      lastMutation: lastMutations.get(abs) ?? null,
      audit,
      doctor,
      gitChangedSources,
      updatedAt: new Date().toISOString(),
    }
  }

  const isAuthorized = (req: Request): boolean => {
    if (!requireSession)
      return true
    const cookies = parseCookies(req.headers.get('cookie'))
    return cookies[SESSION_COOKIE_NAME] === sessionToken
  }

  const server = Bun.serve({
    hostname,
    port,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url)
      const pathname = url.pathname

      if (pathname === '/health') {
        return jsonResponse({
          ok: true,
          service: 'besting-desktop',
          pid: process.pid,
          workspace: persisted.activeWorkspace,
        })
      }

      if (pathname === '/native/session') {
        return jsonResponse(
          { ok: true },
          200,
          {
            'Set-Cookie': `${SESSION_COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          },
        )
      }

      if (!isAuthorized(req)) {
        return jsonResponse({ error: 'Unauthorized: missing native session cookie.' }, 401)
      }

      if (pathname === '/api/workspaces' && req.method === 'GET') {
        return jsonResponse({
          workspaces: cachedWorkspaces,
          activeWorkspace: persisted.activeWorkspace,
          settings: persisted.settings,
        })
      }

      if (pathname === '/api/workspaces/scan' && req.method === 'POST') {
        const workspaces = refreshWorkspaces()
        return jsonResponse({
          workspaces,
          activeWorkspace: persisted.activeWorkspace,
          settings: persisted.settings,
        })
      }

      if (pathname === '/api/workspaces/select' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as { path?: string }
        const target = resolveWorkspacePath(body.path)
        if (!fs.existsSync(target) || !fs.statSync(target).isDirectory())
          return jsonResponse({ error: `Workspace directory does not exist: ${String(body.path ?? '')}` }, 400)
        persisted.activeWorkspace = target
        if (!persisted.savedWorkspaces.includes(target))
          persisted.savedWorkspaces.unshift(target)
        writePersistedConfig(configPath, persisted)
        const workspaces = refreshWorkspaces()
        return jsonResponse({
          workspaces,
          activeWorkspace: persisted.activeWorkspace,
          state: await buildState(target),
        })
      }

      if (pathname === '/api/workspaces/add' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as { path?: string }
        if (!body.path || !body.path.trim())
          return jsonResponse({ error: 'Workspace path is required.' }, 400)
        const target = expandHomePath(body.path)
        if (!fs.existsSync(target) || !fs.statSync(target).isDirectory())
          return jsonResponse({ error: `Directory not found: ${target}` }, 400)
        if (!persisted.savedWorkspaces.includes(target))
          persisted.savedWorkspaces.unshift(target)
        persisted.activeWorkspace = target
        writePersistedConfig(configPath, persisted)
        const workspaces = refreshWorkspaces()
        return jsonResponse({
          workspaces,
          activeWorkspace: persisted.activeWorkspace,
          state: await buildState(target),
        })
      }

      if (pathname === '/api/workspaces' && req.method === 'DELETE') {
        const raw = url.searchParams.get('path')
        if (!raw)
          return jsonResponse({ error: 'Query parameter `path` is required.' }, 400)
        const target = expandHomePath(raw)
        persisted.savedWorkspaces = persisted.savedWorkspaces.filter(p => p !== target)
        if (persisted.activeWorkspace === target)
          persisted.activeWorkspace = persisted.savedWorkspaces[0] ?? initialWorkspace
        writePersistedConfig(configPath, persisted)
        const workspaces = refreshWorkspaces()
        return jsonResponse({
          workspaces,
          activeWorkspace: persisted.activeWorkspace,
        })
      }

      if (pathname === '/api/settings' && req.method === 'GET') {
        return jsonResponse({ settings: persisted.settings })
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as Partial<DesktopSettings>
        persisted = {
          ...persisted,
          settings: {
            scanRoots: Array.isArray(body.scanRoots) && body.scanRoots.length > 0
              ? body.scanRoots.map(s => String(s).trim()).filter(Boolean)
              : persisted.settings.scanRoots,
            preferredEditor: (body.preferredEditor ?? persisted.settings.preferredEditor) as PreferredEditor,
            defaultWorkers: body.defaultWorkers !== undefined
              ? Math.min(Math.max(Number(body.defaultWorkers), 1), 2)
              : persisted.settings.defaultWorkers,
            defaultIsolated: body.defaultIsolated !== undefined
              ? Boolean(body.defaultIsolated)
              : persisted.settings.defaultIsolated,
            autoRefreshSec: body.autoRefreshSec !== undefined
              ? Math.max(0, Math.round(Number(body.autoRefreshSec)))
              : persisted.settings.autoRefreshSec,
          },
        }
        writePersistedConfig(configPath, persisted)
        const workspaces = refreshWorkspaces()
        return jsonResponse({ settings: persisted.settings, workspaces })
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        const workspace = resolveWorkspacePath(url.searchParams.get('workspace'))
        return jsonResponse(await buildState(workspace))
      }

      if (pathname === '/api/run' && req.method === 'POST') {
        if (runningTask)
          return jsonResponse({ error: `Another task is already running (${runningTask}).` }, 409)
        const body = await req.json().catch(() => ({})) as {
          workspace?: string
          patterns?: string[]
          changed?: boolean
          failedOnly?: boolean
          isolated?: boolean
          filter?: string
          workers?: number
        }
        const workspace = resolveWorkspacePath(body.workspace)
        runningTask = body.changed
          ? 'Running changed tests'
          : (body.patterns && body.patterns.length === 1 ? `Running ${body.patterns[0]}` : 'Running test suite')

        try {
          const summary = await runBesting({
            cwd: workspace,
            patterns: body.patterns,
            changed: body.changed,
            failedOnly: body.failedOnly,
            isolated: body.isolated ?? persisted.settings.defaultIsolated,
            filter: body.filter,
            workers: Math.min(Math.max(body.workers ?? persisted.settings.defaultWorkers, 1), 2),
            reporter: 'silent',
          })
          lastRuns.set(workspace, summary)
          lastAudits.set(workspace, auditTestSuite(workspace))
          refreshWorkspaces()
          return jsonResponse({
            summary,
            state: await buildState(workspace),
          })
        }
        catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500)
        }
        finally {
          runningTask = null
        }
      }

      if (pathname === '/api/mutate' && req.method === 'POST') {
        if (runningTask)
          return jsonResponse({ error: `Another task is already running (${runningTask}).` }, 409)
        const body = await req.json().catch(() => ({})) as {
          workspace?: string
          files?: string[]
          maxMutantsPerFile?: number
          timeoutMs?: number
        }
        const workspace = resolveWorkspacePath(body.workspace)
        let targetFiles = Array.isArray(body.files) ? body.files.filter(Boolean) : []
        if (targetFiles.length === 0) {
          try {
            const changed = await getGitChangedFiles(workspace)
            targetFiles = changed
              .map((f: string) => path.isAbsolute(f) ? path.relative(workspace, f).replaceAll('\\', '/') : f.replaceAll('\\', '/'))
              .filter((f: string) => !f.startsWith('..') && SOURCE_FILE_RE.test(f) && !TEST_FILE_RE.test(f) && !f.endsWith('.d.ts'))
              .slice(0, 3)
          }
          catch {}
        }
        if (targetFiles.length === 0)
          targetFiles = walkSourceFiles(workspace, 2)
        if (targetFiles.length === 0)
          return jsonResponse({ error: 'No source files found to mutate in this workspace.' }, 400)

        runningTask = `Mutating ${targetFiles.length} file(s)`
        try {
          const summary = await runMutationTesting({
            cwd: workspace,
            files: targetFiles,
            maxMutantsPerFile: Math.min(Math.max(body.maxMutantsPerFile ?? 18, 1), 40),
            timeoutMs: Math.min(Math.max(body.timeoutMs ?? 8000, 1000), 20_000),
          })
          lastMutations.set(workspace, summary)
          return jsonResponse({
            summary,
            files: targetFiles,
            state: await buildState(workspace),
          })
        }
        catch (err) {
          return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500)
        }
        finally {
          runningTask = null
        }
      }

      if (pathname === '/api/audit' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as { workspace?: string }
        const workspace = resolveWorkspacePath(body.workspace)
        const audit = auditTestSuite(workspace)
        lastAudits.set(workspace, audit)
        return jsonResponse({ audit, state: await buildState(workspace) })
      }

      if (pathname === '/api/snapshots/prune' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as { workspace?: string, dryRun?: boolean }
        const workspace = resolveWorkspacePath(body.workspace)
        const pruned = pruneOrphanSnapshots(workspace, Boolean(body.dryRun))
        const audit = auditTestSuite(workspace)
        lastAudits.set(workspace, audit)
        return jsonResponse({ pruned, audit, state: await buildState(workspace) })
      }

      if (pathname === '/api/init' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as { workspace?: string }
        const workspace = resolveWorkspacePath(body.workspace)
        const result = runInit(workspace)
        refreshWorkspaces()
        return jsonResponse({ ...result, state: await buildState(workspace) })
      }

      if (pathname === '/api/open-editor' && req.method === 'POST') {
        const body = await req.json().catch(() => ({})) as {
          file?: string
          workspace?: string
          line?: number
          editor?: PreferredEditor
        }
        if (!body.file || !body.file.trim())
          return jsonResponse({ error: 'File path is required.' }, 400)
        const workspace = resolveWorkspacePath(body.workspace)
        const absFile = path.isAbsolute(body.file) ? body.file : path.resolve(workspace, body.file)
        if (!fs.existsSync(absFile))
          return jsonResponse({ error: `File not found: ${absFile}` }, 404)
        const opened = await openEditor({
          editor: body.editor ?? persisted.settings.preferredEditor,
          file: absFile,
          line: body.line,
        })
        return jsonResponse({ ok: opened, file: absFile })
      }

      return jsonResponse({ error: `Unknown desktop agent route: ${pathname}` }, 404)
    },
  })

  const boundPort = server.port ?? port
  return {
    url: `http://${hostname}:${boundPort}`,
    port: boundPort,
    sessionCookieName: SESSION_COOKIE_NAME,
    stop(): void {
      server.stop(true)
    },
  }
}
