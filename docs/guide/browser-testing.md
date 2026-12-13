---
title: Browser Testing
description: Pure-Bun Chrome DevTools Protocol testing with warm browser pools, Dusk-style PageChain, Fetch interception, and RGBA pixel diffs.
---

# Browser Testing (`besting/browser`)

Drive real headless Chrome/Chromium directly over CDP without Playwright or Puppeteer overhead.

## Warm Browser Pool & Single-`await` Dusk `PageChain`

```ts
import { test } from 'besting'
import { browser } from 'besting/browser'

test('reuses a warm browser pool with isolated contexts', async () => {
  await using pool = browser.pool({ headless: true })

  await pool.withPage(async (page) => {
    await page.chain()
      .visit('http://127.0.0.1:3000/login')
      .fillLabel('Email', 'ada@stacksjs.org')
      .fillLabel('Password', 'secret')
      .clickRole('button', { name: 'Sign in' })
      .assertSee('Welcome back')
      .assertNoConsoleErrors()
      .assertAccessible()

    await page.waitForLoadState('networkidle')
    await page.assertNonBlankScreenshot()
  })
})
```

## Network Interception, Emulation & Visual Snapshots

```ts
import { browse } from 'besting/browser'

test('intercepts requests and compares RGBA visual snapshots', async () => {
  await browse(async (page) => {
    await page.route('**/api/users', route => route.fulfill({ json: [{ id: 1, name: 'Ada' }] }))
    await page.emulateReducedMotion('reduce')
    await page.setTimezone('America/Los_Angeles')
    await page.goto('http://127.0.0.1:3000/')

    await page.assertScreenshot('dashboard', {
      threshold: 0.01,
      maskRects: [[0, 0, 120, 32]],
    })
  })
})
```
