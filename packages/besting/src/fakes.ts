/**
 * Unified Laravel-Style Fakes (`besting/fakes`)
 *
 * In-memory, zero-dependency Mail, Queue/Bus, Storage Disk, and Notification
 * fakes with expressive assertions and automatic `afterEach` cleanup.
 */
import { afterEach } from 'bun:test'
import { registerTestCleanup } from './process'

// =============================================================================
// Mail Fake
// =============================================================================

export interface SentMailRecord {
  to: string[]
  cc: string[]
  bcc: string[]
  from?: string
  subject: string
  html?: string
  text?: string
  mailable?: string
  attachments?: Array<{ filename: string, content?: string | Uint8Array }>
  sentAt: number
}

export class MailMessageAssertion {
  readonly message: SentMailRecord

  constructor(message: SentMailRecord) {
    this.message = message
  }

  hasTo(email: string): boolean {
    return this.message.to.includes(email)
  }

  hasCc(email: string): boolean {
    return this.message.cc.includes(email)
  }

  hasSubject(expected: string | RegExp): boolean {
    return expected instanceof RegExp ? expected.test(this.message.subject) : this.message.subject.includes(expected)
  }

  seeInHtml(text: string): boolean {
    return (this.message.html ?? '').includes(text)
  }

  seeInText(text: string): boolean {
    return (this.message.text ?? '').includes(text)
  }
}

export class FakeMailer implements Disposable {
  private readonly sentMessages: SentMailRecord[] = []

  send(input: {
    to: string | string[]
    cc?: string | string[]
    bcc?: string | string[]
    from?: string
    subject: string
    html?: string
    text?: string
    mailable?: string | (new (...args: any[]) => unknown)
    attachments?: Array<{ filename: string, content?: string | Uint8Array }>
  }): this {
    const toList = (v?: string | string[]): string[] => (v ? (Array.isArray(v) ? v : [v]) : [])
    this.sentMessages.push({
      to: toList(input.to),
      cc: toList(input.cc),
      bcc: toList(input.bcc),
      from: input.from,
      subject: input.subject,
      html: input.html,
      text: input.text,
      mailable: typeof input.mailable === 'function' ? input.mailable.name : input.mailable,
      attachments: input.attachments,
      sentAt: Date.now(),
    })
    return this
  }

  sent(): SentMailRecord[] {
    return [...this.sentMessages]
  }

  assertSent(
    mailableOrPredicate: string | (new (...args: any[]) => unknown) | ((msg: MailMessageAssertion) => boolean),
    predicate?: (msg: MailMessageAssertion) => boolean,
  ): this {
    if (typeof mailableOrPredicate === 'function' && !mailableOrPredicate.prototype?.constructor?.name) {
      const hit = this.sentMessages.some(m => (mailableOrPredicate as (msg: MailMessageAssertion) => boolean)(new MailMessageAssertion(m)))
      if (!hit)
        throw new Error('Expected matching email to be sent.')
      return this
    }

    const name = typeof mailableOrPredicate === 'string' ? mailableOrPredicate : mailableOrPredicate.name
    const matching = this.sentMessages.filter(m => m.mailable === name || m.subject === name)
    const ok = predicate ? matching.some(m => predicate(new MailMessageAssertion(m))) : matching.length > 0
    if (!ok)
      throw new Error(`Expected mail "${name}" to be sent. Sent: [${this.sentMessages.map(m => m.mailable ?? m.subject).join(', ')}]`)
    return this
  }

  assertSentCount(expected: number): this {
    if (this.sentMessages.length !== expected)
      throw new Error(`Expected ${expected} email(s) sent, got ${this.sentMessages.length}.`)
    return this
  }

  assertNothingSent(): this {
    return this.assertSentCount(0)
  }

  assertNoUnrenderedVariables(): this {
    for (const m of this.sentMessages) {
      const combined = `${m.subject} ${m.html ?? ''} ${m.text ?? ''}`
      const hit = /\{\{[^}]+\}\}/.exec(combined)
      if (hit)
        throw new Error(`Unrendered template variable "${hit[0]}" found in sent email "${m.subject}".`)
    }
    return this
  }

  assertAllImagesHaveAlt(): this {
    for (const m of this.sentMessages) {
      if (!m.html)
        continue
      for (const img of m.html.matchAll(/<img\b[^>]*>/gi)) {
        if (!/\balt=["'][^"']*["']/i.test(img[0]))
          throw new Error(`Image missing alt attribute in sent email "${m.subject}": ${img[0]}`)
      }
    }
    return this
  }

  assertHasPlainTextAlternative(): this {
    for (const m of this.sentMessages) {
      if (m.html && (!m.text || !m.text.trim()))
        throw new Error(`HTML email "${m.subject}" is missing a plain-text alternative body.`)
    }
    return this
  }

  clear(): this {
    this.sentMessages.length = 0
    return this
  }

  [Symbol.dispose](): void {
    this.clear()
  }
}

// =============================================================================
// Queue / Bus Fake
// =============================================================================

export interface DispatchedJobRecord<T = unknown> {
  job: string
  payload: T
  queue: string
  delayMs?: number
  pushedAt: number
}

export class FakeQueue implements Disposable {
  private readonly jobs: DispatchedJobRecord[] = []
  private readonly chains: string[][] = []
  private readonly batches: string[][] = []
  private readonly dlq: Array<{ job: string, payload?: unknown, reason: string, failedAt: number }> = []

  push<T = unknown>(
    job: string | (new (...args: any[]) => unknown),
    payload?: T,
    options: { queue?: string, delayMs?: number } = {},
  ): this {
    const name = typeof job === 'string' ? job : job.name
    this.jobs.push({
      job: name,
      payload: payload as T,
      queue: options.queue ?? 'default',
      delayMs: options.delayMs,
      pushedAt: Date.now(),
    })
    return this
  }

  chain(jobs: Array<string | (new (...args: any[]) => unknown)>): this {
    const names = jobs.map(j => (typeof j === 'string' ? j : j.name))
    this.chains.push(names)
    for (const n of names)
      this.push(n)
    return this
  }

  batch(jobs: Array<string | (new (...args: any[]) => unknown)>): this {
    const names = jobs.map(j => (typeof j === 'string' ? j : j.name))
    this.batches.push(names)
    for (const n of names)
      this.push(n)
    return this
  }

  pushed(): DispatchedJobRecord[] {
    return [...this.jobs]
  }

  assertPushed<T = any>(
    job: string | (new (...args: any[]) => unknown),
    predicateOrTimes?: number | ((record: DispatchedJobRecord<T>) => boolean),
  ): this {
    const name = typeof job === 'string' ? job : job.name
    const matching = this.jobs.filter(j => j.job === name)
    if (typeof predicateOrTimes === 'number') {
      if (matching.length !== predicateOrTimes)
        throw new Error(`Expected job "${name}" to be pushed ${predicateOrTimes} time(s), got ${matching.length}.`)
      return this
    }
    if (typeof predicateOrTimes === 'function') {
      if (!matching.some(j => predicateOrTimes(j as DispatchedJobRecord<T>)))
        throw new Error(`Expected job "${name}" to be pushed matching predicate.`)
      return this
    }
    if (matching.length === 0)
      throw new Error(`Expected job "${name}" to be pushed, but it was not.`)
    return this
  }

  assertPushedOn(queueName: string, job: string | (new (...args: any[]) => unknown)): this {
    const name = typeof job === 'string' ? job : job.name
    if (!this.jobs.some(j => j.job === name && j.queue === queueName))
      throw new Error(`Expected job "${name}" to be pushed onto queue "${queueName}".`)
    return this
  }

  assertNotPushed(job: string | (new (...args: any[]) => unknown)): this {
    const name = typeof job === 'string' ? job : job.name
    if (this.jobs.some(j => j.job === name))
      throw new Error(`Expected job "${name}" not to be pushed.`)
    return this
  }

  assertNothingPushed(): this {
    if (this.jobs.length > 0)
      throw new Error(`Expected 0 jobs pushed, got ${this.jobs.length}.`)
    return this
  }

  assertChained(expected: Array<string | (new (...args: any[]) => unknown)>): this {
    const names = expected.map(j => (typeof j === 'string' ? j : j.name))
    const ok = this.chains.some(c => c.length === names.length && c.every((n, i) => n === names[i]))
    if (!ok)
      throw new Error(`Expected job chain [${names.join(' -> ')}] to be dispatched.`)
    return this
  }

  assertBatched(predicate?: (jobs: string[]) => boolean): this {
    const ok = predicate ? this.batches.some(predicate) : this.batches.length > 0
    if (!ok)
      throw new Error('Expected matching job batch to be dispatched.')
    return this
  }

  moveToDeadLetter(job: string | (new (...args: any[]) => unknown), reason: string, payload?: unknown): this {
    const name = typeof job === 'string' ? job : job.name
    this.dlq.push({ job: name, payload, reason, failedAt: Date.now() })
    return this
  }

  deadLetters(): Array<{ job: string, payload?: unknown, reason: string, failedAt: number }> {
    return [...this.dlq]
  }

  assertMovedToDeadLetter(job: string | (new (...args: any[]) => unknown), reasonMatch?: string | RegExp): this {
    const name = typeof job === 'string' ? job : job.name
    const matching = this.dlq.filter(d => d.job === name)
    if (matching.length === 0)
      throw new Error(`Expected job "${name}" to be moved to Dead-Letter Queue.`)
    if (reasonMatch !== undefined) {
      const ok = matching.some(d => (reasonMatch instanceof RegExp ? reasonMatch.test(d.reason) : d.reason.includes(reasonMatch)))
      if (!ok)
        throw new Error(`Dead-Letter Queue entry for "${name}" did not match reason ${String(reasonMatch)}.`)
    }
    return this
  }

  clear(): this {
    this.jobs.length = 0
    this.chains.length = 0
    this.batches.length = 0
    this.dlq.length = 0
    return this
  }

  [Symbol.dispose](): void {
    this.clear()
  }
}

// =============================================================================
// Storage Disk Fake
// =============================================================================

export class FakeStorageDisk implements Disposable {
  readonly disk: string
  private readonly files = new Map<string, Uint8Array>()

  constructor(disk: string = 'local') {
    this.disk = disk
  }

  private normalize(filePath: string): string {
    return filePath.replace(/^\/+/, '')
  }

  put(filePath: string, content: string | Uint8Array): this {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
    this.files.set(this.normalize(filePath), bytes)
    return this
  }

  get(filePath: string): Uint8Array | null {
    return this.files.get(this.normalize(filePath)) ?? null
  }

  getText(filePath: string): string | null {
    const bytes = this.get(filePath)
    return bytes ? new TextDecoder().decode(bytes) : null
  }

  exists(filePath: string): boolean {
    return this.files.has(this.normalize(filePath))
  }

  delete(filePath: string): boolean {
    return this.files.delete(this.normalize(filePath))
  }

  allFiles(): string[] {
    return Array.from(this.files.keys()).sort()
  }

  size(filePath: string): number {
    return this.get(filePath)?.byteLength ?? 0
  }

  assertExists(filePath: string): this {
    if (!this.exists(filePath))
      throw new Error(`Expected file "${filePath}" to exist on disk "${this.disk}".`)
    return this
  }

  assertMissing(filePath: string): this {
    if (this.exists(filePath))
      throw new Error(`Expected file "${filePath}" to be missing on disk "${this.disk}".`)
    return this
  }

  assertContains(filePath: string, substring: string): this {
    const text = this.getText(filePath)
    if (text === null || !text.includes(substring))
      throw new Error(`Expected file "${filePath}" on disk "${this.disk}" to contain "${substring}".`)
    return this
  }

  assertSize(filePath: string, expectedBytes: number): this {
    this.assertExists(filePath)
    const actual = this.size(filePath)
    if (actual !== expectedBytes)
      throw new Error(`Expected file "${filePath}" size ${expectedBytes} bytes, got ${actual}.`)
    return this
  }

  clear(): this {
    this.files.clear()
    return this
  }

  [Symbol.dispose](): void {
    this.clear()
  }
}

// =============================================================================
// Notification Fake
// =============================================================================

export interface SentNotificationRecord {
  notifiable: unknown
  notification: string
  channels: string[]
  payload?: unknown
  sentAt: number
}

export class FakeNotifications implements Disposable {
  private readonly records: SentNotificationRecord[] = []

  send(
    notifiable: unknown,
    notification: string | (new (...args: any[]) => unknown),
    channels: string[] = ['mail'],
    payload?: unknown,
  ): this {
    const name = typeof notification === 'string' ? notification : notification.name
    this.records.push({ notifiable, notification: name, channels, payload, sentAt: Date.now() })
    return this
  }

  sent(): SentNotificationRecord[] {
    return [...this.records]
  }

  assertSentTo(
    notifiable: unknown,
    notification: string | (new (...args: any[]) => unknown),
    channels?: string[],
  ): this {
    const name = typeof notification === 'string' ? notification : notification.name
    const hit = this.records.some((r) => {
      const sameTarget = r.notifiable === notifiable
        || (typeof r.notifiable === 'object' && typeof notifiable === 'object' && r.notifiable !== null && notifiable !== null
          && (r.notifiable as any).id !== undefined && (r.notifiable as any).id === (notifiable as any).id)
      if (!sameTarget || r.notification !== name)
        return false
      if (channels && !channels.every(c => r.channels.includes(c)))
        return false
      return true
    })
    if (!hit)
      throw new Error(`Expected notification "${name}" to be sent to target${channels ? ` via [${channels.join(', ')}]` : ''}.`)
    return this
  }

  assertNothingSent(): this {
    if (this.records.length > 0)
      throw new Error(`Expected 0 notifications sent, got ${this.records.length}.`)
    return this
  }

  clear(): this {
    this.records.length = 0
    return this
  }

  [Symbol.dispose](): void {
    this.clear()
  }
}

// =============================================================================
// Singleton Facades with Automatic `afterEach` Restore
// =============================================================================

let activeMail: FakeMailer | null = null
let activeQueue: FakeQueue | null = null
let activeNotifications: FakeNotifications | null = null
const activeDisks = new Map<string, FakeStorageDisk>()

export const mail: { fake: () => FakeMailer, current: () => FakeMailer, restore: () => void } = {
  fake: () => {
    activeMail = new FakeMailer()
    return activeMail
  },
  current: () => {
    activeMail ??= new FakeMailer()
    return activeMail
  },
  restore: () => { activeMail = null },
}

export const queue: { fake: () => FakeQueue, current: () => FakeQueue, restore: () => void } = {
  fake: () => {
    activeQueue = new FakeQueue()
    return activeQueue
  },
  current: () => {
    activeQueue ??= new FakeQueue()
    return activeQueue
  },
  restore: () => { activeQueue = null },
}

export const storage: { fake: (disk?: string) => FakeStorageDisk, disk: (disk?: string) => FakeStorageDisk, restore: (disk?: string) => void } = {
  fake: (disk: string = 'local') => {
    const fakeDisk = new FakeStorageDisk(disk)
    activeDisks.set(disk, fakeDisk)
    return fakeDisk
  },
  disk: (disk: string = 'local') => {
    if (!activeDisks.has(disk))
      activeDisks.set(disk, new FakeStorageDisk(disk))
    return activeDisks.get(disk)!
  },
  restore: (disk?: string) => {
    if (disk)
      activeDisks.delete(disk)
    else
      activeDisks.clear()
  },
}

export const notifications: { fake: () => FakeNotifications, current: () => FakeNotifications, restore: () => void } = {
  fake: () => {
    activeNotifications = new FakeNotifications()
    return activeNotifications
  },
  current: () => {
    activeNotifications ??= new FakeNotifications()
    return activeNotifications
  },
  restore: () => { activeNotifications = null },
}

export function restoreAllFakes(): void {
  activeMail = null
  activeQueue = null
  activeNotifications = null
  activeDisks.clear()
}

// =============================================================================
// Wave 3 Fakes: SMS, Push (APNs/FCM), Chat/Slack, Search Engine & Redis
// =============================================================================

export interface SentSmsRecord {
  to: string
  body: string
  from?: string
  sentAt: number
}

export class FakeSms implements Disposable {
  private readonly records: SentSmsRecord[] = []
  constructor() { registerTestCleanup(() => { this.clear() }) }
  send(msg: { to: string, body: string, from?: string }): this {
    this.records.push({ ...msg, sentAt: Date.now() })
    return this
  }

  sent(): SentSmsRecord[] { return [...this.records] }
  assertSentTo(phone: string, bodyMatch?: string | RegExp): this {
    const hits = this.records.filter(r => r.to === phone)
    if (hits.length === 0)
      throw new Error(`Expected SMS sent to "${phone}", found none.`)
    if (bodyMatch !== undefined) {
      const ok = hits.some(r => (bodyMatch instanceof RegExp ? bodyMatch.test(r.body) : r.body.includes(bodyMatch)))
      if (!ok)
        throw new Error(`SMS to "${phone}" did not match ${String(bodyMatch)}.`)
    }
    return this
  }

  assertNothingSent(): this {
    if (this.records.length > 0)
      throw new Error(`Expected 0 SMS messages sent, got ${this.records.length}.`)
    return this
  }

  clear(): this {
    this.records.length = 0
    return this
  }
  [Symbol.dispose](): void { this.clear() }
}

export interface SentPushRecord {
  token: string
  title: string
  body: string
  platform?: 'apns' | 'fcm'
  data?: Record<string, unknown>
  sentAt: number
}

export class FakePush implements Disposable {
  private readonly records: SentPushRecord[] = []
  constructor() { registerTestCleanup(() => { this.clear() }) }
  send(msg: { token: string, title: string, body: string, platform?: 'apns' | 'fcm', data?: Record<string, unknown> }): this {
    this.records.push({ ...msg, sentAt: Date.now() })
    return this
  }

  sent(): SentPushRecord[] { return [...this.records] }
  assertSentTo(token: string, match?: string | RegExp): this {
    const hits = this.records.filter(r => r.token === token)
    if (hits.length === 0)
      throw new Error(`Expected push notification sent to token "${token}".`)
    if (match !== undefined) {
      const ok = hits.some((r) => {
        const txt = `${r.title} ${r.body}`
        return match instanceof RegExp ? match.test(txt) : txt.includes(match)
      })
      if (!ok)
        throw new Error(`Push notification to "${token}" did not match ${String(match)}.`)
    }
    return this
  }

  assertNothingSent(): this {
    if (this.records.length > 0)
      throw new Error(`Expected 0 push notifications sent, got ${this.records.length}.`)
    return this
  }

  clear(): this {
    this.records.length = 0
    return this
  }
  [Symbol.dispose](): void { this.clear() }
}

export interface SentChatRecord {
  channel: string
  text: string
  blocks?: unknown[]
  sentAt: number
}

export class FakeChat implements Disposable {
  private readonly records: SentChatRecord[] = []
  constructor() { registerTestCleanup(() => { this.clear() }) }
  send(msg: { channel: string, text: string, blocks?: unknown[] }): this {
    this.records.push({ ...msg, sentAt: Date.now() })
    return this
  }

  sent(): SentChatRecord[] { return [...this.records] }
  assertPostedTo(channel: string, match?: string | RegExp): this {
    const hits = this.records.filter(r => r.channel === channel)
    if (hits.length === 0)
      throw new Error(`Expected chat message posted to "${channel}".`)
    if (match !== undefined) {
      const ok = hits.some(r => (match instanceof RegExp ? match.test(r.text) : r.text.includes(match)))
      if (!ok)
        throw new Error(`Chat message to "${channel}" did not match ${String(match)}.`)
    }
    return this
  }

  assertNothingPosted(): this {
    if (this.records.length > 0)
      throw new Error(`Expected 0 chat messages posted, got ${this.records.length}.`)
    return this
  }

  clear(): this {
    this.records.length = 0
    return this
  }
  [Symbol.dispose](): void { this.clear() }
}

export class FakeSearch implements Disposable {
  private readonly indexes = new Map<string, Map<string, Record<string, unknown>>>()
  constructor() { registerTestCleanup(() => { this.clear() }) }

  index(indexName: string, doc: Record<string, unknown> & { id: string | number }): this {
    if (!this.indexes.has(indexName))
      this.indexes.set(indexName, new Map())
    this.indexes.get(indexName)!.set(String(doc.id), structuredClone(doc))
    return this
  }

  delete(indexName: string, id: string | number): boolean {
    return this.indexes.get(indexName)?.delete(String(id)) ?? false
  }

  search<T = Record<string, unknown>>(
    indexName: string,
    query: string,
    options: { filter?: Record<string, unknown>, limit?: number } = {},
  ): T[] {
    const docs = Array.from(this.indexes.get(indexName)?.values() ?? [])
    const needle = query.trim().toLowerCase()
    const matched = docs.filter((doc) => {
      if (options.filter) {
        for (const [k, v] of Object.entries(options.filter)) {
          if (doc[k] !== v)
            return false
        }
      }
      if (!needle)
        return true
      return JSON.stringify(doc).toLowerCase().includes(needle)
    })
    return (options.limit !== undefined ? matched.slice(0, options.limit) : matched) as T[]
  }

  assertIndexed(indexName: string, id: string | number): this {
    if (!this.indexes.get(indexName)?.has(String(id)))
      throw new Error(`Expected document "${id}" to be indexed in "${indexName}".`)
    return this
  }

  assertNotIndexed(indexName: string, id: string | number): this {
    if (this.indexes.get(indexName)?.has(String(id)))
      throw new Error(`Expected document "${id}" NOT to be indexed in "${indexName}".`)
    return this
  }

  clear(): this {
    this.indexes.clear()
    return this
  }
  [Symbol.dispose](): void { this.clear() }
}

export class FakeRedis implements Disposable {
  private readonly store = new Map<string, { value: string, expiresAt?: number }>()
  private readonly hashes = new Map<string, Map<string, string>>()
  private readonly lists = new Map<string, string[]>()
  private readonly zsets = new Map<string, Map<string, number>>()
  private readonly channels = new Map<string, Set<(msg: string) => void>>()

  constructor() { registerTestCleanup(() => { this.flushall() }) }

  private isExpired(entry: { expiresAt?: number }): boolean {
    return entry.expiresAt !== undefined && Date.now() >= entry.expiresAt
  }

  set(key: string, value: string | number, options: { exSec?: number, pxMs?: number } = {}): 'OK' {
    const ttlMs = options.pxMs ?? (options.exSec !== undefined ? options.exSec * 1000 : undefined)
    this.store.set(key, {
      value: String(value),
      expiresAt: ttlMs !== undefined ? Date.now() + ttlMs : undefined,
    })
    return 'OK'
  }

  get(key: string): string | null {
    const entry = this.store.get(key)
    if (!entry)
      return null
    if (this.isExpired(entry)) {
      this.store.delete(key)
      return null
    }
    return entry.value
  }

  del(key: string): number {
    let deleted = 0
    if (this.store.delete(key))
      deleted++
    if (this.hashes.delete(key))
      deleted++
    if (this.lists.delete(key))
      deleted++
    if (this.zsets.delete(key))
      deleted++
    return deleted
  }

  incr(key: string): number {
    const cur = Number.parseInt(this.get(key) ?? '0', 10)
    const next = cur + 1
    const existing = this.store.get(key)
    this.store.set(key, { value: String(next), expiresAt: existing?.expiresAt })
    return next
  }

  expire(key: string, seconds: number): boolean {
    const entry = this.store.get(key)
    if (!entry)
      return false
    entry.expiresAt = Date.now() + seconds * 1000
    return true
  }

  ttl(key: string): number {
    const entry = this.store.get(key)
    if (!entry || this.isExpired(entry))
      return -2
    if (entry.expiresAt === undefined)
      return -1
    return Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000))
  }

  hset(key: string, field: string, value: string): number {
    if (!this.hashes.has(key))
      this.hashes.set(key, new Map())
    const h = this.hashes.get(key)!
    const isNew = !h.has(field)
    h.set(field, value)
    return isNew ? 1 : 0
  }

  hget(key: string, field: string): string | null {
    return this.hashes.get(key)?.get(field) ?? null
  }

  hgetall(key: string): Record<string, string> {
    return Object.fromEntries(this.hashes.get(key)?.entries() ?? [])
  }

  lpush(key: string, ...values: string[]): number {
    if (!this.lists.has(key))
      this.lists.set(key, [])
    const list = this.lists.get(key)!
    for (const v of values)
      list.unshift(v)
    return list.length
  }

  lrange(key: string, start: number, stop: number): string[] {
    const list = this.lists.get(key) ?? []
    const end = stop < 0 ? list.length + stop + 1 : stop + 1
    return list.slice(start, end)
  }

  zadd(key: string, score: number, member: string): number {
    if (!this.zsets.has(key))
      this.zsets.set(key, new Map())
    const z = this.zsets.get(key)!
    const isNew = !z.has(member)
    z.set(member, score)
    return isNew ? 1 : 0
  }

  zrange(key: string, start: number = 0, stop: number = -1): string[] {
    const entries = Array.from(this.zsets.get(key)?.entries() ?? []).sort((a, b) => a[1] - b[1]).map(e => e[0])
    const end = stop < 0 ? entries.length + stop + 1 : stop + 1
    return entries.slice(start, end)
  }

  subscribe(channel: string, listener: (msg: string) => void): () => void {
    if (!this.channels.has(channel))
      this.channels.set(channel, new Set())
    this.channels.get(channel)!.add(listener)
    return () => { this.channels.get(channel)?.delete(listener) }
  }

  publish(channel: string, message: string): number {
    const subs = this.channels.get(channel)
    if (!subs)
      return 0
    for (const cb of subs)
      cb(message)
    return subs.size
  }

  assertHas(key: string, expectedValue?: string): this {
    const actual = this.get(key)
    if (actual === null)
      throw new Error(`Expected Redis key "${key}" to exist.`)
    if (expectedValue !== undefined && actual !== expectedValue)
      throw new Error(`Expected Redis key "${key}"="${expectedValue}", got "${actual}".`)
    return this
  }

  assertMissing(key: string): this {
    if (this.get(key) !== null)
      throw new Error(`Expected Redis key "${key}" to be missing.`)
    return this
  }

  flushall(): this {
    this.store.clear()
    this.hashes.clear()
    this.lists.clear()
    this.zsets.clear()
    this.channels.clear()
    return this
  }

  [Symbol.dispose](): void { this.flushall() }
}

export const sms: { fake: () => FakeSms } = { fake: () => new FakeSms() }
export const push: { fake: () => FakePush } = { fake: () => new FakePush() }
export const chat: { fake: () => FakeChat } = { fake: () => new FakeChat() }
export const search: { fake: () => FakeSearch } = { fake: () => new FakeSearch() }
export const redis: { fake: () => FakeRedis } = { fake: () => new FakeRedis() }

try {
  afterEach(() => restoreAllFakes())
}
catch {}
