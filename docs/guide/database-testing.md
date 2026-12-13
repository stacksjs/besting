---
title: Database Testing
description: Disposable SQLite and Bun.sql Postgres/MySQL testing with snapshots, transactions, N+1 detection, and typed factories.
---

# Database Testing (`besting/db`)

## Disposable SQLite, Snapshots & Factories

```ts
import { test } from 'besting'
import { db } from 'besting/db'

test('snapshots, factories, transactions, and N+1 guard', async () => {
  using database = db.disposable()
  database.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)')
  database.snapshot()

  const users = database.factory('users', f => ({
    name: f.name(),
    email: f.email(),
  }))
  users.createMany(3)
  database.assertCount('users', 3)

  await database.assertQueryCount(c => c <= 1, () => {
    database.select('users')
  })

  database.restore()
  database.assertCount('users', 0)
})
```

## Multi-Driver SQL (`Bun.sql` Postgres & MySQL)

```ts
test('isolates Postgres schemas per worker', async () => {
  await using pg = db.sql(process.env.TEST_DATABASE_URL!, { schema: 'besting_w1' })
  await pg.createSchema('besting_w1')
  await pg.transaction(async (tx) => {
    await tx.insert('users', { email: 'ada@stacksjs.test' })
    await tx.assertHas('users', { email: 'ada@stacksjs.test' })
  })
  await pg.dropSchema('besting_w1')
})
```
