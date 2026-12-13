/**
 * Laravel-Inspired Database Testing Utilities (`besting/db`)
 *
 * Powered by Bun's native `bun:sqlite` with disposable test databases,
 * sub-millisecond binary snapshot/restore, transactions, destructive DB
 * guardrails, query counting (N+1 detector), migrations, seeders, and
 * typed model factories with built-in seeded fake data generators.
 */
import { Database as BunSqlite } from 'bun:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export interface FakeDataHelpers {
  uuid: () => string
  email: (prefix?: string) => string
  name: () => string
  slug: (prefix?: string) => string
  int: (min?: number, max?: number) => number
  boolean: () => boolean
  word: () => string
  sentence: (words?: number) => string
  isoDate: () => string
  pick: <T>(items: readonly T[]) => T
  sequence: () => number
}

const FIRST_NAMES = ['Ada', 'Linus', 'Grace', 'Ken', 'Margaret', 'Dennis', 'Alan', 'Barbara', 'Chris', 'Taylor']
const LAST_NAMES = ['Lovelace', 'Torvalds', 'Hopper', 'Thompson', 'Hamilton', 'Ritchie', 'Turing', 'Liskov', 'Breuer', 'Otwell']
const WORDS = ['alpha', 'bravo', 'craft', 'stacks', 'signal', 'native', 'swift', 'stream', 'pulse', 'vector', 'pixel', 'orbit']

export function createFakeHelpers(startSeq: number = 1): FakeDataHelpers {
  let seq = startSeq
  const next = (): number => seq++

  return {
    sequence: () => next(),
    uuid: () => crypto.randomUUID(),
    email: (prefix: string = 'user') => `${prefix}${next()}@stacksjs.test`,
    name: () => {
      const n = next()
      return `${FIRST_NAMES[n % FIRST_NAMES.length]} ${LAST_NAMES[(n * 3) % LAST_NAMES.length]}`
    },
    slug: (prefix: string = 'item') => `${prefix}-${next()}`,
    int: (min: number = 1, max: number = 1000) => {
      const n = next()
      return min + ((n * 7919) % Math.max(1, max - min + 1))
    },
    boolean: () => next() % 2 === 0,
    word: () => WORDS[next() % WORDS.length],
    sentence: (words: number = 6) => {
      const out: string[] = []
      for (let i = 0; i < words; i++)
        out.push(WORDS[next() % WORDS.length])
      return `${out[0][0].toUpperCase()}${out[0].slice(1)} ${out.slice(1).join(' ')}.`
    },
    isoDate: () => new Date().toISOString(),
    pick: <T>(items: readonly T[]): T => items[next() % items.length],
  }
}

export type MigrationFn = (db: TestDatabase) => void | Promise<void>
export type SeederFn = (db: TestDatabase) => void | Promise<void>

export interface FactoryBuilder<T extends Record<string, unknown>> {
  state: (name: string, modifier: Partial<T> | ((row: T, faker: FakeDataHelpers) => Partial<T>)) => FactoryBuilder<T>
  has: (stateName: string) => FactoryBuilder<T>
  count: (n: number) => FactoryBuilder<T>
  sequence: (...overrides: Array<Partial<T>>) => FactoryBuilder<T>
  make: (overrides?: Partial<T>) => T
  makeMany: (count?: number, overrides?: Partial<T>) => T[]
  create: (overrides?: Partial<T>) => T
  createMany: (count?: number, overrides?: Partial<T>) => T[]
}

const registeredMigrations: MigrationFn[] = []
const registeredSeeders = new Map<string, SeederFn>()

export function migration(fn: MigrationFn): void {
  registeredMigrations.push(fn)
}

export function seeder(name: string, fn: SeederFn): void {
  registeredSeeders.set(name, fn)
}

export function clearRegisteredDbHooks(): void {
  registeredMigrations.length = 0
  registeredSeeders.clear()
}

function buildWhereClause(where: Record<string, unknown>): { sql: string, params: unknown[] } {
  const entries = Object.entries(where)
  if (entries.length === 0)
    return { sql: '', params: [] }
  const parts: string[] = []
  const params: unknown[] = []
  for (const [col, val] of entries) {
    if (val === null) {
      parts.push(`"${col}" IS NULL`)
    }
    else {
      parts.push(`"${col}" = ?`)
      params.push(val)
    }
  }
  return { sql: ` WHERE ${parts.join(' AND ')}`, params }
}

export class TestDatabase implements Disposable, AsyncDisposable {
  readonly filePath: string
  readonly isMemory: boolean
  private sqlite: BunSqlite
  private readonly ownsFile: boolean
  private readonly cleanupDir: string | null
  private readonly isTestMarked: boolean
  private queryLog: Array<{ sql: string, params: unknown[] }> = []
  private snapshotBuffer: Uint8Array | null = null
  private closed = false

  constructor(options: {
    filePath?: string
    ownsFile?: boolean
    cleanupDir?: string | null
    allowDestructive?: boolean
  } = {}) {
    this.filePath = options.filePath ?? ':memory:'
    this.isMemory = this.filePath === ':memory:'
    this.ownsFile = Boolean(options.ownsFile)
    this.cleanupDir = options.cleanupDir ?? null
    this.isTestMarked = Boolean(options.allowDestructive)
      || this.isMemory
      || this.ownsFile
      || /test|tmp|temp|spec|besting/i.test(this.filePath)
    this.sqlite = new BunSqlite(this.filePath)
  }

  get connection(): BunSqlite {
    return this.sqlite
  }

  private assertSafeForDestructive(action: string): void {
    if (!this.isTestMarked) {
      throw new Error(
        `Refusing destructive database operation "${action}" on non-test database "${this.filePath}". Pass { allowDestructive: true } or use db.disposable().`,
      )
    }
  }

  exec(sql: string): this {
    this.queryLog.push({ sql, params: [] })
    this.sqlite.exec(sql)
    return this
  }

  raw(sql: string, params: unknown[] = []): unknown[] {
    this.queryLog.push({ sql, params })
    return this.sqlite.query(sql).all(...(params as any[]))
  }

  run(sql: string, params: unknown[] = []): { changes: number, lastInsertRowid: number | bigint } {
    this.queryLog.push({ sql, params })
    return this.sqlite.query(sql).run(...(params as any[]))
  }

  insert<T extends Record<string, unknown>>(table: string, row: T): T & { id?: number } {
    const keys = Object.keys(row)
    const cols = keys.map(k => `"${k}"`).join(', ')
    const placeholders = keys.map(() => '?').join(', ')
    const values = keys.map(k => row[k])
    const res = this.run(`INSERT INTO "${table}" (${cols}) VALUES (${placeholders})`, values)
    return {
      ...(row.id === undefined && res.lastInsertRowid ? { id: Number(res.lastInsertRowid) } : {}),
      ...row,
    }
  }

  select<T = Record<string, unknown>>(table: string, where: Record<string, unknown> = {}): T[] {
    const clause = buildWhereClause(where)
    return this.raw(`SELECT * FROM "${table}"${clause.sql}`, clause.params) as T[]
  }

  count(table: string, where: Record<string, unknown> = {}): number {
    const clause = buildWhereClause(where)
    const rows = this.raw(`SELECT COUNT(*) as cnt FROM "${table}"${clause.sql}`, clause.params) as Array<{ cnt: number }>
    return Number(rows[0]?.cnt ?? 0)
  }

  truncate(table: string): this {
    this.assertSafeForDestructive(`truncate(${table})`)
    this.exec(`DELETE FROM "${table}"`)
    return this
  }

  async migrate(migrations: MigrationFn[] = registeredMigrations): Promise<this> {
    for (const fn of migrations)
      await fn(this)
    return this
  }

  async seed(nameOrFn?: string | SeederFn): Promise<this> {
    if (typeof nameOrFn === 'function') {
      await nameOrFn(this)
      return this
    }
    if (typeof nameOrFn === 'string') {
      const fn = registeredSeeders.get(nameOrFn)
      if (!fn)
        throw new Error(`Unknown database seeder: "${nameOrFn}"`)
      await fn(this)
      return this
    }
    for (const fn of registeredSeeders.values())
      await fn(this)
    return this
  }

  /** Capture a fast binary snapshot of the current SQLite state for sub-ms restore. */
  snapshot(): this {
    this.snapshotBuffer = this.sqlite.serialize()
    return this
  }

  /** Restore the database to its previously captured binary snapshot. */
  restore(): this {
    this.assertSafeForDestructive('restore()')
    if (!this.snapshotBuffer)
      throw new Error('No database snapshot captured yet. Call db.snapshot() first.')
    if (this.isMemory) {
      this.sqlite.close()
      this.sqlite = BunSqlite.deserialize(this.snapshotBuffer)
    }
    else {
      this.sqlite.close()
      fs.writeFileSync(this.filePath, this.snapshotBuffer)
      this.sqlite = new BunSqlite(this.filePath)
    }
    return this
  }

  /** Run `fn` inside a transaction that is ALWAYS rolled back afterward. */
  async transaction<T>(fn: (db: TestDatabase) => T | Promise<T>): Promise<T> {
    this.exec('BEGIN')
    try {
      return await fn(this)
    }
    finally {
      try {
        this.exec('ROLLBACK')
      }
      catch {}
    }
  }

  // --- Query Counting / N+1 Detection ---

  queries(): Array<{ sql: string, params: unknown[] }> {
    return [...this.queryLog]
  }

  clearQueryLog(): this {
    this.queryLog = []
    return this
  }

  async assertQueryCount(
    expectedOrPredicate: number | ((count: number) => boolean),
    fn: () => unknown | Promise<unknown>,
  ): Promise<this> {
    const before = this.queryLog.length
    await fn()
    const delta = this.queryLog.length - before
    const ok = typeof expectedOrPredicate === 'function'
      ? expectedOrPredicate(delta)
      : delta === expectedOrPredicate
    if (!ok) {
      const recent = this.queryLog.slice(before).map(q => q.sql).join('\n  ')
      throw new Error(`Database query count assertion failed: executed ${delta} query(ies).\nQueries:\n  ${recent}`)
    }
    return this
  }

  // --- Readable Laravel-Style Assertions ---

  assertHas(table: string, where: Record<string, unknown>): this {
    const cnt = this.count(table, where)
    if (cnt === 0)
      throw new Error(`Expected table "${table}" to contain a row matching ${JSON.stringify(where)}.`)
    return this
  }

  assertExists(table: string, where: Record<string, unknown>): this {
    return this.assertHas(table, where)
  }

  assertMissing(table: string, where: Record<string, unknown>): this {
    const cnt = this.count(table, where)
    if (cnt > 0)
      throw new Error(`Expected table "${table}" not to contain a row matching ${JSON.stringify(where)}, found ${cnt}.`)
    return this
  }

  assertCount(table: string, expected: number, where: Record<string, unknown> = {}): this {
    const actual = this.count(table, where)
    if (actual !== expected)
      throw new Error(`Expected table "${table}" to have ${expected} row(s), got ${actual}.`)
    return this
  }

  assertSoftDeleted(table: string, where: Record<string, unknown>, deletedAtColumn: string = 'deleted_at'): this {
    const rows = this.select<Record<string, unknown>>(table, where)
    if (rows.length === 0)
      throw new Error(`Expected soft-deleted row in "${table}" matching ${JSON.stringify(where)}, but no row exists.`)
    if (!rows.some(r => r[deletedAtColumn] !== null && r[deletedAtColumn] !== undefined))
      throw new Error(`Expected row in "${table}" matching ${JSON.stringify(where)} to have non-null "${deletedAtColumn}".`)
    return this
  }

  // --- Typed Model Factory Builder ---

  factory<T extends Record<string, unknown>>(
    table: string,
    definition?: T | ((faker: FakeDataHelpers) => T),
  ): FactoryBuilder<T> {
    const faker = createFakeHelpers()
    const states = new Map<string, Partial<T> | ((row: T, f: FakeDataHelpers) => Partial<T>)>()
    const activeStates: string[] = []
    let defaultCount = 1
    let seqOverrides: Array<Partial<T>> = []
    let seqIndex = 0
    const baseDef = definition ?? (() => ({} as T))

    const buildOne = (overrides: Partial<T> = {}): T => {
      let row: T = typeof baseDef === 'function'
        ? { ...(baseDef as (f: FakeDataHelpers) => T)(faker) }
        : { ...baseDef }

      for (const stateName of activeStates) {
        const mod = states.get(stateName)
        if (!mod)
          throw new Error(`Unknown factory state "${stateName}" on table "${table}".`)
        const patch = typeof mod === 'function' ? mod(row, faker) : mod
        row = { ...row, ...patch }
      }

      if (seqOverrides.length > 0) {
        const seqPatch = seqOverrides[seqIndex % seqOverrides.length]
        seqIndex++
        row = { ...row, ...seqPatch }
      }

      return { ...row, ...overrides }
    }

    const builder: FactoryBuilder<T> = {
      state: (name, modifier) => {
        states.set(name, modifier)
        return builder
      },
      has: (stateName) => {
        activeStates.push(stateName)
        return builder
      },
      count: (n) => {
        defaultCount = Math.max(1, n)
        return builder
      },
      sequence: (...overrides) => {
        seqOverrides = overrides
        return builder
      },
      make: (overrides) => buildOne(overrides),
      makeMany: (n, overrides) => Array.from({ length: n ?? defaultCount }, () => buildOne(overrides)),
      create: (overrides) => this.insert(table, buildOne(overrides)),
      createMany: (n, overrides) => Array.from({ length: n ?? defaultCount }, () => this.insert(table, buildOne(overrides))),
    }

    return builder
  }

  close(): void {
    if (this.closed)
      return
    this.closed = true
    try {
      this.sqlite.close()
    }
    catch {}
    if (this.ownsFile && this.cleanupDir) {
      try {
        fs.rmSync(this.cleanupDir, { recursive: true, force: true })
      }
      catch {}
    }
  }

  [Symbol.dispose](): void {
    this.close()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close()
  }
}

export type SqlDialect = 'postgres' | 'mysql' | 'sqlite'

export interface SqlDriverAdapter {
  dialect?: SqlDialect
  query: (sql: string, params?: unknown[]) => Promise<unknown[]> | unknown[]
  exec: (sql: string) => Promise<void> | void
  close?: () => Promise<void> | void
}

export interface SqlTestDatabaseOptions {
  dialect?: SqlDialect
  schema?: string
}

function quoteIdent(ident: string, dialect: SqlDialect): string {
  return dialect === 'mysql' ? `\`${ident.replace(/`/g, '``')}\`` : `"${ident.replace(/"/g, '""')}"`
}

function placeholder(index: number, dialect: SqlDialect): string {
  return dialect === 'postgres' ? `$${index}` : '?'
}

function buildDialectWhere(where: Record<string, unknown>, dialect: SqlDialect): { sql: string, params: unknown[] } {
  const entries = Object.entries(where)
  if (entries.length === 0)
    return { sql: '', params: [] }
  const parts: string[] = []
  const params: unknown[] = []
  let idx = 1
  for (const [col, val] of entries) {
    const q = quoteIdent(col, dialect)
    if (val === null) {
      parts.push(`${q} IS NULL`)
    }
    else {
      parts.push(`${q} = ${placeholder(idx++, dialect)}`)
      params.push(val)
    }
  }
  return { sql: ` WHERE ${parts.join(' AND ')}`, params }
}

function detectDialect(url: string): SqlDialect {
  if (/^mysql/i.test(url))
    return 'mysql'
  if (/^postgres/i.test(url))
    return 'postgres'
  return 'sqlite'
}

function createBunSqlAdapter(url: string, explicitDialect?: SqlDialect): SqlDriverAdapter {
  const dialect = explicitDialect ?? detectDialect(url)
  const BunAny = Bun as any
  if (typeof BunAny.SQL !== 'function') {
    throw new Error('Bun.SQL is not available in this runtime. Pass a SqlDriverAdapter or use db.memory()/db.disposable() for SQLite.')
  }
  const client = new BunAny.SQL(url)
  return {
    dialect,
    query: async (sql: string, params: unknown[] = []) => {
      if (typeof client.unsafe === 'function')
        return await client.unsafe(sql, params)
      return await client(sql)
    },
    exec: async (sql: string) => {
      if (typeof client.unsafe === 'function')
        await client.unsafe(sql)
      else
        await client(sql)
    },
    close: async () => {
      if (typeof client.close === 'function')
        await client.close()
    },
  }
}

function adaptTestDatabase(sqliteDb: TestDatabase): SqlDriverAdapter {
  return {
    dialect: 'sqlite',
    query: (sql: string, params: unknown[] = []) => sqliteDb.raw(sql, params),
    exec: (sql: string) => { sqliteDb.exec(sql) },
    close: () => sqliteDb.close(),
  }
}

/**
 * Multi-driver async SQL test harness supporting `Bun.SQL` (Postgres, MySQL, SQLite),
 * `TestDatabase`, or any custom `SqlDriverAdapter`.
 */
export class SqlTestDatabase implements AsyncDisposable {
  readonly dialect: SqlDialect
  readonly schema: string | null
  private readonly adapter: SqlDriverAdapter
  private queryLog: Array<{ sql: string, params: unknown[] }> = []
  private closed = false

  constructor(source: string | SqlDriverAdapter | TestDatabase, options: SqlTestDatabaseOptions = {}) {
    if (source instanceof TestDatabase) {
      this.adapter = adaptTestDatabase(source)
      this.dialect = options.dialect ?? 'sqlite'
    }
    else if (typeof source === 'string') {
      this.adapter = createBunSqlAdapter(source, options.dialect)
      this.dialect = options.dialect ?? this.adapter.dialect ?? detectDialect(source)
    }
    else {
      this.adapter = source
      this.dialect = options.dialect ?? source.dialect ?? 'postgres'
    }
    this.schema = options.schema ?? null
  }

  private qualifyTable(table: string): string {
    const qTable = quoteIdent(table, this.dialect)
    if (this.schema && this.dialect !== 'sqlite')
      return `${quoteIdent(this.schema, this.dialect)}.${qTable}`
    return qTable
  }

  async createSchema(schemaName: string): Promise<this> {
    if (this.dialect === 'postgres') {
      const q = quoteIdent(schemaName, 'postgres')
      await this.exec(`CREATE SCHEMA IF NOT EXISTS ${q}`)
      await this.exec(`SET search_path TO ${q}`)
    }
    else if (this.dialect === 'mysql') {
      const q = quoteIdent(schemaName, 'mysql')
      await this.exec(`CREATE DATABASE IF NOT EXISTS ${q}`)
      await this.exec(`USE ${q}`)
    }
    return this
  }

  async dropSchema(schemaName: string): Promise<this> {
    if (this.dialect === 'postgres')
      await this.exec(`DROP SCHEMA IF EXISTS ${quoteIdent(schemaName, 'postgres')} CASCADE`)
    else if (this.dialect === 'mysql')
      await this.exec(`DROP DATABASE IF EXISTS ${quoteIdent(schemaName, 'mysql')}`)
    return this
  }

  async exec(sql: string): Promise<this> {
    this.queryLog.push({ sql, params: [] })
    await this.adapter.exec(sql)
    return this
  }

  async raw<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    this.queryLog.push({ sql, params })
    return await this.adapter.query(sql, params) as T[]
  }

  async insert<T extends Record<string, unknown>>(table: string, row: T): Promise<T> {
    const keys = Object.keys(row)
    const cols = keys.map(k => quoteIdent(k, this.dialect)).join(', ')
    const ph = keys.map((_, i) => placeholder(i + 1, this.dialect)).join(', ')
    const values = keys.map(k => row[k])
    await this.raw(`INSERT INTO ${this.qualifyTable(table)} (${cols}) VALUES (${ph})`, values)
    return { ...row }
  }

  async select<T = Record<string, unknown>>(table: string, where: Record<string, unknown> = {}): Promise<T[]> {
    const clause = buildDialectWhere(where, this.dialect)
    return await this.raw<T>(`SELECT * FROM ${this.qualifyTable(table)}${clause.sql}`, clause.params)
  }

  async count(table: string, where: Record<string, unknown> = {}): Promise<number> {
    const clause = buildDialectWhere(where, this.dialect)
    const rows = await this.raw<{ cnt: number | string }>(`SELECT COUNT(*) as cnt FROM ${this.qualifyTable(table)}${clause.sql}`, clause.params)
    return Number(rows[0]?.cnt ?? 0)
  }

  async transaction<T>(fn: (db: SqlTestDatabase) => T | Promise<T>): Promise<T> {
    await this.exec('BEGIN')
    try {
      return await fn(this)
    }
    finally {
      try {
        await this.exec('ROLLBACK')
      }
      catch {}
    }
  }

  queries(): Array<{ sql: string, params: unknown[] }> {
    return [...this.queryLog]
  }

  clearQueryLog(): this {
    this.queryLog = []
    return this
  }

  async assertQueryCount(
    expectedOrPredicate: number | ((count: number) => boolean),
    fn: () => unknown | Promise<unknown>,
  ): Promise<this> {
    const before = this.queryLog.length
    await fn()
    const delta = this.queryLog.length - before
    const ok = typeof expectedOrPredicate === 'function' ? expectedOrPredicate(delta) : delta === expectedOrPredicate
    if (!ok)
      throw new Error(`SQL query count assertion failed: executed ${delta} query(ies).`)
    return this
  }

  async assertHas(table: string, where: Record<string, unknown>): Promise<this> {
    const cnt = await this.count(table, where)
    if (cnt === 0)
      throw new Error(`Expected table "${table}" to contain a row matching ${JSON.stringify(where)}.`)
    return this
  }

  async assertMissing(table: string, where: Record<string, unknown>): Promise<this> {
    const cnt = await this.count(table, where)
    if (cnt > 0)
      throw new Error(`Expected table "${table}" not to contain a row matching ${JSON.stringify(where)}, found ${cnt}.`)
    return this
  }

  async assertCount(table: string, expected: number, where: Record<string, unknown> = {}): Promise<this> {
    const actual = await this.count(table, where)
    if (actual !== expected)
      throw new Error(`Expected table "${table}" to have ${expected} row(s), got ${actual}.`)
    return this
  }

  async close(): Promise<void> {
    if (this.closed)
      return
    this.closed = true
    await this.adapter.close?.()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

export interface DbHelper {
  memory: () => TestDatabase
  connect: (filePath: string, options?: { allowDestructive?: boolean }) => TestDatabase
  disposable: (prefix?: string) => TestDatabase
  sql: (source: string | SqlDriverAdapter | TestDatabase, options?: SqlTestDatabaseOptions) => SqlTestDatabase
  assertMigrationReversible: (up: MigrationFn, down: MigrationFn) => Promise<void>
  assertZeroDowntimeSql: (sql: string, options?: { dialect?: SqlDialect }) => void
  faker: (startSeq?: number) => FakeDataHelpers
}

function readSqliteSchema(database: TestDatabase): string {
  const rows = database.raw(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`) as Array<{ type: string, name: string, sql: string }>
  return JSON.stringify(rows)
}

export const db: DbHelper = {
  memory: () => new TestDatabase({ filePath: ':memory:' }),
  connect: (filePath: string, options: { allowDestructive?: boolean } = {}) =>
    new TestDatabase({ filePath, allowDestructive: options.allowDestructive }),
  disposable: (prefix: string = 'besting-db-') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    const filePath = path.join(dir, 'test.sqlite')
    return new TestDatabase({ filePath, ownsFile: true, cleanupDir: dir, allowDestructive: true })
  },
  sql: (source: string | SqlDriverAdapter | TestDatabase, options?: SqlTestDatabaseOptions) =>
    new SqlTestDatabase(source, options),
  async assertMigrationReversible(up: MigrationFn, down: MigrationFn): Promise<void> {
    using testDb = db.memory()
    const initialSchema = readSqliteSchema(testDb)
    await up(testDb)
    const afterUp = readSqliteSchema(testDb)
    await down(testDb)
    const afterDown = readSqliteSchema(testDb)
    if (afterDown !== initialSchema)
      throw new Error(`Migration down() did not restore initial schema.\nExpected: ${initialSchema}\nActual:   ${afterDown}`)
    await up(testDb)
    const afterReUp = readSqliteSchema(testDb)
    if (afterReUp !== afterUp)
      throw new Error(`Migration up() is not idempotently repeatable after down().`)
  },
  assertZeroDowntimeSql(sql: string, options: { dialect?: SqlDialect } = {}): void {
    const hazards: Array<{ label: string, re: RegExp }> = [
      { label: 'DROP TABLE (destructive table removal)', re: /\bDROP\s+TABLE\b/i },
      { label: 'DROP COLUMN (breaks running app instances)', re: /\bDROP\s+COLUMN\b/i },
      { label: 'TRUNCATE TABLE (destructive data wipe)', re: /\bTRUNCATE\s+TABLE\b/i },
      { label: 'ALTER COLUMN TYPE (acquires ACCESS EXCLUSIVE lock)', re: /\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i },
    ]
    const violations: string[] = []
    for (const h of hazards) {
      if (h.re.test(sql))
        violations.push(h.label)
    }
    // ADD COLUMN ... NOT NULL without DEFAULT
    if (/\bADD\s+(?:COLUMN\s+)?\S+\s+[^;]*\bNOT\s+NULL\b/i.test(sql) && !/\bDEFAULT\b/i.test(sql))
      violations.push('ADD COLUMN ... NOT NULL without DEFAULT (rewrites table / breaks old writers)')
    // Postgres CREATE INDEX without CONCURRENTLY
    if ((options.dialect ?? 'postgres') === 'postgres' && /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql) && !/\bCONCURRENTLY\b/i.test(sql))
      violations.push('CREATE INDEX without CONCURRENTLY locks writes on Postgres')

    if (violations.length > 0)
      throw new Error(`Zero-downtime SQL migration check failed:\n  - ${violations.join('\n  - ')}`)
  },
  faker: createFakeHelpers,
}
