---
title: Getting Started
description: Learn how to install and use besting for testing JS, TS, stx, Craft, and Stacks applications.
---

# Getting Started

Install Besting in your Bun project:

```bash
bun add -d besting
bunx besting init
```

Write your first test in `test/example.test.ts`:

```ts
import { describe, expect, test } from 'besting'

describe('Calculator', () => {
  test('adds numbers fluently', () => {
    expect(2 + 2)
      .toBeNumber()
      .and.toBe(4)
      .and.toBeGreaterThan(3)
  }).tags('unit')
})
```

Run it with:

```bash
bunx besting
```

## Next Steps

- [Assertions](./assertions.md) — Chainable matchers, soft assertions, polling, and `expectTypeOf`
- [API Testing](./api-testing.md) — In-process `http()`, `AssertableJson`, SSE, burst rate-limit, and `http.fake()`
- [Database Testing](./database-testing.md) — Disposable SQLite, `Bun.sql` Postgres/MySQL, snapshots, and factories
- [DOM Testing](./dom-testing.md) — Sub-millisecond `VirtualPage` with `very-happy-dom`
- [Browser Testing](./browser-testing.md) — Real headless Chrome over CDP, warm `browser.pool()`, and Dusk `page.chain()`
