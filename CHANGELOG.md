[Compare changes](https://github.com/stacksjs/besting/compare/v0.0.13...v0.1.0)

## 🚀 Features

- **cli**: implement full besting CLI runner, reporters, doctor/init commands, and subpath exports ([03159a3](https://github.com/stacksjs/besting/commit/03159a3)) _(by Chris <chrisbreuer93@gmail.com>)_
- **craft-stacks**: add Craft window/node handles, bridge mock, packaging/mobile helpers, and Stacks full-stack suite ([50b57f5](https://github.com/stacksjs/besting/commit/50b57f5)) _(by Chris <chrisbreuer93@gmail.com>)_
- **stx**: add first-class besting/stx component, hydration, signal, security, native IR, and story suite ([36f354f](https://github.com/stacksjs/besting/commit/36f354f)) _(by Chris <chrisbreuer93@gmail.com>)_
- **browser-dom**: add Playwright locators, Fetch routing, a11y/visual audits, STX DOM shims, and stress assertions ([587d91f](https://github.com/stacksjs/besting/commit/587d91f)) _(by Chris <chrisbreuer93@gmail.com>)_
- **cli-a11y-snapshots**: add interactive command tester, WCAG a11y auditor, and snapshot engine ([969c25a](https://github.com/stacksjs/besting/commit/969c25a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **fakes-db-auth**: implement database, auth/passkeys, events, cache, and unified fakes ([f0a61e6](https://github.com/stacksjs/besting/commit/f0a61e6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **http**: implement fluent HTTP/API client, AssertableJson, OpenAPI, HttpFake, cookies, and signed URLs ([82bee49](https://github.com/stacksjs/besting/commit/82bee49)) _(by Chris <chrisbreuer93@gmail.com>)_
- **primitives**: add clock travel, chaos faults, isolated runner, arch rules, property tests, and bench ([99adac7](https://github.com/stacksjs/besting/commit/99adac7)) _(by Chris <chrisbreuer93@gmail.com>)_
- **core**: add Pest-style fluent test DSL, fixtures, datasets, 50+ matchers, and expectTypeOf ([62a2491](https://github.com/stacksjs/besting/commit/62a2491)) _(by Chris <chrisbreuer93@gmail.com>)_
- **e2e**: add Craft native AppKit, Home agent, and Stacks/STX E2E APIs and harden CDP browser driver ([22e836a](https://github.com/stacksjs/besting/commit/22e836a)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🐛 Bug Fixes

- **tests**: upgrade very-happy-dom to 0.4.2, fix toReject, and align all 329 tests to spec-compliant DOM ([ffb7c87](https://github.com/stacksjs/besting/commit/ffb7c87)) _(by Chris <chrisbreuer93@gmail.com>)_
- **config**: use lazy bunfig resolution, add typed config schema and process-tree helpers ([69ab3e6](https://github.com/stacksjs/besting/commit/69ab3e6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **stx**: resolve @stacksjs/stx/native from caller cwd ([a43218a](https://github.com/stacksjs/besting/commit/a43218a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **docs**: use the config keys bunpress actually has ([548dd93](https://github.com/stacksjs/besting/commit/548dd93)) _(by Chris <chrisbreuer93@gmail.com>)_
- **besting**: pin very-happy-dom ^0.1.4 (was '*' -> old 0.0.7) + bump to 0.0.11 ([545f8bf](https://github.com/stacksjs/besting/commit/545f8bf)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📚 Documentation

- rewrite README and intro guide for Besting 0.1.0 ([0d6f87e](https://github.com/stacksjs/besting/commit/0d6f87e)) _(by Chris <chrisbreuer93@gmail.com>)_
- link the community as stacksjs.com/discord ([1f8d7a9](https://github.com/stacksjs/besting/commit/1f8d7a9)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🤖 Continuous Integration

- name the Pantry publish token PANTRY_TOKEN ([cdf21fe](https://github.com/stacksjs/besting/commit/cdf21fe)) _(by Chris <chrisbreuer93@gmail.com>)_
- use setup-pantry + pantry publish (OIDC) instead of broken pantry install ([99d85b2](https://github.com/stacksjs/besting/commit/99d85b2)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.0 ([4ad8096](https://github.com/stacksjs/besting/commit/4ad8096)) _(by Chris <chrisbreuer93@gmail.com>)_
- run @stacksjs/logsmith, not the unrelated npm 'logsmith' ([8753707](https://github.com/stacksjs/besting/commit/8753707)) _(by Chris <chrisbreuer93@gmail.com>)_
- release through @stacksjs/bumpx, not the unrelated npm 'bumpx' ([8cf16e4](https://github.com/stacksjs/besting/commit/8cf16e4)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: move to TypeScript 7 ([a5960b1](https://github.com/stacksjs/besting/commit/a5960b1)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: declare bun ^1.3.14 in deps.yaml ([4a81fd6](https://github.com/stacksjs/besting/commit/4a81fd6)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: refresh bun.lock to pick up pickier 0.1.37 ([f2b5613](https://github.com/stacksjs/besting/commit/f2b5613)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## 📄 Miscellaneous

- 0.0.13 ([5cd6f7a](https://github.com/stacksjs/besting/commit/5cd6f7a)) _(by Chris <chrisbreuer93@gmail.com>)_
- 0.0.12 ([8bc5402](https://github.com/stacksjs/besting/commit/8bc5402)) _(by Chris <chrisbreuer93@gmail.com>)_
- 0.0.11 ([a74fa2b](https://github.com/stacksjs/besting/commit/a74fa2b)) _(by Chris <chrisbreuer93@gmail.com>)_
- 0.0.10 ([bdd3bbe](https://github.com/stacksjs/besting/commit/bdd3bbe)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/besting/compare/v0.0.8...v0.0.9)

### 🧹 Chores

- release v0.0.9 ([b07c4db](https://github.com/stacksjs/besting/commit/b07c4db))
- wip ([266e4c6](https://github.com/stacksjs/besting/commit/266e4c6))

### Contributors

- Chris <chrisbreuer93@gmail.com>

### 🧹 v0.0.8 Chores

[Compare changes](https://github.com/stacksjs/besting/compare/v0.0.7...v0.0.8)

- release v0.0.8 ([3d25ed5](https://github.com/stacksjs/besting/commit/3d25ed5))
- wip ([2392327](https://github.com/stacksjs/besting/commit/2392327))
- **deps**: update dependency happy-dom to v20 (security) (#21) ([449ebb7](https://github.com/stacksjs/besting/commit/449ebb7)) ([#21](https://github.com/stacksjs/besting/issues/21), [#21](https://github.com/stacksjs/besting/issues/21))

### v0.0.8 Contributors

- Chris <chrisbreuer93@gmail.com>
- `renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>`

### 🧹 v0.0.7 Chores

[Compare changes](https://github.com/stacksjs/besting/compare/v0.0.6...v0.0.7)

- release v0.0.7 ([0282339](https://github.com/stacksjs/besting/commit/0282339))
- wip ([27f833e](https://github.com/stacksjs/besting/commit/27f833e))

### v0.0.7 Contributors

- Chris <chrisbreuer93@gmail.com>

### 🧹 v0.0.6 Chores

[Compare changes](https://github.com/stacksjs/besting/compare/v0.0.5...v0.0.6)

- release v0.0.6 ([c5c7460](https://github.com/stacksjs/besting/commit/c5c7460))
- wip ([28df13d](https://github.com/stacksjs/besting/commit/28df13d))
- wip ([3a97ba4](https://github.com/stacksjs/besting/commit/3a97ba4))
- wip ([ee3e929](https://github.com/stacksjs/besting/commit/ee3e929))
- wip ([7f566f9](https://github.com/stacksjs/besting/commit/7f566f9))
- wip ([126fad1](https://github.com/stacksjs/besting/commit/126fad1))
- wip ([fa42ca9](https://github.com/stacksjs/besting/commit/fa42ca9))
- wip ([7895c19](https://github.com/stacksjs/besting/commit/7895c19))
- wip ([a4ca005](https://github.com/stacksjs/besting/commit/a4ca005))
- wip ([7025672](https://github.com/stacksjs/besting/commit/7025672))
- wip ([c136d00](https://github.com/stacksjs/besting/commit/c136d00))
- wip ([ee658a4](https://github.com/stacksjs/besting/commit/ee658a4))
- wip ([28ba173](https://github.com/stacksjs/besting/commit/28ba173))
- wip ([c8a01fe](https://github.com/stacksjs/besting/commit/c8a01fe))
- wip ([f6f4c2e](https://github.com/stacksjs/besting/commit/f6f4c2e))
- wip ([e473753](https://github.com/stacksjs/besting/commit/e473753))

### v0.0.6 Contributors

- Chris <chrisbreuer93@gmail.com>

### 🧹 v0.0.5 Chores

[Compare changes](https://github.com/stacksjs/besting/compare/v0.0.4...v0.0.5)

- release v0.0.5 ([ca00c08](https://github.com/stacksjs/besting/commit/ca00c08))
- wip ([b91ff8e](https://github.com/stacksjs/besting/commit/b91ff8e))
- wip ([cf10cdd](https://github.com/stacksjs/besting/commit/cf10cdd))
- wip ([0923358](https://github.com/stacksjs/besting/commit/0923358))
- wip ([469dfb7](https://github.com/stacksjs/besting/commit/469dfb7))
- wip ([5dbee1f](https://github.com/stacksjs/besting/commit/5dbee1f))
- wip ([094617d](https://github.com/stacksjs/besting/commit/094617d))
- wip ([d005841](https://github.com/stacksjs/besting/commit/d005841))
- wip ([6f606c4](https://github.com/stacksjs/besting/commit/6f606c4))
- wip ([793176e](https://github.com/stacksjs/besting/commit/793176e))
- wip ([23d255c](https://github.com/stacksjs/besting/commit/23d255c))
- wip ([c0c9377](https://github.com/stacksjs/besting/commit/c0c9377))
- wip ([e3ad1a0](https://github.com/stacksjs/besting/commit/e3ad1a0))
- wip ([4503a82](https://github.com/stacksjs/besting/commit/4503a82))
- wip ([54a3597](https://github.com/stacksjs/besting/commit/54a3597))
- wip ([925ce80](https://github.com/stacksjs/besting/commit/925ce80))
- wip ([48700cf](https://github.com/stacksjs/besting/commit/48700cf))
- wip ([8ca54fa](https://github.com/stacksjs/besting/commit/8ca54fa))
- wip ([5c9af57](https://github.com/stacksjs/besting/commit/5c9af57))
- wip ([79ce3b8](https://github.com/stacksjs/besting/commit/79ce3b8))
- wip ([aba06b8](https://github.com/stacksjs/besting/commit/aba06b8))
- update tools ([1cbcc08](https://github.com/stacksjs/besting/commit/1cbcc08))
- update tools ([e884091](https://github.com/stacksjs/besting/commit/e884091))

### v0.0.5 Contributors

- Adelino Ngomacha <adelinob335@gmail.com>
- Chris <chrisbreuer93@gmail.com>

## v0.0.3...main

[compare changes](https://github.com/stacksjs/besting/compare/v0.0.3...main)

### 🏡 Chore

- Wip ([471443e](https://github.com/stacksjs/besting/commit/471443e))
- Wip ([3e21d9d](https://github.com/stacksjs/besting/commit/3e21d9d))

### ❤️ Contributors

- Chris ([@chrisbbreuer](https://github.com/chrisbbreuer))

## v0.0.2...main

[compare changes](https://github.com/stacksjs/besting/compare/v0.0.2...main)

### 🏡 Chore

- Wip ([b829521](https://github.com/stacksjs/besting/commit/b829521))

### ❤️ Contributors

- Chris ([@chrisbbreuer](https://github.com/chrisbbreuer))

## v0.0.1...main

[compare changes](https://github.com/stacksjs/besting/compare/v0.0.1...main)

### 🏡 Chore

- Wip ([7fcbbc8](https://github.com/stacksjs/besting/commit/7fcbbc8))

### ❤️ Contributors

- Chris ([@chrisbbreuer](https://github.com/chrisbbreuer))

## ...main

### 🏡 Chore

- Initial commit ([16c7f40](https://github.com/stacksjs/besting/commit/16c7f40))
- Wip ([20e37f3](https://github.com/stacksjs/besting/commit/20e37f3))
- Wip ([f934a99](https://github.com/stacksjs/besting/commit/f934a99))
- Wip ([5edfe59](https://github.com/stacksjs/besting/commit/5edfe59))
- Wip ([ed854d4](https://github.com/stacksjs/besting/commit/ed854d4))
- Wip ([fcfe3de](https://github.com/stacksjs/besting/commit/fcfe3de))
- Wip ([5036c5a](https://github.com/stacksjs/besting/commit/5036c5a))
- Wip ([b05a20b](https://github.com/stacksjs/besting/commit/b05a20b))
- Wip ([97ad92e](https://github.com/stacksjs/besting/commit/97ad92e))
- Wip ([c2bb7e9](https://github.com/stacksjs/besting/commit/c2bb7e9))
- Wip ([2ad85dc](https://github.com/stacksjs/besting/commit/2ad85dc))
- Wip ([e83195b](https://github.com/stacksjs/besting/commit/e83195b))
- Wip ([5e04a9c](https://github.com/stacksjs/besting/commit/5e04a9c))
- Wip ([aa3bc56](https://github.com/stacksjs/besting/commit/aa3bc56))
- Wip ([04f7531](https://github.com/stacksjs/besting/commit/04f7531))
- Wip ([a7172cb](https://github.com/stacksjs/besting/commit/a7172cb))

### ❤️ Contributors

- Chris ([@chrisbbreuer](https://github.com/chrisbbreuer))
