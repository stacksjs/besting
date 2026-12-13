/**
 * In-Memory DynamoDB Single-Table Fake (`besting/dynamodb`)
 *
 * Zero-Docker deterministic fake supporting PK/SK keys, GSIs, `putItem`,
 * `getItem`, `updateItem`, `deleteItem`, `batchWrite`, `query` (`begins_with`,
 * `between`, exact), `scan`, conditional writes, and fluent assertions.
 */
import { registerTestCleanup } from './process'

export interface DynamoTableSchema {
  pk: string
  sk?: string
  gsis?: Record<string, { pk: string, sk?: string }>
}

export interface DynamoQueryOptions {
  pk: string
  skEquals?: string
  skBeginsWith?: string
  skBetween?: readonly [string, string]
  indexName?: string
  limit?: number
  reverse?: boolean
}

export class FakeDynamoDB implements Disposable {
  private readonly schemas = new Map<string, DynamoTableSchema>()
  private readonly tables = new Map<string, Map<string, Record<string, unknown>>>()

  constructor() {
    registerTestCleanup(() => { this.clear() })
  }

  private compositeKey(schema: DynamoTableSchema, item: Record<string, unknown>): string {
    const pkVal = String(item[schema.pk] ?? '')
    if (!pkVal)
      throw new Error(`DynamoDB item missing partition key "${schema.pk}".`)
    if (schema.sk) {
      const skVal = String(item[schema.sk] ?? '')
      if (!skVal)
        throw new Error(`DynamoDB item missing sort key "${schema.sk}".`)
      return `${pkVal}#${skVal}`
    }
    return pkVal
  }

  private getTable(name: string): { schema: DynamoTableSchema, rows: Map<string, Record<string, unknown>> } {
    const schema = this.schemas.get(name)
    const rows = this.tables.get(name)
    if (!schema || !rows)
      throw new Error(`DynamoDB table "${name}" does not exist. Call createTable() first.`)
    return { schema, rows }
  }

  createTable(name: string, schema: DynamoTableSchema = { pk: 'PK', sk: 'SK' }): this {
    this.schemas.set(name, schema)
    this.tables.set(name, new Map())
    return this
  }

  putItem(table: string, item: Record<string, unknown>, options: { conditionNotExists?: boolean } = {}): this {
    const { schema, rows } = this.getTable(table)
    const k = this.compositeKey(schema, item)
    if (options.conditionNotExists && rows.has(k))
      throw new Error(`ConditionalCheckFailedException: item "${k}" already exists in "${table}".`)
    rows.set(k, structuredClone(item))
    return this
  }

  getItem<T = Record<string, unknown>>(table: string, key: Record<string, unknown>): T | null {
    const { schema, rows } = this.getTable(table)
    const k = this.compositeKey(schema, key)
    const hit = rows.get(k)
    return hit ? structuredClone(hit) as T : null
  }

  updateItem<T = Record<string, unknown>>(table: string, key: Record<string, unknown>, patch: Record<string, unknown>): T {
    const { schema, rows } = this.getTable(table)
    const k = this.compositeKey(schema, key)
    const existing = rows.get(k) ?? { ...key }
    const next = { ...existing, ...patch }
    rows.set(k, structuredClone(next))
    return structuredClone(next) as T
  }

  deleteItem(table: string, key: Record<string, unknown>): boolean {
    const { schema, rows } = this.getTable(table)
    const k = this.compositeKey(schema, key)
    return rows.delete(k)
  }

  batchWrite(table: string, ops: { put?: Record<string, unknown>[], delete?: Record<string, unknown>[] }): this {
    for (const item of ops.put ?? [])
      this.putItem(table, item)
    for (const key of ops.delete ?? [])
      this.deleteItem(table, key)
    return this
  }

  query<T = Record<string, unknown>>(table: string, options: DynamoQueryOptions): T[] {
    const { schema, rows } = this.getTable(table)
    const keySpec = options.indexName ? schema.gsis?.[options.indexName] : schema
    if (!keySpec)
      throw new Error(`Unknown DynamoDB index "${options.indexName}" on table "${table}".`)

    let matched = Array.from(rows.values()).filter((item) => {
      if (String(item[keySpec.pk] ?? '') !== options.pk)
        return false
      if (keySpec.sk) {
        const skVal = String(item[keySpec.sk] ?? '')
        if (options.skEquals !== undefined && skVal !== options.skEquals)
          return false
        if (options.skBeginsWith !== undefined && !skVal.startsWith(options.skBeginsWith))
          return false
        if (options.skBetween !== undefined && (skVal < options.skBetween[0] || skVal > options.skBetween[1]))
          return false
      }
      return true
    })

    if (keySpec.sk) {
      const skField = keySpec.sk
      matched.sort((a, b) => String(a[skField] ?? '').localeCompare(String(b[skField] ?? '')))
      if (options.reverse)
        matched.reverse()
    }

    if (options.limit !== undefined)
      matched = matched.slice(0, options.limit)

    return matched.map(i => structuredClone(i) as T)
  }

  scan<T = Record<string, unknown>>(table: string, predicate?: (item: Record<string, unknown>) => boolean): T[] {
    const { rows } = this.getTable(table)
    const list = Array.from(rows.values())
    return (predicate ? list.filter(predicate) : list).map(i => structuredClone(i) as T)
  }

  assertItemExists(table: string, key: Record<string, unknown>): this {
    if (!this.getItem(table, key))
      throw new Error(`Expected DynamoDB item ${JSON.stringify(key)} to exist in "${table}".`)
    return this
  }

  assertItemMissing(table: string, key: Record<string, unknown>): this {
    if (this.getItem(table, key))
      throw new Error(`Expected DynamoDB item ${JSON.stringify(key)} to be missing from "${table}".`)
    return this
  }

  assertItemCount(table: string, expected: number): this {
    const { rows } = this.getTable(table)
    if (rows.size !== expected)
      throw new Error(`Expected DynamoDB table "${table}" to have ${expected} item(s), got ${rows.size}.`)
    return this
  }

  clear(): this {
    for (const rows of this.tables.values())
      rows.clear()
    return this
  }

  [Symbol.dispose](): void {
    this.clear()
  }
}

export interface DynamoDbHelper {
  fake: () => FakeDynamoDB
}

export const dynamodb: DynamoDbHelper = {
  fake: () => new FakeDynamoDB(),
}
