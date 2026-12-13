/**
 * Ecosystem Presets for `besting.config.ts` (`besting/presets`)
 *
 * Drop-in configuration presets tailored for `stx`, `craft`, `stacks`, and
 * standalone JS/TS libraries so downstream repos can adopt Besting in 3 lines.
 */
import type { BestingConfig } from './types'
import { loadConfig } from './config'

export interface BestingPresets {
  stx: (overrides?: Partial<BestingConfig>) => BestingConfig
  craft: (overrides?: Partial<BestingConfig>) => BestingConfig
  stacks: (overrides?: Partial<BestingConfig>) => BestingConfig
  library: (overrides?: Partial<BestingConfig>) => BestingConfig
}

export const presets: BestingPresets = {
  stx(overrides: Partial<BestingConfig> = {}): BestingConfig {
    return loadConfig({
      timeout: 15_000,
      workers: 2,
      reporters: ['pretty'],
      browser: { engine: 'virtual', headless: true },
      projects: [
        { name: 'unit', include: ['test/**/*.test.ts'], environment: 'virtual-dom', stxShims: true },
        { name: 'browser', include: ['e2e/**/*.test.ts'], environment: 'browser', workers: 1 },
        { name: 'types', include: ['src/**/*.ts'], runner: 'typecheck' },
      ],
      ...overrides,
    })
  },

  craft(overrides: Partial<BestingConfig> = {}): BestingConfig {
    return loadConfig({
      timeout: 30_000,
      workers: 2,
      reporters: ['pretty'],
      detectLeaks: true,
      projects: [
        { name: 'sdk', include: ['packages/typescript/**/*.test.ts'], workers: 2 },
        { name: 'zig-core', include: [], runner: 'zig', cwd: 'packages/zig', jobs: 2 },
        { name: 'desktop-macos', include: ['e2e/macos/**/*.test.ts'], onlyOn: ['darwin'], workers: 1, isolated: true },
        { name: 'desktop-linux', include: ['e2e/linux/**/*.test.ts'], onlyOn: ['linux'], workers: 1, isolated: true },
      ],
      ...overrides,
    })
  },

  stacks(overrides: Partial<BestingConfig> = {}): BestingConfig {
    return loadConfig({
      timeout: 20_000,
      workers: 2,
      reporters: ['pretty'],
      browser: { engine: 'chromium', headless: true, captureOnFailure: true },
      projects: [
        { name: 'unit', include: ['tests/unit/**/*.test.ts'], workers: 2 },
        { name: 'feature', include: ['tests/feature/**/*.test.ts'], isolated: true, workers: 2 },
        { name: 'e2e', include: ['tests/e2e/**/*.test.ts'], environment: 'browser', workers: 1 },
      ],
      ...overrides,
    })
  },

  library(overrides: Partial<BestingConfig> = {}): BestingConfig {
    return loadConfig({
      timeout: 10_000,
      workers: 2,
      reporters: ['pretty'],
      projects: [
        { name: 'unit', include: ['test/**/*.test.ts'] },
        { name: 'types', include: ['src/**/*.ts'], runner: 'typecheck' },
      ],
      ...overrides,
    })
  },
}
