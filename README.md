<p align="center"><img src="packages/desktop/assets/icon.png" width="112" height="112" alt="Besting Logo"></p>

<p align="center">
<a href="https://npmjs.com/package/besting"><img src="https://img.shields.io/npm/v/besting?style=flat-square" alt="npm version"></a>
<a href="https://github.com/stacksjs/besting/actions?query=workflow%3Aci"><img src="https://img.shields.io/github/actions/workflow/status/stacksjs/besting/ci.yml?style=flat-square&branch=main" alt="GitHub Actions"></a>
<a href="http://commitizen.github.io/cz-cli/"><img src="https://img.shields.io/badge/commitizen-friendly-brightgreen.svg" alt="Commitizen friendly"></a>
</p>

# Besting

The fluent, Pest + Playwright + Laravel-inspired testing framework built for **Bun**, **JavaScript**, **TypeScript**, **stx**, **Craft**, and **Stacks**.

## Highlights

- **Extremely-Readable Pest-Style DSL** — chainable `.tags()`, `.timeout()`, `.retry()`, `.repeat()`, `.onlyOn()`, `.skipIf()`, `.fails()`, `.with(dataset)`, `test.matrix()`, `test.concurrent()`, typed dependency-injected fixtures (`test.extend`), and `cartesian()` matrices.
- **55+ Chainable Matchers, Guards, Diffs & Compile-Time Types** — `.and` negation resets, `expect.assertions(n)` / `hasAssertions()`, asymmetric matchers (`expect.uuid()`, `expect.ulid()`, `expect.email()`, `expect.isoDate()`, `expect.closeTo()`), `expect.soft()`, `expect.poll()`, `expect.extend()`, Standard Schema v1 (`toMatchSchema`), `.each()`, inline string/object diffs with 3-line source code frames, and zero-dep `expectTypeOf<T>()`.
- **Mocks, Seeded Data, Contracts, Security & Full-Stack Primitives** — deterministic `clock.useFakeTimers()`, `mockRandom(seed)`, `spyOnMethod()`, `mockEnv`/`mockConsole`/`mockFs`, zero-dep `besting/faker` (Luhn cards, ULIDs, addresses), QuickCheck `stateMachine()` shrinking, `besting/http` (`AssertableJson`, VCR `http.cassette()`, OpenAPI fuzzer, GraphQL/RPC, multipart, SSE, rate-limit `burst()`, security headers, `http.fake`), `besting/contracts` (Pact-style zero-broker), `besting/security` (OWASP probes), `besting/db` (SQLite + `Bun.sql` Postgres/MySQL, migration reversibility & zero-downtime SQL), `besting/auth` (RBAC/ABAC policy matrix, JWT, WebAuthn passkeys), `besting/dynamodb`, `besting/fakes` (Redis, Search, SMS, Push, Chat, Mail linter, Queue DLQ, Storage, Notifications), `besting/arch`, `besting/prop`, `besting/bench`, `besting/a11y`, `besting/snapshots` (pure-Bun RGBA PNG pixel diffing + masking + non-blank guard), and `besting/stress`.
- **Browser & Virtual DOM 3.0** — Pure-Bun CDP browser testing (HAR 1.2 record/replay, CDP failure screencast + HTML visual diff curtain slider, Chrome extensions, iframe & Shadow DOM locators, downloads, responsive viewport matrices, warm `browser.pool()`, Dusk `page.chain()`, macOS `prepareMacChrome()`, `besting setup-browser --download`, WCAG A/AA audits) plus sub-ms `VirtualPage` (`very-happy-dom`, inline scripts, Enter-key form submit).
- **First-Class Ecosystem Suites** — `besting/stx` (streaming SSR & `<Suspense>`, islands 0-JS check, SEO/OpenGraph/JSON-LD, PWA, template linter, form/CSRF, SSG link crawler, theme tokens, 40-composable `mockComposables()`, outbox, file router, bundle/Crosswind budgets, native bridge), `besting/craft` (AppKit/native handles, entitlements/privacy/dylib audits, Ed25519 update feeds, multi-window isolation, renderer contract suite, Linux Xvfb wrapper, hang watchdog, iOS/Android drivers, GPU budgets), and `besting/stacks` (`stacks.boot`, multi-tenancy fuzzer, billing lifecycle, IPC `startService()`, Lighthouse, Stripe/GitHub webhooks, AI evals, feature flags, i18n, Fake HQ, health & Cloud IaC safe-diff).
- **Pure Native macOS Desktop App (`Besting.app`)** — Built with **stx** and **Craft** (AppKit + `zig-js`, ~4 MB native host, zero WebView / zero WebKit) featuring multi-color HQ workspaces (`Overview`, `Tests` side-by-side `SplitView`, `Mutations`, `Audit & Health`, native `Settings`), `⌘K` workspace switcher, one-click open-in-editor, AI fix-prompt copy, and orphan snapshot pruning.
- **Next-Gen Runner, Quality Gates & AI-Native DX** — `bunfig`-validated `besting.config.ts` (`--config` + `besting/presets`), import-graph `--changed`, timing-balanced `--shard`, `--failed-first`, flake telemetry, `--detect-leaks`, token-aware mutation testing (`besting mutate`), LCOV & git diff-coverage (`besting coverage`), suite health auditor & orphan snapshot pruner (`besting audit`, `besting snapshots --prune`), self-contained `--reporter=html`, `--reporter=ndjson`, `--reporter=github-summary`, Chrome/Perfetto `--trace-out`, live `besting ui`, `runner: 'zig'` projects, and built-in **`besting mcp`** stdio server for AI coding agents.

## Installation

```bash
bun add -d besting
```

## Quick Start (JS & TS)

```typescript
import { cartesian, dataset, expect, expectTypeOf, test } from 'besting'

test('fluent chainable assertions with .and & .not', () => {
  expect('hello-world')
    .toBeString()
    .and.toBeSlug()
    .and.toStartWith('hello')
    .and.not.toBeEmpty()
    .and.toHaveLength(11)
})
  .tags('unit')
  .timeout(5_000)

test('polling, soft assertions, and compile-time types', async () => {
  let ready = false
  setTimeout(() => { ready = true }, 20)
  await expect.poll(() => ready).toBe(true)

  expectTypeOf((x: number) => String(x)).returns.toBeString()
})

dataset('validEmails', ['ada@stacksjs.org', 'chris@stacksjs.org'])

test('validates emails', (email: string) => {
  expect(email).toBeEmail()
}).with('validEmails')

test('cartesian matrix', () => {
  const cases = cartesian({ theme: ['light', 'dark'], size: ['sm', 'lg'] })
  expect(cases).toHaveCount(4)
})
```

### Typed Dependency-Injected Fixtures

```typescript
import { createTempDir, expect, test } from 'besting'

const appTest = test.extend<{ dir: ReturnType<typeof createTempDir> }>({
  dir: async (_deps, use) => {
    await use(createTempDir('fixture-'))
  }, // automatically disposed after the test via Symbol.asyncDispose
})

appTest('writes isolated files', ({ dir }) => {
  dir.file('config.json', '{"ok":true}')
  expect(dir.exists('config.json')).toBe(true)
})
```

## HTTP / API Testing (`besting/http`)

Works against both live URLs and in-process `fetch` handlers with zero socket overhead:

```typescript
import { http } from 'besting/http'

test('creates a post and verifies JSON + OpenAPI', async () => {
  const res = await http(app.fetch)
    .as({ id: 1, role: 'admin' })
    .post('/api/posts', { title: 'Ship Besting 0.1' })

  res
    .assertCreated()
    .assertHeader('content-type', /application\/json/)
    .assertJson(json => json
      .has('data', post => post
        .where('title', 'Ship Besting 0.1')
        .whereType('id', 'integer')
        .missing('secret')
        .etc(),
      ),
    )
    .assertMatchesOpenApi(openApiSpec)
})

test('fakes outbound HTTP requests with sequences', async () => {
  using net = http.fake({
    'https://api.stripe.com/*': http.sequence().pushStatus(503).push({ id: 'ch_1' }, 200),
  }).preventStrayRequests()

  await fetch('https://api.stripe.com/v1/charges')
  await fetch('https://api.stripe.com/v1/charges')

  net.assertSentCount(2).assertSent('https://api.stripe.com/*')
})
```

## Database, Auth, Fakes, Time & Chaos

```typescript
import { auth, passkey } from 'besting/auth'
import { db } from 'besting/db'
import { events } from 'besting/event'
import { mail, queue, storage } from 'besting/fakes'
import { faults } from 'besting/faults'
import { clock } from 'besting/time'

test('database snapshots, factories, transactions, and N+1 detection', async () => {
  using database = db.disposable()
  database.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)')
  database.snapshot()

  const users = database.factory('users', f => ({ name: f.name(), email: f.email() }))
  users.createMany(3)
  database.assertCount('users', 3)

  await database.assertQueryCount(c => c <= 1, () => {
    database.select('users')
  })

  database.restore()
  database.assertCount('users', 0)
})

test('time travel, JWTs, passkeys, fakes, and faults', async () => {
  clock.freeze('2026-06-01T12:00:00Z')
  const token = auth.createJwt({ sub: '1' }, 'secret', { expiresInSeconds: 60 })
  expect(auth.verifyJwt(token, 'secret').valid).toBe(true)

  clock.travel(2).minutes()
  expect(auth.verifyJwt(token, 'secret').valid).toBe(false)

  const cred = passkey.create({ rpId: 'stacksjs.org', origin: 'https://stacksjs.org' })
  const assertion = cred.signChallenge('nonce-1')
  expect(assertion.type).toBe('public-key')

  const bus = events.fake()
  await bus.dispatch('order.paid', { total: 49 })
  bus.assertDispatched('order.paid', 1)

  const mailer = mail.fake()
  mailer.send({ to: 'a@b.com', subject: 'Receipt', mailable: 'OrderReceipt' })
  mailer.assertSent('OrderReceipt', m => m.hasTo('a@b.com'))

  const q = queue.fake()
  q.push('SendInvoice', { id: 1 }, { queue: 'billing' })
  q.assertPushedOn('billing', 'SendInvoice')

  storage.fake('s3').put('docs/a.txt', 'hi').assertExists('docs/a.txt')

  faults.onTarget('db', 'users').throwError('timeout').times(1)
})
```

## Architecture, Property Testing, Benchmarks & CLI Commands

```typescript
import { arch } from 'besting/arch'
import { bench } from 'besting/bench'
import { command } from 'besting/command'
import { arb, forAll } from 'besting/prop'

test('enforces clean architecture boundaries', () => {
  arch('domain purity')
    .files('src/domain/**/*.ts')
    .expectNotToImport('../infra/*')
    .expectNotToUse('console.log')
    .expectNoCircularDependencies()
    .assert()
})

test('property-based testing with automatic shrinking', async () => {
  await forAll(arb.object({ email: arb.email(), age: arb.int(0, 120) }), (u) => {
    expect(u.email).toBeEmail()
    expect(u.age).toBeBetween(0, 120)
  }, { runs: 100, seed: 42 })
})

test('latency & memory budgets', async () => {
  await bench('serialize payload', () => JSON.stringify({ ok: true }))
    .warmup(5)
    .iterations(50)
    .assertP95Under(5)
})

test('interactive CLI testing', async () => {
  using res = await command('bun', ['bin/cli.ts', 'init'])
    .inTempDir()
    .expectsQuestion('Project name?', 'my-app')
    .expectsOutputToContain('Created my-app')
    .assertExitCode(0)
  res.assertFileExists('my-app/package.json')
})
```

## Browser (CDP) & Virtual DOM Testing (`besting/browser`, `besting/dom`)

```typescript
import { browse } from 'besting/browser'
import { createVirtualPage } from 'besting/dom'

test('real Chrome with Playwright-style locators, Fetch routing, and WCAG a11y', async () => {
  await browse(async (page) => {
    await page.route('**/api/users', route => route.fulfill({ json: [{ id: 1, name: 'Ada' }] }))
    await page.goto('http://127.0.0.1:3000/')

    await page.getByLabel('Email').fill('ada@stacksjs.org')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByText('Welcome back').assertVisible()

    page.assertNoConsoleErrors().assertNoPageErrors().assertNoFailedRequests()
    await page.assertAccessible({ level: 'AA' })
    await page.assertScreenshot('dashboard-light', { threshold: 0.01 })
  })
})

test('sub-millisecond VirtualPage with STX DOM shims', async () => {
  await using page = createVirtualPage()
  await page.setContent('<html lang="en"><head><title>Fast</title></head><body><main><h1>Hi</h1></main></body></html>')
  await page.assertTitle('Fast')
  await page.assertAccessible()
})
```

## STX Testing (`besting/stx`)

```typescript
import { stx } from 'besting/stx'

test('mounts STX components, checks hydration, XSS, contracts, and Native IR', async () => {
  await using view = await stx.mount('resources/components/BillingCard.stx', {
    props: { plan: 'Pro' },
    slots: { footer: '<button>Upgrade</button>' },
    stubs: { HeavyChart: true },
  })

  view
    .assertSee('Pro')
    .assertNotCloaked()
    .assertNoServerSecretsLeaked(['STRIPE_SECRET'])
  await view.assertAccessible()
  view.assertMatchesHtmlSnapshot('billing-card')

  await stx.assertEscapesXss('<p>{{ bio }}</p>', { prop: 'bio' })
  stx.assertCspSafe(view.html())
  stx.assertComponentContract('<button @click="save">Save</button>')

  const screen = await stx.compileScreen('resources/native/Issues.stx', { platform: 'macos' })
  screen
    .assertNoErrors()
    .find('SplitView#issues-split')
    .assertProp('orientation', 'horizontal')
    .assertHasChild('FlatList')
})
```

## Craft Native Desktop & Mobile Testing (`besting/craft`)

```typescript
import { craft } from 'besting/craft'

test('drives real native Craft apps and mocks window.craft for fast SDK tests', async () => {
  await using app = await craft.launch({ appPath: 'dist/BugHQ.app' })
  await app.waitForReady()

  app.assertPureNative().assertNoSessionError().assertNoErrors().assertColdStartUnder(1500)

  const main = app.win('main')
  await main.node('nav-issues').assertVisible().press()
  main.node('issues-split').assertPaneSizes([460, 440]).assertNoOverlapWith('sidebar')
})

test('fast in-memory window.craft bridge mock & bundle verification', async () => {
  using bridge = craft.mockBridge({ platform: 'macos' })
  bridge.installOnGlobal()
  bridge.dialogs.onOpen(() => ['/tmp/notes.md'])

  const files = await window.craft.dialog.showOpenDialog()
  expect(files).toEqual(['/tmp/notes.md'])
  bridge.assertCalled('dialog.showOpenDialog')

  craft.packaging.assertMacBundleValid('dist/BugHQ.app')
  craft.packaging.assertBinarySizeUnder('dist/BugHQ.app', '25MB')
})
```

## Stacks Full-Stack Testing (`besting/stacks`)

```typescript
import { stacks } from 'besting/stacks'

test('boots isolated Stacks test env, runs Actions, WebSockets, Cron, and E2E', async () => {
  using env = stacks.boot({ isolateHome: true, disposableDb: true })
  using fakes = stacks.fake(['mail', 'queue', 'events'])

  const publish = stacks.action(async ({ user, input }) => ({ ok: true, by: user?.id, title: input.title }))
  await publish.as({ id: 7 }).with({ title: 'Hello Stacks' }).assertSucceeded()

  stacks.scheduler.register('CleanupTokens', '0 2 * * *')
  stacks.scheduler.at('02:00').assertRuns('CleanupTokens')

  await stacks.withServer({ command: ['bun', 'serve.ts'] }, async (app) => {
    const res = await app.http().get('/health')
    res.assertOk()
    await app.browse(async (page) => {
      await page.visit(`${app.url}/`)
      await page.assertAccessible()
    })
  })
})
```

## Configuration (`besting.config.ts`, powered by `bunfig`)

```typescript
import { defineConfig } from 'besting'

export default defineConfig({
  timeout: 10_000,
  workers: 2,
  reporters: ['pretty'],
  browser: {
    engine: 'chromium',
    headless: true,
  },
  projects: [
    { name: 'unit', include: ['test/**/*.test.ts'] },
    { name: 'native', include: ['test/native/**/*.test.ts'], onlyOn: ['darwin'], workers: 1 },
  ],
})
```

## Native macOS Desktop App (`Besting.app`)

Besting ships a pure native macOS desktop companion built with **stx** (`compileNativeBundle`) and **Craft** (AppKit + `zig-js` — zero WebView, zero WebKit):

- **Overview (`⌘1`)** — Signature emerald glassmorphic hub with Pass-Rate Health Ring, quick actions (`Run All ⌘R`, `Run Changed ⌘⇧C`, `Audit Suite`), 2×2 status cards, and failing/spotlight test list.
- **Tests (`⌘2`)** — Cobalt workspace with status filter pills (`All`, `Failed`, `Passed`, `Flaky`, `Slow`), live search, and side-by-side `SplitView` inspector with single-file re-run, SF Mono trace viewer, **Open in Editor (`⌘⇧E`)**, and **Copy AI Fix Prompt (`⌘⇧P`)**.
- **Mutations (`⌘3`)** — Amethyst workspace to run token-aware mutation checks on git-changed source files, inspect surviving mutant diffs (`original → replacement`), jump to line, or copy AI kill prompts.
- **Audit & Health (`⌘4`)** — Amber diagnostics panel with zero-assertion / `.only` hazard checks, slowest-files leaderboard, flaky history, and one-click **Prune Orphan Snapshots**.
- **Workspace Switcher (`⌘K`) & Native Settings (`⌘,`)** — Auto-discovers local repositories across `~/Code/Tools`, `~/Code/Apps`, and `~/Code`, manages preferred editor (`Cursor`, `VS Code`, `Zed`, `Antigravity`), bounded worker concurrency, and Environment Doctor.

```bash
bun run desktop:build   # Compile stx screens + Craft AppKit host into dist/Besting.app
bun run desktop:dev     # Build and launch Besting.app
bun run desktop:test    # Build with --test-driver and run pure-native Craft E2E tests
```

## CLI

```bash
besting                                 # Run tests
besting test --changed                  # Run only tests affected by git-changed files
besting test --isolated --workers 2     # Isolated per-file process execution
besting test --tag api --shard 1/4      # Duration-balanced sharding across CI runners
besting test --failed-first --retries 2 # Re-run failures first & track flaky tests
besting test --detect-leaks             # Warn or fail (--fail-on-leak) on RSS leaks
besting test --reporter html            # Self-contained HTML report with visual diff slider
besting test --reporter github-summary  # Markdown summary written to $GITHUB_STEP_SUMMARY
besting test --trace-out trace.json     # Export Chrome/Perfetto worker scheduling trace
besting mutate --changed --min-score 80 # Token-aware mutation testing with surviving mutants
besting coverage --diff-coverage 85     # Enforce LCOV global & git diff-coverage budgets
besting audit                           # Audit zero-assertion tests, .skip/.todo, flakes & orphans
besting snapshots --prune               # Remove orphaned snapshot files
besting mcp                             # Start local MCP stdio server for AI coding agents
besting ui                              # Start live interactive Web Test Runner UI
besting types                           # Run compile-time type tests
besting stress http://127.0.0.1:3000    # HTTP load & latency test
besting setup-browser --download        # Verify or download Chrome for Testing
besting doctor                          # Inspect Bun, Chrome, stx, Craft, Stacks setup
besting init                            # Generate besting.config.ts
```

## Subpath Exports

Import only what you need for fast, zero-bloat startup:

`besting` · `besting/http` · `besting/contracts` · `besting/security` · `besting/db` · `besting/dynamodb` · `besting/auth` · `besting/fakes` · `besting/faker` · `besting/mocks` · `besting/event` · `besting/cache` · `besting/cookie` · `besting/url` · `besting/time` · `besting/faults` · `besting/command` · `besting/isolated` · `besting/arch` · `besting/audit` · `besting/coverage` · `besting/prop` · `besting/bench` · `besting/a11y` · `besting/snapshots` · `besting/png` · `besting/diff` · `besting/stress` · `besting/dom` · `besting/browser` · `besting/chrome` · `besting/stx` · `besting/craft` · `besting/stacks` · `besting/service` · `besting/lighthouse` · `besting/webhooks` · `besting/evals` · `besting/graph` · `besting/mutate` · `besting/html-report` · `besting/mcp` · `besting/presets` · `besting/config`

## License

The MIT License (MIT). Please see [LICENSE File](LICENSE.md) for more information.
