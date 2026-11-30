import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createStorage, prefixStorage, type Storage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { createConnectionRegistry, type ConnectionRegistry } from './connection-registry'
import { slowStorage } from '../../../../test/slow-storage'

function createTestStorage(): Storage {
  const root = createStorage({ driver: memoryDriver() })
  root.mount('nuxt-realtime', memoryDriver())
  return prefixStorage(root, 'nuxt-realtime')
}

describe('ConnectionRegistry', () => {
  let storage: Storage
  let registry: ConnectionRegistry

  beforeEach(() => {
    vi.useFakeTimers()
    storage = createTestStorage()
    registry = createConnectionRegistry(storage, { staleGraceMs: 50 })
  })

  afterEach(() => vi.useRealTimers())

  it('registers a fresh connection and can look it up', async () => {
    await registry.register('conn-1', 'socket-a', { name: 'Alice' })
    await expect(registry.lookup('conn-1')).resolves.toEqual({ socketId: 'socket-a', info: { name: 'Alice' }, staleAt: null })
  })

  it('lookup returns null for an unknown connectionId', async () => {
    await expect(registry.lookup('never-registered')).resolves.toBeNull()
  })

  it('markStale sets staleAt without touching socketId/info', async () => {
    await registry.register('conn-1', 'socket-a', { name: 'Alice' })
    await registry.markStale('conn-1', 'socket-a')
    const record = await registry.lookup('conn-1')
    expect(record?.staleAt).not.toBeNull()
    expect(record?.socketId).toBe('socket-a')
    expect(record?.info).toEqual({ name: 'Alice' })
  })

  it('markStale on an unknown connectionId is a no-op', async () => {
    await registry.markStale('never-registered', 'socket-a')
    await expect(registry.lookup('never-registered')).resolves.toBeNull()
  })

  it('markStale ignores a disconnect for a socketId that has since been superseded by a reclaim', async () => {
    await registry.register('conn-1', 'socket-a', { name: 'Alice' })
    await registry.markStale('conn-1', 'socket-a')
    await registry.reclaim('conn-1', 'socket-b')

    // A late/reordered disconnect event for the old socket-a must not re-stale socket-b's record.
    await registry.markStale('conn-1', 'socket-a')
    const record = await registry.lookup('conn-1')
    expect(record).toEqual({ socketId: 'socket-b', info: { name: 'Alice' }, staleAt: null })
  })

  it('reclaim clears staleness and updates the socketId, preserving info', async () => {
    await registry.register('conn-1', 'socket-a', { name: 'Alice' })
    await registry.markStale('conn-1', 'socket-a')

    await expect(registry.reclaim('conn-1', 'socket-b')).resolves.toBe(true)
    const record = await registry.lookup('conn-1')
    expect(record).toEqual({ socketId: 'socket-b', info: { name: 'Alice' }, staleAt: null })
  })

  it('reclaim on a never-registered connectionId returns false and registers nothing', async () => {
    await expect(registry.reclaim('conn-1', 'socket-a')).resolves.toBe(false)
    await expect(registry.lookup('conn-1')).resolves.toBeNull()
  })

  it('concurrent reclaims of the same stale connectionId report exactly one winner', async () => {
    // The reclaim mutex is claimOnce's optimistic write-then-verify, race-free under
    // Promise.all on any storage driver, plain memory included (see lock.test.ts).
    await registry.register('conn-1', 'socket-a', { name: 'Alice' })
    await registry.markStale('conn-1', 'socket-a')

    const results = await Promise.all([
      registry.reclaim('conn-1', 'socket-b'),
      registry.reclaim('conn-1', 'socket-c'),
    ])

    expect(results.filter(Boolean)).toHaveLength(1)
    const record = await registry.lookup('conn-1')
    expect(record?.staleAt).toBeNull()
    expect(['socket-b', 'socket-c']).toContain(record?.socketId)
  })

  it('reclaim on a still-active connectionId returns false and does not steal it from the live socket', async () => {
    await registry.register('conn-1', 'socket-a', { name: 'Alice' })

    await expect(registry.reclaim('conn-1', 'socket-b')).resolves.toBe(false)
    await expect(registry.lookup('conn-1')).resolves.toEqual({ socketId: 'socket-a', info: { name: 'Alice' }, staleAt: null })
  })

  it('isGraceExpired is false while active (staleAt null)', async () => {
    await registry.register('conn-1', 'socket-a')
    const record = await registry.lookup('conn-1')
    expect(registry.isGraceExpired(record!)).toBe(false)
  })

  it('isGraceExpired is false just after going stale, true once staleGraceMs has passed', async () => {
    await registry.register('conn-1', 'socket-a')
    await registry.markStale('conn-1', 'socket-a')
    const record = await registry.lookup('conn-1')

    expect(registry.isGraceExpired(record!)).toBe(false)
    vi.advanceTimersByTime(70)
    expect(registry.isGraceExpired(record!)).toBe(true)
  })

  it('remove deletes the entry', async () => {
    await registry.register('conn-1', 'socket-a')
    await registry.remove('conn-1')
    await expect(registry.lookup('conn-1')).resolves.toBeNull()
  })

  it('listIds returns every registered connectionId', async () => {
    await registry.register('conn-1', 'socket-a')
    await registry.register('conn-2', 'socket-b')
    await expect(registry.listIds()).resolves.toEqual(expect.arrayContaining(['conn-1', 'conn-2']))
  })

  describe('reclaim secret', () => {
    it('only reclaims a stale record when the issued secret is presented', async () => {
      await registry.register('conn-1', 'socket-a', null, 'the-secret')
      await registry.markStale('conn-1', 'socket-a')

      await expect(registry.reclaim('conn-1', 'socket-evil')).resolves.toBe(false)
      await expect(registry.reclaim('conn-1', 'socket-evil', 'guess')).resolves.toBe(false)
      await expect(registry.lookup('conn-1')).resolves.toMatchObject({ socketId: 'socket-a', staleAt: expect.any(Number) })

      await expect(registry.reclaim('conn-1', 'socket-b', 'the-secret')).resolves.toBe(true)
      await expect(registry.lookup('conn-1')).resolves.toMatchObject({ socketId: 'socket-b', staleAt: null })
    })

    it('still reclaims records that were registered without a secret', async () => {
      await registry.register('conn-1', 'socket-a')
      await registry.markStale('conn-1', 'socket-a')

      await expect(registry.reclaim('conn-1', 'socket-b')).resolves.toBe(true)
    })
  })

  it('exactly one concurrent reclaimer wins even when storage latency is random', async () => {
    vi.useRealTimers()
    const slow = slowStorage(storage)
    const slowRegistry = createConnectionRegistry(slow, { staleGraceMs: 50 })

    for (let i = 0; i < 20; i++) {
      await registry.register(`c${i}`, 'socket-a')
      await registry.markStale(`c${i}`, 'socket-a')
      const results = await Promise.all([slowRegistry.reclaim(`c${i}`, 'socket-b'), slowRegistry.reclaim(`c${i}`, 'socket-c')])
      expect(results.filter(Boolean)).toHaveLength(1)
    }
  })

  it('reclaim is refused while a crashed reclaimer still holds the mutex, and works again once it times out', async () => {
    await registry.register('conn-1', 'socket-a')
    await registry.markStale('conn-1', 'socket-a')
    // A reclaim that won the mutex and died before releasing it.
    await storage.setItem('_reclaiming:conn-1', { owner: 'socket-dead', expiresAt: Date.now() + 5000 })

    await expect(registry.reclaim('conn-1', 'socket-b')).resolves.toBe(false)
    vi.advanceTimersByTime(5001)
    await expect(registry.reclaim('conn-1', 'socket-b')).resolves.toBe(true)
  })

  it.each(['?x', '/x', '\\x', ':x', 'x:'])('connection `victim%s` is a separate record from `victim`', async (suffix) => {
    await registry.register('victim', 'socket-a', 'real')
    await registry.register(`victim${suffix}`, 'socket-b', 'other')
    await expect(registry.lookup('victim')).resolves.toMatchObject({ socketId: 'socket-a', info: 'real' })
    expect((await registry.listIds()).sort()).toEqual(['victim', `victim${suffix}`].sort())
    await registry.remove(`victim${suffix}`)
    await expect(registry.lookup('victim')).resolves.toMatchObject({ socketId: 'socket-a' })
  })
})
