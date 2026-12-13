import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { startBestingDesktopAgent } from './agent'

function argValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

export async function launchBestingDesktop(argv: string[] = process.argv.slice(2)): Promise<number> {
  const appContents = path.resolve(import.meta.dir, '..')
  const macOsDir = path.join(appContents, 'MacOS')
  const resourcesDir = path.join(appContents, 'Resources')

  const craftRuntime = process.env.BESTING_CRAFT_RUNTIME
    ? path.resolve(process.env.BESTING_CRAFT_RUNTIME)
    : path.join(macOsDir, 'craft-runtime')
  const nativeBundle = process.env.BESTING_NATIVE_BUNDLE
    ? path.resolve(process.env.BESTING_NATIVE_BUNDLE)
    : path.join(resourcesDir, 'native-screen.js')

  if (!fs.existsSync(craftRuntime))
    throw new Error(`Craft AppKit host binary not found: ${craftRuntime}`)
  if (!fs.existsSync(nativeBundle))
    throw new Error(`Compiled stx native bundle not found: ${nativeBundle}`)

  const initialWorkspace = argValue(argv, '--workspace')
    || process.env.BESTING_WORKSPACE
    || process.cwd()

  const agent = startBestingDesktopAgent({
    port: 0,
    initialWorkspace,
    requireSession: true,
  })

  const runtimeArgs: string[] = [
    '--api-url',
    agent.url,
    '--native-bundle',
    nativeBundle,
    '--title',
    'Besting',
    '--route',
    'Main',
    '--titlebar-style',
    'transparent',
    '--traffic-lights',
    '16,16',
    '--width',
    '1240',
    '--height',
    '800',
    '--min-width',
    '960',
    '--min-height',
    '620',
  ]

  const testDir = argValue(argv, '--test-dir') || process.env.CRAFT_TEST_DIR
  if (testDir)
    runtimeArgs.push('--test-dir', testDir)

  const child = Bun.spawn([craftRuntime, ...runtimeArgs], {
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      BESTING_AGENT_URL: agent.url,
    },
  })

  let cleaned = false
  const cleanup = (): void => {
    if (cleaned)
      return
    cleaned = true
    try {
      child.kill('SIGTERM')
    }
    catch {}
    try {
      agent.stop()
    }
    catch {}
  }

  process.on('SIGINT', () => {
    cleanup()
    process.exit(130)
  })
  process.on('SIGTERM', () => {
    cleanup()
    process.exit(143)
  })
  process.on('exit', cleanup)

  const exitCode = await child.exited
  cleanup()
  return exitCode
}

if (import.meta.main) {
  launchBestingDesktop().then(
    code => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    },
  )
}
