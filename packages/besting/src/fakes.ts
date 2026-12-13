/**
 * Unified Laravel-Style Fakes (`besting/fakes`)
 *
 * In-memory, zero-dependency Mail, Queue/Bus, Storage Disk, and Notification
 * fakes with expressive assertions and automatic `afterEach` cleanup.
 */
import { afterEach } from 'bun:test'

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

  clear(): this {
    this.jobs.length = 0
    this.chains.length = 0
    this.batches.length = 0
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

try {
  afterEach(() => restoreAllFakes())
}
catch {}
