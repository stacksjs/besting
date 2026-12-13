import type { BestingConfig } from './types'
import { resolve } from 'node:path'
import process from 'node:process'
import { loadConfig as loadBunfigConfig } from 'bunfig'

/**
 * Default configuration for Besting.
 */
export const defaultConfig: BestingConfig = {
  verbose: false,
  include: ['**/*.test.{ts,tsx,js,jsx}', '**/*.spec.{ts,tsx,js,jsx}'],
  exclude: ['**/node_modules/**', '**/dist/**', '**/.git/**'],
  timeout: 10_000,
  retries: 0,
  workers: 2,
  bail: false,
  isolated: false,
  detectLeaks: false,
  randomize: false,
  reporters: ['pretty'],
  artifactsDir: '.besting/artifacts',
  snapshotDir: '__snapshots__',
}

/**
 * Type-safe helper for authoring `besting.config.ts`.
 */
export function defineConfig(config: BestingConfig): BestingConfig {
  return config
}

/**
 * Merge partial overrides with `defaultConfig` synchronously.
 */
export function loadConfig(config: Partial<BestingConfig> = {}): BestingConfig {
  return {
    ...defaultConfig,
    ...config,
    coverage: config.coverage ? { ...defaultConfig.coverage, ...config.coverage } : defaultConfig.coverage,
    browser: config.browser ? { ...defaultConfig.browser, ...config.browser } : defaultConfig.browser,
  }
}

/**
 * Lazily load `besting.config.*` (and `BESTING_*` env vars) via `bunfig`
 * from `cwd` (defaults to `process.cwd()`). Avoids top-level `await` on import.
 */
export async function resolveConfig(
  cwd: string = process.cwd(),
  overrides: Partial<BestingConfig> = {},
): Promise<BestingConfig> {
  const loaded = await loadBunfigConfig<BestingConfig>({
    name: 'besting',
    cwd: resolve(cwd),
    defaultConfig,
  })

  return loadConfig({
    ...loaded,
    ...overrides,
  })
}

/**
 * Synchronous default config snapshot kept for backwards compatibility.
 */
export const config: BestingConfig = loadConfig()
