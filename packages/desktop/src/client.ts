/**
 * Browser/Native-safe client helpers, DTO types, Craft desktop bridge wrappers,
 * and AI fix-prompt formatters bundled directly into `Main.stx` and `Settings.stx`.
 */

export type PreferredEditor = 'cursor' | 'vscode' | 'zed' | 'antigravity' | 'system'

export interface DesktopSettingsDto {
  scanRoots: string[]
  preferredEditor: PreferredEditor
  defaultWorkers: number
  defaultIsolated: boolean
  autoRefreshSec: number
}

export interface WorkspaceSummaryDto {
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

export interface TestFileRowDto {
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

export interface MutantOutcomeDto {
  mutant: {
    id: string
    file: string
    line: number
    column: number
    mutator: string
    original: string
    replacement: string
  }
  status: 'killed' | 'survived' | 'timeout'
  durationMs: number
}

export interface MutationSummaryDto {
  total: number
  killed: number
  survived: number
  timedOut: number
  score: number
  passed: boolean
  outcomes: MutantOutcomeDto[]
}

export interface SuiteAuditDto {
  scannedFiles: number
  totalTests: number
  onlyMarkers: Array<{ file: string, line: number }>
  skippedMarkers: Array<{ file: string, line: number }>
  todoMarkers: Array<{ file: string, line: number }>
  zeroAssertionTests: Array<{ file: string, title: string, line: number }>
  duplicateTitles: Array<{ file: string, title: string }>
  slowestFiles: Array<{ file: string, durationMs: number }>
  flakyFiles: Array<{ file: string, flakeCount: number }>
  orphanSnapshots: string[]
}

export interface DoctorDto {
  bun: string
  platform: string
  arch: string
  chrome: string | null
  firefox: string | null
  hasStx: boolean
  hasCraft: boolean
  hasStacks: boolean
  hasConfig: boolean
}

export interface WorkspaceStateDto {
  workspace: WorkspaceSummaryDto
  running: boolean
  runningTask: string | null
  testFiles: TestFileRowDto[]
  lastRun: {
    passed: boolean
    exitCode: number
    totalFiles: number
    passedFiles: number
    failedFiles: number
    flakyFiles?: number
    durationMs: number
  } | null
  lastMutation: MutationSummaryDto | null
  audit: SuiteAuditDto
  doctor: DoctorDto
  gitChangedSources: string[]
  updatedAt: string
}

export interface NativeMenuItem {
  id?: string
  label?: string
  shortcut?: string
  icon?: string
  separator?: boolean
  disabled?: boolean
  checked?: boolean
}

export interface NativeMenuDefinition {
  title: string
  items: NativeMenuItem[]
}

function craftHandle(): Record<string, any> | null {
  return (globalThis as Record<string, any>).craft ?? null
}

function nativeBridge(): Record<string, any> | null {
  return (globalThis as Record<string, any>).__stxNativeBridge ?? null
}

export function getAppVersionLabel(): string {
  const bridge = nativeBridge()
  const ver = String(bridge?.appVersion ?? '').trim()
  const build = String(bridge?.appBuild ?? '').trim()
  if (ver && build)
    return `${ver} (${build})`
  return ver || '0.1.0'
}

export function getInitialWindowParam(key: string): string {
  try {
    const params = (globalThis as Record<string, any>).__stxNativeParams
    if (params && typeof params === 'object' && params[key] != null)
      return String(params[key])
  }
  catch {}
  return ''
}

export function readCraftStorage(key: string): string | null {
  try {
    const craft = craftHandle()
    if (typeof craft?.storage?.getSync === 'function') {
      const val = craft.storage.getSync(key)
      if (typeof val === 'string' && val.length > 0)
        return val
    }
    if (typeof craft?.storage?.get === 'function') {
      const val = craft.storage.get(key)
      if (typeof val === 'string' && val.length > 0)
        return val
    }
    if (typeof localStorage !== 'undefined')
      return localStorage.getItem(key)
  }
  catch {}
  return null
}

export function writeCraftStorage(key: string, value: string): void {
  try {
    const craft = craftHandle()
    if (typeof craft?.storage?.setSync === 'function')
      craft.storage.setSync(key, value)
    else if (typeof craft?.storage?.set === 'function')
      craft.storage.set(key, value)
    if (typeof localStorage !== 'undefined')
      localStorage.setItem(key, value)
  }
  catch {}
}

export function setNativeAppMenus(menus: NativeMenuDefinition[]): void {
  try {
    const fn = craftHandle()?.desktop?.setMenus
    if (typeof fn === 'function')
      void fn(menus)
  }
  catch {}
}

export function onDesktopCommand(handler: (id: string) => void): () => void {
  try {
    const register = craftHandle()?.desktop?.onCommand
    if (typeof register === 'function') {
      const stop = register(handler)
      if (typeof stop === 'function')
        return stop
    }
  }
  catch {}
  return () => {}
}

export function onDesktopMessage(handler: (message: Record<string, any>, from: string) => void): () => void {
  try {
    const register = craftHandle()?.desktop?.onMessage
    if (typeof register === 'function') {
      const stop = register((msg: unknown, from: string) => {
        if (msg && typeof msg === 'object')
          handler(msg as Record<string, any>, from || '')
      })
      if (typeof stop === 'function')
        return stop
    }
  }
  catch {}
  return () => {}
}

export function notifyOtherWindows(payload: Record<string, unknown>): void {
  try {
    const post = craftHandle()?.desktop?.post
    if (typeof post === 'function')
      void post(payload)
  }
  catch {}
}

export function openNativeSettingsWindow(pane?: string): boolean {
  try {
    const desktop = craftHandle()?.desktop
    if (typeof desktop?.openWindow === 'function') {
      void desktop.openWindow({
        name: 'settings',
        route: 'Settings',
        title: 'Besting Settings',
        titlebarStyle: 'transparent',
        width: 780,
        height: 560,
        minWidth: 660,
        minHeight: 460,
        ...(pane ? { params: { pane } } : {}),
      })
      if (pane)
        notifyOtherWindows({ type: 'besting:settings-pane', pane })
      return true
    }
  }
  catch {}
  return false
}

export async function copyToClipboard(text: string): Promise<boolean> {
  const value = String(text ?? '')
  if (!value)
    return false
  try {
    const clip = craftHandle()?.clipboard
    if (typeof clip?.write === 'function') {
      await clip.write(value)
      return true
    }
    if (typeof clip?.setString === 'function') {
      await clip.setString(value)
      return true
    }
    if (typeof clip?.writeText === 'function') {
      await clip.writeText(value)
      return true
    }
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(value)
      return true
    }
  }
  catch {}
  return false
}

export async function apiGet<T>(endpoint: string): Promise<T> {
  const res = await fetch(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  })
  const data = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok)
    throw new Error(String(data.error ?? `Request failed (${res.status})`))
  return data as T
}

export async function apiPost<T>(endpoint: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok)
    throw new Error(String(data.error ?? `Request failed (${res.status})`))
  return data as T
}

export async function apiDelete<T>(endpoint: string): Promise<T> {
  const res = await fetch(endpoint, {
    method: 'DELETE',
    headers: { Accept: 'application/json' },
  })
  const data = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok)
    throw new Error(String(data.error ?? `Request failed (${res.status})`))
  return data as T
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0)
    return '0ms'
  if (ms < 1000)
    return `${Math.round(ms)}ms`
  if (ms < 60_000)
    return `${(ms / 1000).toFixed(2)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

export function formatRelativeTime(iso?: string): string {
  if (!iso)
    return 'Not yet run'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts))
    return 'Recently'
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diffSec < 10)
    return 'Just now'
  if (diffSec < 60)
    return `${diffSec}s ago`
  if (diffSec < 3600)
    return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86_400)
    return `${Math.floor(diffSec / 3600)}h ago`
  return `${Math.floor(diffSec / 86_400)}d ago`
}

export function computePassRate(files: TestFileRowDto[]): number {
  const executed = files.filter(f => f.status !== 'unrun')
  if (executed.length === 0)
    return 100
  const passing = executed.filter(f => f.status === 'passed' || f.status === 'flaky').length
  return Math.round((passing / executed.length) * 100)
}

export function computeAuditIssueCount(audit: SuiteAuditDto | null): number {
  if (!audit)
    return 0
  return (
    audit.onlyMarkers.length
    + audit.zeroAssertionTests.length
    + audit.duplicateTitles.length
    + audit.orphanSnapshots.length
  )
}

export function shortenPath(fullPath: string): string {
  return fullPath.replace(/^\/Users\/[^/]+/, '~')
}

export function readEventText(event: unknown): string {
  if (typeof event === 'string')
    return event
  if (!event || typeof event !== 'object')
    return ''
  const record = event as Record<string, unknown>
  if (typeof record.text === 'string')
    return record.text
  if (typeof record.value === 'string')
    return record.value
  const target = record.target as Record<string, unknown> | undefined
  if (target && typeof target.value === 'string')
    return target.value
  return ''
}

export function buildTestAiFixPrompt(workspaceName: string, row: TestFileRowDto): string {
  const output = (row.stderr || row.stdout || '').trim().slice(0, 3500)
  return [
    `Fix the failing test file in workspace \`${workspaceName}\`:`,
    ``,
    `- File: \`${row.file}\``,
    `- Status: ${row.status} (exit ${row.exitCode ?? 'unknown'}, ${formatDuration(row.durationMs)})`,
    row.leakWarning ? `- Resource Warning: ${row.leakWarning}` : '',
    ``,
    `Output:`,
    '```',
    output || '(no output captured)',
    '```',
    ``,
    `Diagnose the root cause and fix the implementation or test cleanly.`,
  ].filter(Boolean).join('\n')
}

export function buildMutantAiFixPrompt(workspaceName: string, outcome: MutantOutcomeDto): string {
  const m = outcome.mutant
  return [
    `Kill the surviving mutant in workspace \`${workspaceName}\`:`,
    ``,
    `- Source: \`${m.file}:${m.line}:${m.column}\``,
    `- Mutator: \`${m.mutator}\``,
    `- Mutation: \`${m.original}\` -> \`${m.replacement}\``,
    ``,
    `Write a focused unit test that fails when this mutation is applied and passes on the original code.`,
  ].join('\n')
}
