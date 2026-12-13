import { cache } from '../src/cache'
import { describe, expect, test } from '../src/test'
import { clock } from '../src/time'

describe('Cache Testing (`besting/cache`)', () => {
  test('tracks hits, misses, remember(), and TTL synced with clock.travel()', async () => {
    clock.freeze('2026-06-01T12:00:00Z')
    const store = cache.fake()

    expect(store.get('missing-key')).toBeUndefined()
    store.assertMissed('missing-key').assertMissCount(1)

    const val = await store.remember('stats', 60, () => ({ users: 100 }))
    expect(val).toEqual({ users: 100 })
    store.assertHas('stats').assertValue('stats', { users: 100 })

    expect(store.get('stats')).toEqual({ users: 100 })
    store.assertHit('stats').assertHitCount(1)

    clock.travel(90).seconds()
    store.assertMissing('stats')
  })
})
