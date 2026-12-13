/**
 * Expressive Clock, Time Travel & Deterministic Fake Timers (`besting/time`)
 *
 * Combines Bun's `setSystemTime()` with deterministic virtual `setTimeout`,
 * `setInterval`, and `requestAnimationFrame` advancement (`clock.useFakeTimers()`,
 * `clock.advanceBy(ms)`, `clock.runAllTimers()`) + automatic `afterEach` restore.
 */
import { afterEach, beforeEach, setSystemTime } from 'bun:test'
import { registerTestCleanup } from './process'

export type TimeLike = Date | string | number
export type TimeTravelCallback<T> = (now: Date) => T

export interface TimeTravelBuilder {
  milliseconds: () => Date
  seconds: () => Date
  minutes: () => Date
  hours: () => Date
  days: () => Date
  weeks: () => Date
  months: () => Date
  years: () => Date
}

export interface ClockController {
  freeze: {
    (at?: TimeLike): Date
    <T>(callback: TimeTravelCallback<T>): T
    <T>(at: TimeLike, callback: TimeTravelCallback<T>): T
  }
  freezeSecond: (at?: TimeLike) => Date
  travel: (amount: number) => TimeTravelBuilder
  travelTo: {
    (at: TimeLike): Date
    <T>(at: TimeLike, callback: TimeTravelCallback<T>): T
  }
  travelBack: () => void
  useRealTime: () => void
  withFrozen: <T>(at: TimeLike, callback: TimeTravelCallback<T>) => T
  now: () => Date
  isFrozen: () => boolean
  useFakeTimers: (at?: TimeLike) => Date
  restoreTimers: () => void
  advanceBy: (ms: number) => Promise<void>
  advanceToNextTimer: () => Promise<boolean>
  runAllTimers: (maxIterations?: number) => Promise<number>
  pendingTimersCount: () => number
  areTimersFake: () => boolean
}

interface ScheduledTimer {
  id: number
  kind: 'timeout' | 'interval' | 'raf'
  callback: (...args: any[]) => unknown
  args: unknown[]
  delayMs: number
  dueAt: number
  cleared: boolean
}

interface TimeState {
  frozen: boolean
  frozenAt: Date | null
  inTest: boolean
  modifiedInTest: boolean
  fakeTimersActive: boolean
  virtualNow: number
  nextTimerId: number
  timers: Map<number, ScheduledTimer>
  origSetTimeout: typeof globalThis.setTimeout | null
  origClearTimeout: typeof globalThis.clearTimeout | null
  origSetInterval: typeof globalThis.setInterval | null
  origClearInterval: typeof globalThis.clearInterval | null
  // eslint-disable-next-line pickier/no-unused-vars
  origRaf: ((cb: FrameRequestCallback) => number) | null
  // eslint-disable-next-line pickier/no-unused-vars
  origCancelRaf: ((id: number) => void) | null
}

const state: TimeState = {
  frozen: false,
  frozenAt: null,
  inTest: false,
  modifiedInTest: false,
  fakeTimersActive: false,
  virtualNow: Date.now(),
  nextTimerId: 1,
  timers: new Map(),
  origSetTimeout: null,
  origClearTimeout: null,
  origSetInterval: null,
  origClearInterval: null,
  origRaf: null,
  origCancelRaf: null,
}

function toDate(at: TimeLike): Date {
  const date = at instanceof Date ? new Date(at.getTime()) : new Date(at)
  if (Number.isNaN(date.getTime()))
    throw new TypeError(`Invalid time value: ${JSON.stringify(at)}`)
  return date
}

function applyClock(target: Date): Date {
  setSystemTime(target)
  state.frozen = true
  state.frozenAt = new Date(target.getTime())
  state.virtualNow = target.getTime()
  if (state.inTest)
    state.modifiedInTest = true
  registerTestCleanup(() => travelBack())
  return new Date(target.getTime())
}

function runWithClock<T>(target: Date, callback: TimeTravelCallback<T>): T {
  const wasFrozen = state.frozen
  const prevAt = state.frozenAt ? new Date(state.frozenAt.getTime()) : null
  const wasModified = state.modifiedInTest

  const applied = applyClock(target)
  const restore = (): void => {
    if (wasFrozen && prevAt) {
      setSystemTime(prevAt)
      state.frozen = true
      state.frozenAt = prevAt
      state.virtualNow = prevAt.getTime()
    }
    else {
      setSystemTime()
      state.frozen = false
      state.frozenAt = null
    }
    state.modifiedInTest = wasModified
  }

  try {
    const result = callback(applied)
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function')
      return Promise.resolve(result).finally(restore) as unknown as T
    restore()
    return result
  }
  catch (err) {
    restore()
    throw err
  }
}

function addMonths(base: Date, months: number): Date {
  const whole = Math.trunc(months)
  const result = new Date(base.getTime())
  const day = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + whole)
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate()
  result.setUTCDate(Math.min(day, lastDay))
  const fraction = months - whole
  if (fraction !== 0)
    result.setTime(result.getTime() + Math.round(fraction * 30 * 86_400_000))
  return result
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

export function useFakeTimers(at?: TimeLike): Date {
  const start = at === undefined ? new Date() : toDate(at)
  applyClock(start)

  if (state.fakeTimersActive)
    return new Date(state.virtualNow)

  state.fakeTimersActive = true
  registerTestCleanup(() => restoreTimers())
  state.timers.clear()
  state.origSetTimeout = globalThis.setTimeout
  state.origClearTimeout = globalThis.clearTimeout
  state.origSetInterval = globalThis.setInterval
  state.origClearInterval = globalThis.clearInterval
  state.origRaf = (globalThis as any).requestAnimationFrame ?? null
  state.origCancelRaf = (globalThis as any).cancelAnimationFrame ?? null

  const schedule = (kind: 'timeout' | 'interval' | 'raf', cb: (...args: any[]) => unknown, delay: number, args: unknown[]): number => {
    const id = state.nextTimerId++
    const safeDelay = Math.max(0, Number(delay) || 0)
    state.timers.set(id, {
      id,
      kind,
      callback: cb,
      args,
      delayMs: kind === 'interval' ? Math.max(1, safeDelay) : safeDelay,
      dueAt: state.virtualNow + safeDelay,
      cleared: false,
    })
    return id
  }

  const g = globalThis as Record<string, any>
  g.setTimeout = (cb: (...args: any[]) => unknown, delay: number = 0, ...args: unknown[]): number =>
    schedule('timeout', cb, delay, args)
  g.clearTimeout = (id?: number): void => {
    if (id !== undefined) {
      const t = state.timers.get(Number(id))
      if (t) {
        t.cleared = true
        state.timers.delete(Number(id))
      }
    }
  }
  g.setInterval = (cb: (...args: any[]) => unknown, delay: number = 0, ...args: unknown[]): number =>
    schedule('interval', cb, delay, args)
  g.clearInterval = (id?: number): void => {
    g.clearTimeout(id)
  }
  g.requestAnimationFrame = (cb: (ts: number) => void): number =>
    schedule('raf', () => cb(state.virtualNow), 16, [])
  g.cancelAnimationFrame = (id?: number): void => {
    g.clearTimeout(id)
  }

  return new Date(state.virtualNow)
}

export function restoreTimers(): void {
  if (!state.fakeTimersActive)
    return
  state.fakeTimersActive = false
  state.timers.clear()
  if (state.origSetTimeout)
    globalThis.setTimeout = state.origSetTimeout
  if (state.origClearTimeout)
    globalThis.clearTimeout = state.origClearTimeout
  if (state.origSetInterval)
    globalThis.setInterval = state.origSetInterval
  if (state.origClearInterval)
    globalThis.clearInterval = state.origClearInterval
  if (state.origRaf)
    (globalThis as any).requestAnimationFrame = state.origRaf
  else
    delete (globalThis as any).requestAnimationFrame
  if (state.origCancelRaf)
    (globalThis as any).cancelAnimationFrame = state.origCancelRaf
  else
    delete (globalThis as any).cancelAnimationFrame

  state.origSetTimeout = null
  state.origClearTimeout = null
  state.origSetInterval = null
  state.origClearInterval = null
  state.origRaf = null
  state.origCancelRaf = null
}

function nextDueTimer(untilMs: number): ScheduledTimer | null {
  let earliest: ScheduledTimer | null = null
  for (const timer of state.timers.values()) {
    if (timer.cleared || timer.dueAt > untilMs)
      continue
    if (!earliest || timer.dueAt < earliest.dueAt || (timer.dueAt === earliest.dueAt && timer.id < earliest.id))
      earliest = timer
  }
  return earliest
}

async function fireTimer(timer: ScheduledTimer): Promise<void> {
  state.virtualNow = timer.dueAt
  applyClock(new Date(state.virtualNow))

  if (timer.kind === 'interval') {
    timer.dueAt += timer.delayMs
  }
  else {
    state.timers.delete(timer.id)
  }

  await timer.callback(...timer.args)
  await flushMicrotasks()
}

export async function advanceTimersByTime(ms: number): Promise<void> {
  if (!state.fakeTimersActive)
    throw new Error('Call clock.useFakeTimers() before clock.advanceBy().')
  const target = state.virtualNow + Math.max(0, ms)
  let guard = 0
  while (guard++ < 10_000) {
    const due = nextDueTimer(target)
    if (!due)
      break
    await fireTimer(due)
  }
  state.virtualNow = target
  applyClock(new Date(state.virtualNow))
  await flushMicrotasks()
}

export async function advanceToNextTimer(): Promise<boolean> {
  if (!state.fakeTimersActive)
    throw new Error('Call clock.useFakeTimers() before clock.advanceToNextTimer().')
  const due = nextDueTimer(Number.POSITIVE_INFINITY)
  if (!due)
    return false
  await fireTimer(due)
  return true
}

export async function runAllTimers(maxIterations: number = 1000): Promise<number> {
  if (!state.fakeTimersActive)
    throw new Error('Call clock.useFakeTimers() before clock.runAllTimers().')
  let fired = 0
  while (fired < maxIterations) {
    const due = nextDueTimer(Number.POSITIVE_INFINITY)
    if (!due)
      return fired
    await fireTimer(due)
    fired++
  }
  throw new Error(`clock.runAllTimers() exceeded ${maxIterations} iterations (likely an uncleared setInterval).`)
}

// eslint-disable-next-line pickier/no-unused-vars
export function freezeTime(at?: TimeLike): Date
// eslint-disable-next-line pickier/no-unused-vars
export function freezeTime<T>(callback: TimeTravelCallback<T>): T
// eslint-disable-next-line pickier/no-unused-vars
export function freezeTime<T>(at: TimeLike, callback: TimeTravelCallback<T>): T
export function freezeTime<T>(
  atOrCallback?: TimeLike | TimeTravelCallback<T>,
  callback?: TimeTravelCallback<T>,
): Date | T {
  if (typeof atOrCallback === 'function')
    return runWithClock(new Date(), atOrCallback)
  const target = atOrCallback === undefined ? new Date() : toDate(atOrCallback)
  if (typeof callback === 'function')
    return runWithClock(target, callback)
  return applyClock(target)
}

export function freezeSecond(at?: TimeLike): Date {
  const target = at === undefined ? new Date() : toDate(at)
  target.setUTCMilliseconds(0)
  return applyClock(target)
}

// eslint-disable-next-line pickier/no-unused-vars
export function travelTo(at: TimeLike): Date
// eslint-disable-next-line pickier/no-unused-vars
export function travelTo<T>(at: TimeLike, callback: TimeTravelCallback<T>): T
export function travelTo<T>(at: TimeLike, callback?: TimeTravelCallback<T>): Date | T {
  const target = toDate(at)
  if (typeof callback === 'function')
    return runWithClock(target, callback)
  return applyClock(target)
}

export function travel(amount: number): TimeTravelBuilder {
  const shiftMs = (ms: number): Date => applyClock(new Date(Date.now() + ms))
  return {
    milliseconds: () => shiftMs(amount),
    seconds: () => shiftMs(amount * 1000),
    minutes: () => shiftMs(amount * 60_000),
    hours: () => shiftMs(amount * 3_600_000),
    days: () => shiftMs(amount * 86_400_000),
    weeks: () => shiftMs(amount * 7 * 86_400_000),
    months: () => applyClock(addMonths(new Date(), amount)),
    years: () => applyClock(addMonths(new Date(), amount * 12)),
  }
}

export function travelBack(): void {
  restoreTimers()
  setSystemTime()
  state.frozen = false
  state.frozenAt = null
  state.modifiedInTest = false
}

export function useRealTime(): void {
  travelBack()
}

export const clock: ClockController = {
  freeze: freezeTime,
  freezeSecond,
  travel,
  travelTo,
  travelBack,
  useRealTime,
  withFrozen: <T>(at: TimeLike, callback: TimeTravelCallback<T>): T => runWithClock(toDate(at), callback),
  now: () => new Date(),
  isFrozen: () => state.frozen,
  useFakeTimers,
  restoreTimers,
  advanceBy: advanceTimersByTime,
  advanceToNextTimer,
  runAllTimers,
  pendingTimersCount: () => state.timers.size,
  areTimersFake: () => state.fakeTimersActive,
}

try {
  beforeEach(() => {
    state.inTest = true
    state.modifiedInTest = false
  })
  afterEach(() => {
    state.inTest = false
    if (state.modifiedInTest || state.fakeTimersActive)
      travelBack()
  })
}
catch {
  // Loaded outside `bun test`
}
