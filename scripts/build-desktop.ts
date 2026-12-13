#!/usr/bin/env bun
/**
 * Build `Besting.app` for macOS using:
 *   1. Pure native stx screen bundle (`~/Code/Tools/stx`, ZERO HTML/WebView)
 *   2. Pure native Craft AppKit + zig-js host (`~/Code/Tools/craft`, ZERO WebKit)
 *   3. Compact Retina `AppIcon.icns` generated from `packages/desktop/assets/icon.png`
 *   4. Tiny native Mach-O launcher that boots the local Besting Desktop Agent + Craft host
 *
 * Usage:
 *   bun scripts/build-desktop.ts
 *   bun scripts/build-desktop.ts --launch
 *   bun scripts/build-desktop.ts --test-driver
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { buildOptimizedIcns } from '../packages/desktop/src/icons'

const root = path.resolve(import.meta.dir, '..')
const MIN_MACOS = '13.0'

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag)
}

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function resolveStxNativeModule(): string {
  if (process.env.STX_NATIVE_SRC)
    return path.resolve(root, process.env.STX_NATIVE_SRC)
  const localStx = path.join(os.homedir(), 'Code/Tools/stx/packages/stx/src/native/index.ts')
  if (fs.existsSync(localStx))
    return localStx
  throw new Error(`Could not locate stx native compiler at ${localStx}. Set STX_NATIVE_SRC to override.`)
}

function resolveCraftMacosModule(): string {
  if (process.env.CRAFT_MACOS_SRC)
    return path.resolve(root, process.env.CRAFT_MACOS_SRC)
  const localCraft = path.join(os.homedir(), 'Code/Tools/craft/packages/macos/src/index.ts')
  if (fs.existsSync(localCraft))
    return localCraft
  throw new Error(`Could not locate Craft macOS builder at ${localCraft}. Set CRAFT_MACOS_SRC to override.`)
}

function resolveSlimZigJs(): { source: string, library: string } | undefined {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const source = process.env.CRAFT_ZIG_JS_SOURCE
    ? path.resolve(process.env.CRAFT_ZIG_JS_SOURCE)
    : path.join(os.homedir(), 'Code/Libraries/zig-js')
  const library = process.env.CRAFT_ZIG_JS_LIB
    ? path.resolve(process.env.CRAFT_ZIG_JS_LIB)
    : path.join(os.homedir(), '.cache/craft/toolchain', `zig-js-slim-${arch}-macos.${MIN_MACOS}`, 'lib/libzig-js.a')
  if (fs.existsSync(library) && fs.existsSync(path.join(source, 'include/module.modulemap')))
    return { source, library }
  return undefined
}

function hostCacheKey(craftEntryPath: string, testDriver: boolean, slimLib?: string): string {
  const hash = createHash('sha256')
  hash.update(`besting-craft-v1:${MIN_MACOS}:${testDriver ? 'test-driver' : 'release'}`)
  if (slimLib && fs.existsSync(slimLib)) {
    const st = fs.statSync(slimLib)
    hash.update(`slim:${st.size}:${Math.floor(st.mtimeMs)}`)
  }
  const templates = path.join(path.dirname(craftEntryPath), '../templates')
  if (fs.existsSync(templates)) {
    for (const file of fs.readdirSync(templates).sort()) {
      const full = path.join(templates, file)
      if (fs.statSync(full).isFile())
        hash.update(fs.readFileSync(full))
    }
  }
  const sharedMutation = path.join(path.dirname(craftEntryPath), '../../ios/templates/CraftNativeMutation.swift')
  if (fs.existsSync(sharedMutation))
    hash.update(fs.readFileSync(sharedMutation))
  return hash.digest('hex').slice(0, 16)
}

function compileNativeLauncherStub(outExecutable: string, scratchDir: string): void {
  const stubC = path.join(scratchDir, 'besting-launcher-stub.c')
  const source = `
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int is_executable(const char *p) {
  return p != NULL && p[0] != '\\0' && access(p, X_OK) == 0;
}

static void find_bun(char *out, size_t out_len) {
  const char *env_bun = getenv("BESTING_BUN");
  if (is_executable(env_bun)) {
    snprintf(out, out_len, "%s", env_bun);
    return;
  }
  const char *home = getenv("HOME");
  if (home) {
    char candidate[PATH_MAX];
    snprintf(candidate, sizeof(candidate), "%s/.bun/bin/bun", home);
    if (is_executable(candidate)) {
      snprintf(out, out_len, "%s", candidate);
      return;
    }
  }
  const char *fallbacks[] = {
    "/opt/homebrew/bin/bun",
    "/usr/local/bin/bun",
    "/usr/bin/bun",
    NULL
  };
  for (int i = 0; fallbacks[i] != NULL; i++) {
    if (is_executable(fallbacks[i])) {
      snprintf(out, out_len, "%s", fallbacks[i]);
      return;
    }
  }
  snprintf(out, out_len, "bun");
}

int main(int argc, char **argv) {
  char self_path[PATH_MAX];
  uint32_t size = sizeof(self_path);
  if (_NSGetExecutablePath(self_path, &size) != 0) {
    fprintf(stderr, "Besting: failed to locate bundle executable path\\n");
    return 1;
  }
  char resolved[PATH_MAX];
  if (!realpath(self_path, resolved)) {
    snprintf(resolved, sizeof(resolved), "%s", self_path);
  }
  char *slash = strrchr(resolved, '/');
  if (slash) *slash = '\\0';
  slash = strrchr(resolved, '/');
  if (slash) *slash = '\\0';

  char launcher_js[PATH_MAX];
  snprintf(launcher_js, sizeof(launcher_js), "%s/Resources/agent-launcher.js", resolved);

  char bun_path[PATH_MAX];
  find_bun(bun_path, sizeof(bun_path));

  char **child_argv = (char **)calloc((size_t)(argc + 4), sizeof(char *));
  if (!child_argv) return 1;
  child_argv[0] = bun_path;
  child_argv[1] = "run";
  child_argv[2] = launcher_js;
  for (int i = 1; i < argc; i++) {
    child_argv[i + 2] = argv[i];
  }
  child_argv[argc + 2] = NULL;

  execvp(bun_path, child_argv);
  perror("Besting: failed to start Bun runtime for local desktop agent");
  return 127;
}
`
  fs.mkdirSync(scratchDir, { recursive: true })
  fs.writeFileSync(stubC, source, 'utf8')
  execFileSync('xcrun', ['clang', '-O2', '-Wall', '-o', outExecutable, stubC], { stdio: 'inherit' })
  execFileSync('xcrun', ['strip', '-x', outExecutable], { stdio: 'ignore' })
}

function buildInfoPlist(version: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Besting</string>
  <key>CFBundleExecutable</key>
  <string>Besting</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>org.stacksjs.besting</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Besting</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>${MIN_MACOS}</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
</dict>
</plist>
`
}

function assertPureNativeBinaries(binaries: string[]): void {
  for (const bin of binaries) {
    const linked = execFileSync('xcrun', ['otool', '-L', bin], { encoding: 'utf8' })
    if (/WebKit\.framework|JavaScriptCore\.framework/i.test(linked))
      throw new Error(`${path.basename(bin)} unexpectedly links WebKit or system JavaScriptCore:\n${linked}`)
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'darwin')
    throw new Error('Building Besting.app requires macOS.')

  const testDriver = hasFlag('--test-driver')
  const shouldLaunch = hasFlag('--launch')
  const outAppPath = path.resolve(root, argValue('--out') ?? 'dist/Besting.app')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string }
  const version = pkg.version ?? '0.1.0'

  const contentsDir = path.join(outAppPath, 'Contents')
  const macOsDir = path.join(contentsDir, 'MacOS')
  const resourcesDir = path.join(contentsDir, 'Resources')
  const scratchDir = path.join(root, '.craft-host-cache', 'scratch')

  fs.rmSync(outAppPath, { recursive: true, force: true })
  fs.mkdirSync(macOsDir, { recursive: true })
  fs.mkdirSync(resourcesDir, { recursive: true })

  // 1. Compile pure native stx screens (Main + Settings)
  const stxEntry = resolveStxNativeModule()
  const stxMod = await import(pathToFileURL(stxEntry).href) as {
    compileNativeBundle: (opts: {
      screens: Record<string, string>
      initialScreen: string
      minify: boolean
      outFile: string
      root: string
    }) => Promise<{ outFile: string }>
  }
  const nativeScreenOut = path.join(resourcesDir, 'native-screen.js')
  log('1/5 Compiling stx native screens (Main.stx, Settings.stx)...')
  await stxMod.compileNativeBundle({
    screens: {
      Main: path.join(root, 'packages/desktop/screens/Main.stx'),
      Settings: path.join(root, 'packages/desktop/screens/Settings.stx'),
    },
    initialScreen: 'Main',
    minify: true,
    outFile: nativeScreenOut,
    root,
  })

  // 2. Build or reuse cached pure Craft AppKit + zig-js host (`craft-runtime`)
  const craftEntry = resolveCraftMacosModule()
  const slimZigJs = resolveSlimZigJs()
  const cacheKey = hostCacheKey(craftEntry, testDriver, slimZigJs?.library)
  const hostCacheDir = path.join(root, '.craft-host-cache', cacheKey)
  const cachedHostBin = path.join(hostCacheDir, 'craft-native-macos')

  if (!fs.existsSync(cachedHostBin)) {
    log(`2/5 Building pure Craft AppKit + zig-js host (${testDriver ? 'test-driver' : 'release'})...`)
    const craftMod = await import(pathToFileURL(craftEntry).href) as {
      buildMacOSNative: (opts: {
        outdir: string
        nativeBundle: string
        zigJS?: { source: string, library: string }
        webkit?: boolean
        testDriver?: boolean
      }) => Promise<{ executable: string, bundle: string }>
    }
    await craftMod.buildMacOSNative({
      outdir: hostCacheDir,
      nativeBundle: nativeScreenOut,
      ...(slimZigJs ? { zigJS: slimZigJs } : {}),
      webkit: false,
      testDriver,
    })
  }
  else {
    log(`2/5 Reusing cached Craft AppKit host (${cacheKey})...`)
  }

  const hostOut = path.join(macOsDir, 'craft-runtime')
  fs.copyFileSync(cachedHostBin, hostOut)
  fs.chmodSync(hostOut, 0o755)

  // 3. Bundle local Besting Desktop Agent launcher & compile native Mach-O stub
  log('3/5 Bundling local Besting Desktop Agent + native Mach-O launcher...')
  const agentOut = path.join(resourcesDir, 'agent-launcher.js')
  const builtAgent = await Bun.build({
    entrypoints: [path.join(root, 'packages/desktop/src/launcher.ts')],
    target: 'bun',
    format: 'esm',
    minify: true,
    outdir: resourcesDir,
    naming: 'agent-launcher.js',
  })
  if (!builtAgent.success)
    throw new Error(`Bundling agent launcher failed: ${builtAgent.logs.map(l => l.message).join('; ')}`)
  if (!fs.existsSync(agentOut))
    throw new Error(`Expected agent launcher bundle at ${agentOut}`)

  const mainExecOut = path.join(macOsDir, 'Besting')
  compileNativeLauncherStub(mainExecOut, scratchDir)
  fs.chmodSync(mainExecOut, 0o755)

  // 4. Generate Retina AppIcon.icns, Info.plist, and craft-app.json
  log('4/5 Generating Retina AppIcon.icns, Info.plist, and craft-app.json...')
  const iconPng = path.join(root, 'packages/desktop/assets/icon.png')
  const iconIcns = path.join(resourcesDir, 'AppIcon.icns')
  buildOptimizedIcns(iconPng, iconIcns, path.join(scratchDir, 'icns'))

  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), buildInfoPlist(version), 'utf8')
  fs.writeFileSync(
    path.join(resourcesDir, 'craft-app.json'),
    `${JSON.stringify({
      title: 'Besting',
      route: 'Main',
      titlebarStyle: 'transparent',
      trafficLights: [16, 16],
      width: 1240,
      height: 800,
      minWidth: 960,
      minHeight: 620,
      session: true,
    }, null, 2)}\n`,
    'utf8',
  )

  // 5. Verify pure native (zero WebKit/JSC) & ad-hoc sign
  log('5/5 Verifying zero WebKit/JSC links and signing Besting.app...')
  assertPureNativeBinaries([mainExecOut, hostOut])
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', outAppPath], { stdio: 'ignore' })

  const hostSize = fs.statSync(hostOut).size
  const bundleSize = fs.statSync(nativeScreenOut).size
  const icnsSize = fs.statSync(iconIcns).size
  log(`\nBuilt ${outAppPath}`)
  log(`  craft-runtime:    ${formatMB(hostSize)} (pure AppKit + zig-js, zero WebKit)`)
  log(`  native-screen.js: ${formatMB(bundleSize)} (compiled stx screens)`)
  log(`  AppIcon.icns:     ${(icnsSize / 1024).toFixed(1)} KB`)

  if (shouldLaunch) {
    log('\nLaunching Besting.app...')
    execFileSync('open', [outAppPath], { stdio: 'inherit' })
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
