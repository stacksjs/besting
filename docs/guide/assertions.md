---
title: Assertions
description: Complete reference for besting's chainable assertions, soft assertions, polling, and compile-time types.
---

# Assertions

Besting provides 55+ Pest-inspired chainable matchers with `.and` negation resets, colorized inline diffs, 3-line source code frames, `expect.soft()`, `expect.poll()`, Standard Schema v1 validation, and zero-dep `expectTypeOf<T>()`.

## Chainable Matchers

```ts
import { expect, test } from 'besting'

test('fluent chains with .and and .not', () => {
  expect('hello-world')
    .toBeString()
    .and.toBeSlug()
    .and.toStartWith('hello')
    .and.toEndWith('world')
    .and.not.toBeEmpty()
    .and.toHaveLength(11)
})
```

## Async & Polling Assertions

```ts
test('async and polling assertions', async () => {
  await expect(Promise.resolve({ ok: true })).resolves.toEqual({ ok: true })
  await expect(Promise.reject(new Error('boom'))).rejects.toThrow(/boom/)

  let ready = false
  setTimeout(() => { ready = true }, 20)
  await expect.poll(() => ready, { timeout: 1000 }).toBe(true)
})
```

## Soft Assertions & Custom Matchers

```ts
import { expect, test } from 'besting'

expect.extend({
  toBeEven(received: unknown) {
    const pass = typeof received === 'number' && received % 2 === 0
    return { pass, message: () => `Expected ${String(received)} to be even` }
  },
})

test('soft assertions collect all failures', () => {
  expect.soft(2).toBe(2)
  expect.soft('ada@stacksjs.org').toBeEmail()
})
```

## Compile-Time Type Assertions (`expectTypeOf`)

```ts
import { expectTypeOf, test } from 'besting'

test('checks TypeScript types statically', () => {
  expectTypeOf((x: number) => String(x)).returns.toBeString()
  expectTypeOf<{ id: number }>().toHaveProperty('id')
})
```
