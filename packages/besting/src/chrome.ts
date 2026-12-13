/**
 * macOS Chrome Updater Safety & Chrome-for-Testing Downloader (`besting/chrome`)
 *
 * On macOS, GoogleUpdater sends SIGTERM to running Google Chrome instances
 * ~30s into a test run when an update is pending. `prepareMacChrome()` creates
 * a fast APFS copy-on-write clone without updater keys and with its own bundle
 * ID, cached per Chrome version so reuse takes milliseconds.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'

const UPDATER_KEYS = ['KSProductID', 'KSUpdateURL', 'KSChannelID', 'KSVersion']
const PRIVATE_BUNDLE_ID = 'dev.stacks.besting.chrome'
const CFT_API_URL = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'

function bundleRootFromExecutable(exePath: string): string | null {
  const marker = '.app/Contents/MacOS/'
  const idx = exePath.indexOf(marker)
  if (idx === -1)
    return null
  return exePath.slice(0, idx + 4)
}

/** Check whether a macOS Chrome executable carries GoogleUpdater keys in Info.plist. */
export function chromeHasUpdater(chromeExecutable: string): boolean {
  if (process.platform !== 'darwin')
    return false
  const appRoot = bundleRootFromExecutable(chromeExecutable)
  if (!appRoot)
    return false
  const plistPath = path.join(appRoot, 'Contents', 'Info.plist')
  if (!fs.existsSync(plistPath))
    return false
  try {
    const raw = fs.readFileSync(plistPath, 'utf8')
    return UPDATER_KEYS.some(k => raw.includes(k))
  }
  catch {
    return false
  }
}

/**
 * Prepare an updater-free APFS clone of Chrome on macOS when the installed binary
 * carries GoogleUpdater keys. Returns the executable path to launch.
 */
export function prepareMacChrome(chromeExecutable: string): string {
  if (process.platform !== 'darwin' || !chromeHasUpdater(chromeExecutable))
    return chromeExecutable

  const appRoot = bundleRootFromExecutable(chromeExecutable)
  if (!appRoot)
    return chromeExecutable

  const exeName = path.basename(chromeExecutable)
  const plistPath = path.join(appRoot, 'Contents', 'Info.plist')
  const stat = fs.statSync(plistPath)
  const key = createHash('sha256').update(`${appRoot}:${stat.size}:${stat.mtimeMs}`).digest('hex').slice(0, 12)

  const cacheDir = path.join(os.tmpdir(), 'besting-mac-chrome', key)
  const clonedApp = path.join(cacheDir, 'BestingChrome.app')
  const clonedExe = path.join(clonedApp, 'Contents', 'MacOS', exeName)

  if (fs.existsSync(clonedExe))
    return clonedExe

  fs.mkdirSync(cacheDir, { recursive: true })
  const stageApp = path.join(cacheDir, `stage-${process.pid}.app`)
  try {
    fs.rmSync(stageApp, { recursive: true, force: true })
    // APFS clone (-c) is instant and takes ~0 extra disk space
    const copy = Bun.spawnSync(['cp', '-cR', appRoot, stageApp], { stdout: 'ignore', stderr: 'ignore' })
    if (copy.exitCode !== 0)
      return chromeExecutable

    const stagePlist = path.join(stageApp, 'Contents', 'Info.plist')
    for (const k of UPDATER_KEYS)
      Bun.spawnSync(['/usr/libexec/PlistBuddy', '-c', `Delete :${k}`, stagePlist], { stdout: 'ignore', stderr: 'ignore' })
    Bun.spawnSync(['/usr/libexec/PlistBuddy', '-c', `Set :CFBundleIdentifier ${PRIVATE_BUNDLE_ID}`, stagePlist], { stdout: 'ignore', stderr: 'ignore' })
    Bun.spawnSync(['codesign', '--force', '--deep', '--sign', '-', stageApp], { stdout: 'ignore', stderr: 'ignore' })
    const verify = Bun.spawnSync(['codesign', '--verify', '--deep', stageApp], { stdout: 'ignore', stderr: 'ignore' })
    if (verify.exitCode !== 0) {
      fs.rmSync(stageApp, { recursive: true, force: true })
      return chromeExecutable
    }

    if (!fs.existsSync(clonedApp))
      fs.renameSync(stageApp, clonedApp)
    else
      fs.rmSync(stageApp, { recursive: true, force: true })

    return fs.existsSync(clonedExe) ? clonedExe : chromeExecutable
  }
  catch {
    try {
      fs.rmSync(stageApp, { recursive: true, force: true })
    }
    catch {}
    return chromeExecutable
  }
}

export interface ChromeDownloadInfo {
  version: string
  platform: string
  url: string
}

/**
 * Resolve the official Chrome-for-Testing download URL for the current host platform.
 */
export async function resolveChromeForTestingDownload(): Promise<ChromeDownloadInfo> {
  const cftPlatform = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64')
    : process.platform === 'linux'
      ? 'linux64'
      : 'win64'

  const res = await fetch(CFT_API_URL)
  if (!res.ok)
    throw new Error(`Failed to fetch Chrome for Testing metadata: HTTP ${res.status}`)

  const data = await res.json() as {
    channels?: {
      Stable?: {
        version: string
        downloads?: {
          chrome?: Array<{ platform: string, url: string }>
        }
      }
    }
  }

  const stable = data.channels?.Stable
  const entry = stable?.downloads?.chrome?.find(d => d.platform === cftPlatform)
  if (!stable || !entry)
    throw new Error(`No Chrome for Testing download found for platform "${cftPlatform}".`)

  return { version: stable.version, platform: cftPlatform, url: entry.url }
}

/**
 * Download and extract Chrome for Testing into `~/.besting/chrome-for-testing/`.
 */
export async function downloadChromeForTesting(destRoot?: string): Promise<{ executablePath: string, version: string }> {
  const info = await resolveChromeForTestingDownload()
  const root = path.resolve(destRoot ?? path.join(os.homedir(), '.besting', 'chrome-for-testing', info.version))
  fs.mkdirSync(root, { recursive: true })

  const zipPath = path.join(root, `chrome-${info.platform}.zip`)
  const res = await fetch(info.url)
  if (!res.ok)
    throw new Error(`Failed to download Chrome for Testing: HTTP ${res.status}`)

  await Bun.write(zipPath, await res.arrayBuffer())
  const unzip = Bun.spawnSync(['unzip', '-qo', zipPath, '-d', root], { stdout: 'ignore', stderr: 'pipe' })
  fs.rmSync(zipPath, { force: true })
  if (unzip.exitCode !== 0)
    throw new Error(`Failed to extract Chrome for Testing: ${unzip.stderr.toString()}`)

  const exePath = process.platform === 'darwin'
    ? path.join(root, `chrome-${info.platform}`, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
    : process.platform === 'linux'
      ? path.join(root, `chrome-${info.platform}`, 'chrome')
      : path.join(root, `chrome-${info.platform}`, 'chrome.exe')

  return { executablePath: exePath, version: info.version }
}
