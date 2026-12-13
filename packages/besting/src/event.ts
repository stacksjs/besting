/**
 * Event Testing & Faking Utilities (`besting/event`)
 *
 * Dispatch, listen, fake, and write Laravel-inspired assertions on events
 * with automatic `afterEach` cleanup.
 */
import { afterEach } from 'bun:test'

export interface DispatchedEvent<T = unknown> {
  name: string
  payload: T
  timestamp: number
}

export type EventListener<T = unknown> = (payload: T) => void | Promise<void>
export type EventPredicate<T = any> = (payload: T) => boolean

export interface EventBusFake extends Disposable {
  dispatch: <T = unknown>(name: string, payload?: T) => Promise<void>
  listen: <T = unknown>(name: string, listener: EventListener<T>) => () => void
  recorded: (name?: string) => DispatchedEvent[]
  assertDispatched: <T = any>(name: string, predicateOrTimes?: EventPredicate<T> | number) => EventBusFake
  assertDispatchedTimes: (name: string, times: number) => EventBusFake
  assertNotDispatched: <T = any>(name: string, predicate?: EventPredicate<T>) => EventBusFake
  assertNothingDispatched: () => EventBusFake
  assertDispatchedInOrder: (names: readonly string[]) => EventBusFake
  clear: () => void
  restore: () => void
}

const listeners = new Map<string, Set<EventListener>>()
let faking = false
let onlyFakedEvents: Set<string> | null = null
let history: DispatchedEvent[] = []

export function resetEvents(): void {
  faking = false
  onlyFakedEvents = null
  history = []
}

async function dispatchEvent<T = unknown>(name: string, payload?: T): Promise<void> {
  const entry: DispatchedEvent<T> = { name, payload: payload as T, timestamp: Date.now() }
  if (faking) {
    history.push(entry)
    if (!onlyFakedEvents || onlyFakedEvents.has(name))
      return
  }

  const set = listeners.get(name)
  if (!set)
    return
  for (const fn of set)
    await fn(payload)
}

function listenEvent<T = unknown>(name: string, listener: EventListener<T>): () => void {
  if (!listeners.has(name))
    listeners.set(name, new Set())
  const set = listeners.get(name)!
  set.add(listener as EventListener)
  return () => {
    set.delete(listener as EventListener)
  }
}

function buildHandle(): EventBusFake {
  const handle: EventBusFake = {
    dispatch: dispatchEvent,
    listen: listenEvent,
    recorded: (name?: string) => (name ? history.filter(e => e.name === name) : [...history]),
    assertDispatched: <T = any>(name: string, predicateOrTimes?: EventPredicate<T> | number) => {
      const matching = history.filter(e => e.name === name)
      if (typeof predicateOrTimes === 'number') {
        if (matching.length !== predicateOrTimes)
          throw new Error(`Expected event "${name}" to be dispatched ${predicateOrTimes} time(s), got ${matching.length}.`)
        return handle
      }
      if (typeof predicateOrTimes === 'function') {
        if (!matching.some(e => predicateOrTimes(e.payload as T)))
          throw new Error(`Expected event "${name}" to be dispatched matching predicate. Dispatched ${matching.length} time(s).`)
        return handle
      }
      if (matching.length === 0)
        throw new Error(`Expected event "${name}" to be dispatched, but it was never dispatched.`)
      return handle
    },
    assertDispatchedTimes: (name: string, times: number) => handle.assertDispatched(name, times),
    assertNotDispatched: <T = any>(name: string, predicate?: EventPredicate<T>) => {
      const matching = history.filter(e => e.name === name)
      const hit = predicate ? matching.some(e => predicate(e.payload as T)) : matching.length > 0
      if (hit)
        throw new Error(`Expected event "${name}" not to be dispatched.`)
      return handle
    },
    assertNothingDispatched: () => {
      if (history.length > 0)
        throw new Error(`Expected no events to be dispatched, got: [${history.map(e => e.name).join(', ')}].`)
      return handle
    },
    assertDispatchedInOrder: (names: readonly string[]) => {
      let cursor = 0
      for (const expected of names) {
        const idx = history.findIndex((e, i) => i >= cursor && e.name === expected)
        if (idx === -1)
          throw new Error(`Expected events [${names.join(' -> ')}] in order; actual: [${history.map(e => e.name).join(' -> ')}].`)
        cursor = idx + 1
      }
      return handle
    },
    clear: () => { history = [] },
    restore: () => resetEvents(),
    [Symbol.dispose]: () => resetEvents(),
  }
  return handle
}

export interface EventsHelper {
  fake: (onlyEvents?: readonly string[]) => EventBusFake
  dispatch: typeof dispatchEvent
  listen: typeof listenEvent
  clearListeners: () => void
  restore: () => void
}

export const events: EventsHelper = {
  fake(onlyEvents?: readonly string[]): EventBusFake {
    faking = true
    onlyFakedEvents = onlyEvents ? new Set(onlyEvents) : null
    history = []
    return buildHandle()
  },
  dispatch: dispatchEvent,
  listen: listenEvent,
  clearListeners: () => { listeners.clear() },
  restore: resetEvents,
}

export const event: EventsHelper = events

try {
  afterEach(() => resetEvents())
}
catch {}
