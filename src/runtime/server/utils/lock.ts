import type { Storage } from 'unstorage'
import { encodeSegment } from './keys'

export interface ClaimLockOptions {
  /** Opaque group tag for bulk presence via lock:subscribeRoom. Only touched when explicitly set. */
  room?: string
  /** Auto-expire this many ms after claiming, regardless of activity. 0/undefined = no expiry. */
  ttl?: number
}

interface FallbackLockRecord {
  owner: string
  expiresAt?: number
}

export async function touchLease(storage: Storage, key: string): Promise<void> {
  await storage.setItem(`_lease:${key}`, { lastSeen: Date.now() })
}

function isExpired(record: FallbackLockRecord | null | undefined): boolean {
  return !!record && record.expiresAt !== undefined && Date.now() > record.expiresAt
}

// Room membership is stored one key per member (`_roomkeys:{room}:{key}`) rather than a
// shared array, so two concurrent claims into the same room never race on a read-modify-write
// of the same storage value: each claim only ever touches its own membership key.
async function untagRoom(storage: Storage, key: string): Promise<void> {
  const room = await storage.getItem<string>(`_lockroom:${encodeSegment(key)}`)
  if (!room) return
  await storage.removeItem(`_roomkeys:${encodeSegment(room)}:${encodeSegment(key)}`)
  await storage.removeItem(`_lockroom:${encodeSegment(key)}`)
}

async function tagRoom(storage: Storage, key: string, room: string): Promise<void> {
  const previousRoom = await storage.getItem<string>(`_lockroom:${encodeSegment(key)}`)
  if (previousRoom && previousRoom !== room) {
    await untagRoom(storage, key)
  }
  await storage.setItem(`_roomkeys:${encodeSegment(room)}:${encodeSegment(key)}`, true)
  await storage.setItem(`_lockroom:${encodeSegment(key)}`, room)
}

// Same one-key-per-owner reverse index as tagRoom/untagRoom above, so getLocksOwnedBy() can
// look up a owner's locks by prefix instead of scanning every key in storage.
async function untagOwner(storage: Storage, key: string): Promise<void> {
  const owner = await storage.getItem<string>(`_lockowner:${encodeSegment(key)}`)
  if (!owner) return
  await storage.removeItem(`_ownerlocks:${encodeSegment(owner)}:${encodeSegment(key)}`)
  await storage.removeItem(`_lockowner:${encodeSegment(key)}`)
}

async function tagOwner(storage: Storage, key: string, owner: string): Promise<void> {
  const previousOwner = await storage.getItem<string>(`_lockowner:${encodeSegment(key)}`)
  if (previousOwner && previousOwner !== owner) {
    await untagOwner(storage, key)
  }
  await storage.setItem(`_ownerlocks:${encodeSegment(owner)}:${encodeSegment(key)}`, true)
  await storage.setItem(`_lockowner:${encodeSegment(key)}`, owner)
}

// Serializes claims per key within this process, so same-instance races cannot both win
// however slow the storage round trips are.
const claimChains = new Map<string, Promise<unknown>>()

/**
 * Write-then-verify claim of `key` by `claimant`, the primitive `claimLock` builds on.
 * Exposed so other features that need an "only one caller wins" claim (e.g. room-registry.ts's
 * room-creation detection) can reuse it.
 *
 * Callers in the same process are serialized per key, so they never both win. Across server
 * instances it is best-effort only: unstorage has no compare-and-set, so a get/set/get window
 * remains. ponytail: cross-instance ceiling; upgrade path is a driver-level SET NX.
 */
export function claimOnce(storage: Storage, key: string, claimant: string, ttlMs?: number): Promise<boolean> {
  const run = (claimChains.get(key) ?? Promise.resolve()).then(async () => {
    const current = await storage.getItem<FallbackLockRecord>(key)
    if (current && current.owner !== claimant && !isExpired(current)) {
      return false
    }
    const expiresAt = ttlMs ? Date.now() + ttlMs : undefined
    await storage.setItem(key, expiresAt !== undefined ? { owner: claimant, expiresAt } : { owner: claimant })

    const confirm = await storage.getItem<FallbackLockRecord>(key)
    return confirm?.owner === claimant
  })
  const tail = run.catch(() => {})
  claimChains.set(key, tail)
  void tail.then(() => {
    if (claimChains.get(key) === tail) claimChains.delete(key)
  })
  return run
}

/**
 * Claims a lock for `key`. Succeeds if the lock is currently free, already owned by `owner`,
 * or its TTL has lapsed. `ownerInfo` is stored alongside the lock purely for display (see
 * getLockOwnerInfo) and plays no part in the claim/release check; it's opaque to this module.
 *
 * `opts.room`, if given, tags the lock for bulk snapshot/live-diff via lock:subscribeRoom.
 * `opts.ttl` (ms) auto-expires the lock; omitted/0 means it's held until explicitly released.
 */
export async function claimLock(storage: Storage, key: string, owner: string, ownerInfo?: unknown, opts: ClaimLockOptions = {}): Promise<boolean> {
  const claimed = await claimOnce(storage, `_lock:${encodeSegment(key)}`, owner, opts.ttl)

  if (claimed) {
    // Encoded like every other segment; the plugin's idle sweep decodes it back to the lock key.
    await touchLease(storage, `_lock:${encodeSegment(key)}`)
    if (ownerInfo !== undefined) {
      await storage.setItem(`_lockinfo:${encodeSegment(key)}`, ownerInfo)
    }
    else if (await storage.getItem(`_lockowner:${encodeSegment(key)}`) !== owner) {
      // A new owner must not report the previous owner's info.
      await storage.removeItem(`_lockinfo:${encodeSegment(key)}`)
    }
    await tagOwner(storage, key, owner)
    if (opts.room) {
      await tagRoom(storage, key, opts.room)
    }
  }
  return claimed
}

/**
 * Releases a lock for `key`. Only clears it if `owner` is the current holder.
 */
export async function releaseLock(storage: Storage, key: string, owner: string): Promise<boolean> {
  const lockKey = `_lock:${encodeSegment(key)}`
  const leaseKey = `_lease:_lock:${encodeSegment(key)}`
  const current = await storage.getItem<FallbackLockRecord>(lockKey)
  const released = !!current && current.owner === owner
  if (released) {
    await storage.removeItem(lockKey)
  }

  // Also clean up bookkeeping when the lock already expired on its own (lazy expiry) rather
  // than being explicitly released: otherwise the owner index and stale info/room tags from
  // that claim would never get cleared.
  const indexedOwner = await storage.getItem<string>(`_lockowner:${encodeSegment(key)}`)
  if (released || indexedOwner === owner) {
    await storage.removeItem(`_lockinfo:${encodeSegment(key)}`)
    await storage.removeItem(leaseKey)
    await untagRoom(storage, key)
    await untagOwner(storage, key)
  }
  return released
}

/**
 * Reads the current owner of a lock without claiming it, or `null` if it's free (including a
 * lock whose TTL has lapsed).
 */
export async function getLockOwner(storage: Storage, key: string): Promise<string | null> {
  const current = await storage.getItem<FallbackLockRecord>(`_lock:${encodeSegment(key)}`)
  if (isExpired(current)) return null
  return current?.owner ?? null
}

/**
 * Reads the opaque info stored alongside a lock's owner, or `null` if unset/free.
 */
export async function getLockOwnerInfo(storage: Storage, key: string): Promise<unknown> {
  return (await storage.getItem(`_lockinfo:${encodeSegment(key)}`)) ?? null
}

/**
 * Reads the room a lock is currently tagged with, or `null` if it has none.
 */
export async function getLockRoom(storage: Storage, key: string): Promise<string | null> {
  return (await storage.getItem<string>(`_lockroom:${encodeSegment(key)}`)) ?? null
}

/**
 * Returns the keys of every lock currently tagged with `room`.
 */
export async function getRoomKeys(storage: Storage, room: string): Promise<string[]> {
  const prefix = `_roomkeys:${encodeSegment(room)}:`
  const allKeys = await storage.getKeys(prefix)
  return allKeys.map(k => decodeURIComponent(k.slice(prefix.length)))
}

/**
 * Returns the keys of every lock currently held by `owner`, used to release everything a
 * connection was holding once its grace period lapses (see connection-registry.ts) or on
 * an immediate disconnect when no connectionId was supplied.
 */
export async function getLocksOwnedBy(storage: Storage, owner: string): Promise<string[]> {
  const prefix = `_ownerlocks:${encodeSegment(owner)}:`
  const keys = await storage.getKeys(prefix)
  return keys.map(k => decodeURIComponent(k.slice(prefix.length)))
}
