export type BestingReporter = 'pretty' | 'verbose' | 'dots' | 'json' | 'junit' | 'github-actions' | 'github-summary' | 'html' | 'ndjson' | 'silent'

export type BestingEnvironment = 'bun' | 'virtual-dom' | 'browser'

export interface BestingCoverageConfig {
  enabled?: boolean
  reporters?: Array<'text' | 'lcov' | 'json'>
  include?: string[]
  exclude?: string[]
  thresholds?: {
    lines?: number
    functions?: number
    branches?: number
  }
}

export interface BestingProjectConfig {
  name: string
  include: string[]
  exclude?: string[]
  cwd?: string
  environment?: BestingEnvironment
  runner?: 'bun' | 'typecheck' | 'zig'
  isolated?: boolean
  workers?: number
  jobs?: number
  timeout?: number
  retries?: number
  onlyOn?: Array<'darwin' | 'linux' | 'win32'>
  stxShims?: boolean
  preload?: string[]
}

export interface BestingBrowserConfig {
  engine?: 'chromium' | 'firefox' | 'virtual'
  headless?: boolean
  width?: number
  height?: number
  timeout?: number
  executablePath?: string
  artifactsDir?: string
  captureOnFailure?: boolean
}

export interface BestingConfig {
  verbose?: boolean
  include?: string[]
  exclude?: string[]
  timeout?: number
  retries?: number
  workers?: number
  bail?: number | boolean
  isolated?: boolean
  detectLeaks?: boolean
  randomize?: boolean
  seed?: number
  reporters?: BestingReporter[]
  artifactsDir?: string
  snapshotDir?: string
  setupFiles?: string[]
  coverage?: BestingCoverageConfig
  browser?: BestingBrowserConfig
  projects?: BestingProjectConfig[]
}
