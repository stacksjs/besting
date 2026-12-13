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

const VALID_REPORTERS = new Set(['pretty', 'verbose', 'dots', 'json', 'junit', 'github-actions', 'github-summary', 'html', 'ndjson'])

/**
 * Validate Besting configuration values and return human-readable error strings.
 */
export function validateConfig(cfg: BestingConfig): string[] {
  const errors: string[] = []
  if (cfg.timeout !== undefined && (typeof cfg.timeout !== 'number' || cfg.timeout <= 0))
    errors.push(`timeout must be a positive number, got ${String(cfg.timeout)}`)
  if (cfg.workers !== undefined && (typeof cfg.workers !== 'number' || cfg.workers < 1))
    errors.push(`workers must be a positive integer >= 1, got ${String(cfg.workers)}`)
  if (cfg.retries !== undefined && (typeof cfg.retries !== 'number' || cfg.retries < 0))
    errors.push(`retries must be >= 0, got ${String(cfg.retries)}`)
  if (cfg.reporters) {
    for (const r of cfg.reporters) {
      if (!VALID_REPORTERS.has(r))
        errors.push(`unknown reporter "${String(r)}" (expected one of: ${Array.from(VALID_REPORTERS).join(', ')})`)
    }
  }
  return errors
}

export interface ResolveConfigOptions {
  /** Explicit path to a config file (e.g. from `--config path/to/besting.config.ts`). */
  configFile?: string
  /** Set to `'fallback'` to recover from syntax errors in config files (default: `'throw'`). */
  errorPolicy?: 'fallback' | 'throw'
}

/**
 * Lazily load `besting.config.*` (and `BESTING_*` env vars) via `bunfig`
 * from `cwd` (defaults to `process.cwd()`). Uses `errorPolicy: 'throw'` by
 * default so syntax/validation errors in `besting.config.ts` surface loudly.
 */
export async function resolveConfig(
  cwd: string = process.cwd(),
  overrides: Partial<BestingConfig> = {},
  options: ResolveConfigOptions = {},
): Promise<BestingConfig> {
  let loaded: Partial<BestingConfig>
  if (options.configFile) {
    const absFile = resolve(cwd, options.configFile)
    const mod = await import(absFile) as { default?: Partial<BestingConfig> }
    loaded = mod.default ?? (mod as Partial<BestingConfig>)
  }
  else {
    const bunfigOpts = {
      name: 'besting',
      cwd: resolve(cwd),
      defaultConfig,
      errorPolicy: options.errorPolicy ?? 'throw',
      validate: (cfg: BestingConfig) => {
        const errs = validateConfig(cfg)
        return errs.length > 0 ? errs : undefined
      },
    }
    loaded = await loadBunfigConfig<BestingConfig>(bunfigOpts as Parameters<typeof loadBunfigConfig<BestingConfig>>[0])
  }

  const merged = loadConfig({
    ...loaded,
    ...overrides,
  })

  const errs = validateConfig(merged)
  if (errs.length > 0)
    throw new Error(`Invalid besting configuration:\n  - ${errs.join('\n  - ')}`)

  return merged
}

/**
 * Run a test callback with a validated BestingConfig merged over defaults.
 */
export async function withConfig<T>(
  overrides: Partial<BestingConfig>,
  fn: (cfg: BestingConfig) => T | Promise<T>,
): Promise<T> {
  const merged = loadConfig(overrides)
  const errs = validateConfig(merged)
  if (errs.length > 0)
    throw new Error(`Invalid besting configuration:\n  - ${errs.join('\n  - ')}`)
  return await fn(merged)
}

/**
 * Synchronous default config snapshot kept for backwards compatibility.
 */
export const config: BestingConfig = loadConfig()
