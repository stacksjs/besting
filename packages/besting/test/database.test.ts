import { clearRegisteredDbHooks, db, migration, seeder } from '../src/database'
import { describe, expect, test } from '../src/test'

describe('Database Testing (`besting/db`)', () => {
  test('supports disposable SQLite, migrations, seeders, factories, snapshots, transactions, and N+1 guard', async () => {
    clearRegisteredDbHooks()
    migration((conn) => {
      conn.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL DEFAULT 'member',
          deleted_at TEXT
        )
      `)
    })
    seeder('admin', (conn) => {
      conn.insert('users', { name: 'Admin', email: 'admin@stacksjs.test', role: 'admin' })
    })

    using database = db.disposable('besting-db-test-')
    await database.migrate()
    await database.seed('admin')

    database.assertHas('users', { email: 'admin@stacksjs.test', role: 'admin' }).assertCount('users', 1)

    // Snapshot & fast restore
    database.snapshot()

    const users = database.factory<{ name: string, email: string, role: string }>('users', f => ({
      name: f.name(),
      email: f.email('member'),
      role: 'member',
    }))
      .state('moderator', { role: 'moderator' })

    const created = users.has('moderator').createMany(3)
    expect(created).toHaveCount(3)
    database.assertCount('users', 4)

    // Transaction rollback
    await database.transaction(async (tx) => {
      tx.insert('users', { name: 'Temp', email: 'temp@stacksjs.test', role: 'member' })
      tx.assertHas('users', { email: 'temp@stacksjs.test' })
    })
    database.assertMissing('users', { email: 'temp@stacksjs.test' })

    // Soft-delete assertion
    database.insert('users', { name: 'Archived', email: 'old@stacksjs.test', role: 'member', deleted_at: '2026-01-01' })
    database.assertSoftDeleted('users', { email: 'old@stacksjs.test' })

    // Query count (N+1 detector)
    await database.assertQueryCount(c => c === 1, () => {
      database.select('users', { role: 'moderator' })
    })

    // Restore back to snapshot (only admin remains)
    database.restore()
    database.assertCount('users', 1).assertHas('users', { email: 'admin@stacksjs.test' })
  })
})
