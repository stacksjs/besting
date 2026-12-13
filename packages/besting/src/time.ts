/**
 * Expressive Clock & Time-Travel Testing Utilities
 *
 * Built on Bun's native `setSystemTime()` with automatic `afterEach` restoration,
 * fluent `clock.travel(5).days()` syntax, and scoped `withFrozen()` helpers.
 */
import { afterEach, beforeEach, setSystemTime } from 'bun:test'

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
}

interface TimeState {
  frozen: boolean
  frozenAt: Date | null
  inTest: boolean
  modifiedInTest: boolean
}

const state: TimeState = {
  frozen: false,
  frozenAt: null,
  inTest: false,
  modifiedInTest: false,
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
  if (state.inTest)
    state.modifiedInTest = true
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

export function travelTo(at: TimeLike): Date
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
}

try {
  beforeEach(() => {
    state.inTest = true
    state.modifiedInTest = false
  })
  afterEach(() => {
    state.inTest = false
    if (state.modifiedInTest)
      travelBack()
  })
}
catch {
  // Loaded outside `bun test`
}
