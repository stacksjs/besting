---
title: API Testing
description: Laravel-inspired HTTP/API testing with AssertableJson, SSE streaming, rate-limit bursts, security headers, and http.fake().
---

# API Testing (`besting/http`)

Test both in-process `fetch` handlers (`http(app.fetch)`) and live URLs (`http('http://127.0.0.1:3000')`) with fluent synchronous assertions.

## Fluent JSON & OpenAPI Assertions

```ts
import { test } from 'besting'
import { http } from 'besting/http'

test('creates a post and validates JSON + security headers', async () => {
  const res = await http(app.fetch)
    .as({ id: 1, role: 'admin' })
    .post('/api/posts', { title: 'Hello Besting' })

  res
    .assertCreated()
    .assertSecurityHeaders({ xContentTypeOptions: 'nosniff', xFrameOptions: 'DENY' })
    .assertJson(json => json
      .has('data', post => post
        .where('title', 'Hello Besting')
        .whereType('id', 'integer')
        .etc(),
      ),
    )
})
```

## Server-Sent Events (SSE) & Rate-Limit Bursts

```ts
test('streams SSE events and verifies rate limiting', async () => {
  await using stream = await http(app.fetch).sse('/api/events')
  await stream.assertNextEvent('connected')
  await stream.assertNextEvent('chunk', (d: { text: string }) => d.text.includes('Hello'))
  await stream.assertClosesCleanly()

  const burst = await http(app.fetch).burst('/api/login', 6, { method: 'POST' })
  burst.assertRateLimitedAfter(3).assertHasRetryAfter()
})
```

## Outbound HTTP Faking (`http.fake()`)

```ts
test('intercepts outbound fetch requests with sequences', async () => {
  using net = http.fake({
    'https://api.stripe.com/*': http.sequence().pushStatus(503).push({ id: 'ch_1' }, 200),
  }).preventStrayRequests()

  await fetch('https://api.stripe.com/v1/charges')
  await fetch('https://api.stripe.com/v1/charges')
  net.assertSentCount(2)
})
```
