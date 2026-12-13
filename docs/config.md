# Configuration

Besting loads `besting.config.ts` (or `.js`/`.json` and `BESTING_*` env vars) via `bunfig` with built-in schema validation.

```ts
import { defineConfig } from 'besting'

export default defineConfig({
  timeout: 10_000,
  workers: 2,
  retries: 0,
  detectLeaks: false,
  reporters: ['pretty'],
  browser: {
    engine: 'chromium',
    headless: true,
    captureOnFailure: true,
  },
  projects: [
    { name: 'unit', include: ['test/**/*.test.ts'] },
    { name: 'native', include: ['test/native/**/*.test.ts'], onlyOn: ['darwin'], workers: 1 },
    { name: 'zig-core', include: [], runner: 'zig', cwd: 'packages/zig', jobs: 2 },
  ],
})
```
