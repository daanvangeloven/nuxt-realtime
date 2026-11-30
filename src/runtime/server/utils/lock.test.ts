import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createStorage, prefixStorage, type Storage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { claimLock, releaseLock, getLockOwner, getLockOwnerInfo, getLockRoom, getRoomKeys, getLocksOwnedBy } from './lock'
import { slowStorage } from '../../../../test/slow-storage'

// Mirrors how the plugin obtains its storage: a root storage with a dedicated
// "nuxt-realtime" mount, accessed through a prefixed view (see useStorage('nuxt-realtime')
// in socketio.ts).
function createTestStorage(): Storage {
  const root = createStorage({ driver: memoryDriver() })
  root.mount('nuxt-realtime', memoryDriver())
  return prefixStorage(root, 'nuxt-realtime')
}

describe('lock', () => {
  let storage: Storage

  beforeEach(() => {
    storage = createTestStorage()
  })

  it('claim succeeds when the lock is free', async () => {
    await expect(claimLock(storage, 'doc-1', 'alice')).resolves.toBe(true)
  })

  it('claim by the same owner is idempotent', async () => {
    await claimLock(storage, 'doc-1', 'alice')
    await expect(claimLock(storage, 'doc-1', 'alice')).resolves.toBe(true)
    await expect(getLockOwner(storage, 'doc-1')).resolves.toBe('alice')
  })

  it('claim by a different owner fails while held', async () => {
    await claimLock(storage, 'doc-1', 'alice')
    await expect(claimLock(storage, 'doc-1', 'bob')).resolves.toBe(false)
    await expect(getLockOwner(storage, 'doc-1')).resolves.toBe('alice')
  })

  it('concurrent claims for the same free key report exactly one winner', async () => {
    const results = await Promise.all([
      claimLock(storage, 'doc-1', 'alice'),
      claimLock(storage, 'doc-1', 'bob'),
      claimLock(storage, 'doc-1', 'carol'),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('exactly one concurrent claimer wins even when storage latency is random', async () => {
    const slow = slowStorage(storage)

    for (let i = 0; i < 30; i++) {
      const results = await Promise.all([claimLock(slow, `doc-${i}`, 'alice'), claimLock(slow, `doc-${i}`, 'bob')])
      expect(results.filter(Boolean)).toHaveLength(1)
      const owner = await getLockOwner(storage, `doc-${i}`)
      expect(owner).toBe(results[0] ? 'alice' : 'bob')
    }
  })

  it('release by a non-owner fails and leaves the lock held', async () => {
    await claimLock(storage, 'doc-1', 'alice')
    await expect(releaseLock(storage, 'doc-1', 'bob')).resolves.toBe(false)
    await expect(getLockOwner(storage, 'doc-1')).resolves.toBe('alice')
  })

  it('release by the owner succeeds and a subsequent claim by someone else then succeeds', async () => {
    await claimLock(storage, 'doc-1', 'alice')
    await expect(releaseLock(storage, 'doc-1', 'alice')).resolves.toBe(true)
    await expect(getLockOwner(storage, 'doc-1')).resolves.toBeNull()
    await expect(claimLock(storage, 'doc-1', 'bob')).resolves.toBe(true)
  })

  it('getLockOwner returns null for a key that was never claimed', async () => {
    await expect(getLockOwner(storage, 'never-claimed')).resolves.toBeNull()
  })

  it('stores and returns the info passed to claim', async () => {
    await claimLock(storage, 'doc-1', 'alice', 'Alice')
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBe('Alice')
  })

  it('stores and returns an arbitrary JSON-serializable owner info shape', async () => {
    await claimLock(storage, 'doc-1', 'alice', { name: 'Alice', avatarUrl: '/alice.png' })
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toEqual({ name: 'Alice', avatarUrl: '/alice.png' })
  })

  it('getLockOwnerInfo returns null when no info was given', async () => {
    await claimLock(storage, 'doc-1', 'alice')
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBeNull()
  })

  it('getLockOwnerInfo returns null for a key that was never claimed', async () => {
    await expect(getLockOwnerInfo(storage, 'never-claimed')).resolves.toBeNull()
  })

  it('re-claiming without ownerInfo preserves the previously stored info (e.g. a TTL-refresh heartbeat)', async () => {
    await claimLock(storage, 'doc-1', 'alice', 'Alice')
    await claimLock(storage, 'doc-1', 'alice') // refresh claim, omits ownerInfo
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBe('Alice')
  })

  it('clears the owner info on release', async () => {
    await claimLock(storage, 'doc-1', 'alice', 'Alice')
    await releaseLock(storage, 'doc-1', 'alice')
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBeNull()
  })

  it('does not clear the owner info when release fails', async () => {
    await claimLock(storage, 'doc-1', 'alice', 'Alice')
    await releaseLock(storage, 'doc-1', 'bob') // fails, alice still owns it
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBe('Alice')
  })

  describe('ttl', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('claims are unbounded when no ttl is given', async () => {
      await claimLock(storage, 'doc-1', 'alice')
      vi.advanceTimersByTime(60_000)
      await expect(claimLock(storage, 'doc-1', 'bob')).resolves.toBe(false)
    })

    it('a different owner can claim once the ttl lapses', async () => {
      await claimLock(storage, 'doc-1', 'alice', undefined, { ttl: 20 })
      await expect(claimLock(storage, 'doc-1', 'bob')).resolves.toBe(false)
      vi.advanceTimersByTime(30)
      await expect(claimLock(storage, 'doc-1', 'bob')).resolves.toBe(true)
      await expect(getLockOwner(storage, 'doc-1')).resolves.toBe('bob')
    })

    it('getLockOwner reports an expired lock as free without a claim attempt', async () => {
      await claimLock(storage, 'doc-1', 'alice', undefined, { ttl: 20 })
      vi.advanceTimersByTime(30)
      await expect(getLockOwner(storage, 'doc-1')).resolves.toBeNull()
    })
  })

  describe('room', () => {
    it('tags a lock with a room and lists it via getRoomKeys', async () => {
      await claimLock(storage, 'doc-1', 'alice', undefined, { room: 'project-42' })
      await expect(getRoomKeys(storage, 'project-42')).resolves.toEqual(['doc-1'])
      await expect(getLockRoom(storage, 'doc-1')).resolves.toBe('project-42')
    })

    it('accumulates multiple keys tagged with the same room', async () => {
      await claimLock(storage, 'doc-1', 'alice', undefined, { room: 'project-42' })
      await claimLock(storage, 'doc-2', 'bob', undefined, { room: 'project-42' })
      await expect(getRoomKeys(storage, 'project-42')).resolves.toEqual(['doc-1', 'doc-2'])
    })

    it('removes the key from the room index on release', async () => {
      await claimLock(storage, 'doc-1', 'alice', undefined, { room: 'project-42' })
      await releaseLock(storage, 'doc-1', 'alice')
      await expect(getRoomKeys(storage, 'project-42')).resolves.toEqual([])
      await expect(getLockRoom(storage, 'doc-1')).resolves.toBeNull()
    })

    it('does not tag a room when none is given', async () => {
      await claimLock(storage, 'doc-1', 'alice')
      await expect(getLockRoom(storage, 'doc-1')).resolves.toBeNull()
    })

    it('concurrent claims into the same room do not clobber each other (each membership is its own key, not a shared array)', async () => {
      await Promise.all([
        claimLock(storage, 'doc-1', 'alice', undefined, { room: 'project-42' }),
        claimLock(storage, 'doc-2', 'bob', undefined, { room: 'project-42' }),
        claimLock(storage, 'doc-3', 'carol', undefined, { room: 'project-42' }),
      ])
      const keys = await getRoomKeys(storage, 'project-42')
      expect(keys.sort()).toEqual(['doc-1', 'doc-2', 'doc-3'])
    })
  })

  describe('getLocksOwnedBy', () => {
    it('returns only the keys currently held by the given owner', async () => {
      await claimLock(storage, 'doc-1', 'alice')
      await claimLock(storage, 'doc-2', 'alice')
      await claimLock(storage, 'doc-3', 'bob')
      await expect(getLocksOwnedBy(storage, 'alice')).resolves.toEqual(['doc-1', 'doc-2'])
    })

    it('returns an empty array when the owner holds nothing', async () => {
      await expect(getLocksOwnedBy(storage, 'alice')).resolves.toEqual([])
    })

    it('no longer lists a key after it is released', async () => {
      await claimLock(storage, 'doc-1', 'alice')
      await releaseLock(storage, 'doc-1', 'alice')
      await expect(getLocksOwnedBy(storage, 'alice')).resolves.toEqual([])
    })

    it('a lock claimed and released by a second owner is not still listed under the first', async () => {
      vi.useFakeTimers()
      await claimLock(storage, 'doc-1', 'alice', undefined, { ttl: 20 })
      vi.advanceTimersByTime(30) // let alice's ttl lapse
      await claimLock(storage, 'doc-1', 'bob')
      await expect(getLocksOwnedBy(storage, 'alice')).resolves.toEqual([])
      await expect(getLocksOwnedBy(storage, 'bob')).resolves.toEqual(['doc-1'])
      vi.useRealTimers()
    })
  })

  it('keeps room and owner indexes separate for ids that extend each other with a colon', async () => {
    await claimLock(storage, 'k1', 'owner', undefined, { room: 'a' })
    await claimLock(storage, 'k2', 'owner:x', undefined, { room: 'a:b' })

    await expect(getRoomKeys(storage, 'a')).resolves.toEqual(['k1'])
    await expect(getRoomKeys(storage, 'a:b')).resolves.toEqual(['k2'])
    await expect(getLocksOwnedBy(storage, 'owner')).resolves.toEqual(['k1'])
  })

  it('a new owner without info does not inherit the previous owner info after the ttl lapsed', async () => {
    vi.useFakeTimers()
    await claimLock(storage, 'doc-1', 'alice', 'Alice', { ttl: 20 })
    vi.advanceTimersByTime(30)
    await claimLock(storage, 'doc-1', 'bob')
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBeNull()
    vi.useRealTimers()
  })

  it('releasing a lock whose record is already gone returns false but clears the owner bookkeeping', async () => {
    await claimLock(storage, 'doc-1', 'alice', 'Alice', { room: 'r' })
    await storage.removeItem('_lock:doc-1') // record purged out from under the indexes
    await expect(releaseLock(storage, 'doc-1', 'bob')).resolves.toBe(false)
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBe('Alice') // not bob's to clean
    await expect(releaseLock(storage, 'doc-1', 'alice')).resolves.toBe(false)
    await expect(getLockOwnerInfo(storage, 'doc-1')).resolves.toBeNull()
    await expect(getRoomKeys(storage, 'r')).resolves.toEqual([])
    await expect(getLocksOwnedBy(storage, 'alice')).resolves.toEqual([])
  })

  it('moving a lock to another room removes it from the old room index', async () => {
    await claimLock(storage, 'doc-1', 'alice', undefined, { room: 'r1' })
    await claimLock(storage, 'doc-1', 'alice', undefined, { room: 'r2' })
    await expect(getRoomKeys(storage, 'r1')).resolves.toEqual([])
    await expect(getRoomKeys(storage, 'r2')).resolves.toEqual(['doc-1'])
    await expect(getLockRoom(storage, 'doc-1')).resolves.toBe('r2')
  })

  describe('client-supplied ids that normalizeKey would alter', () => {
    it.each(['?x', '/x', '\\x', ':x', 'x:'])('lock key `doc%s` is distinct from `doc`', async (suffix) => {
      await claimLock(storage, 'doc', 'alice')
      await expect(claimLock(storage, `doc${suffix}`, 'bob')).resolves.toBe(true)
      await expect(getLockOwner(storage, 'doc')).resolves.toBe('alice')
      await expect(getLockOwner(storage, `doc${suffix}`)).resolves.toBe('bob')
    })

    it.each(['?x', '/x', '\\x', ':x', 'x:'])('keys, owners and rooms containing `%s` round-trip through the indexes', async (id) => {
      await claimLock(storage, `k${id}`, `o${id}`, undefined, { room: `r${id}` })
      await expect(getRoomKeys(storage, `r${id}`)).resolves.toEqual([`k${id}`])
      await expect(getLocksOwnedBy(storage, `o${id}`)).resolves.toEqual([`k${id}`])
      await expect(getLockRoom(storage, `k${id}`)).resolves.toBe(`r${id}`)
      await expect(getRoomKeys(storage, 'r')).resolves.toEqual([])
      await expect(releaseLock(storage, `k${id}`, `o${id}`)).resolves.toBe(true)
      await expect(getRoomKeys(storage, `r${id}`)).resolves.toEqual([])
    })
  })
})
