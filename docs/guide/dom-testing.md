---
title: DOM Testing
description: Sub-millisecond Virtual DOM testing powered by very-happy-dom with Playwright-style locators and inline script execution.
---

# DOM Testing (`besting/dom`)

`VirtualPage` runs in pure Bun via `very-happy-dom` with zero browser download and sub-millisecond execution.

## Rendering, Forms & Locators

```ts
import { test } from 'besting'
import { createVirtualPage } from 'besting/dom'

test('interacts with forms, inline scripts, and accessibility audits', async () => {
  await using page = createVirtualPage()
  await page.setContent(`
    <html lang="en">
      <head><title>Search</title></head>
      <body>
        <main>
          <h1>Search Docs</h1>
          <form id="search-form">
            <label for="q">Query</label>
            <input id="q" type="text" />
            <button type="submit">Go</button>
          </form>
          <p id="result"></p>
        </main>
        <script>
          document.getElementById('search-form').addEventListener('submit', () => {
            document.getElementById('result').textContent = 'Found: ' + document.getElementById('q').value
          })
        </script>
      </body>
    </html>
  `, { url: 'http://localhost:3000/search', runScripts: true })

  await page.getByLabel('Query').fill('besting')
  await page.press('Enter', '#q')
  await page.assertSeeIn('#result', 'Found: besting')
  await page.assertNoRawTranslationKeys()
  await page.assertAccessible()
})
```
