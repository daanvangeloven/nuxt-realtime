import type { Storage } from 'unstorage'
import { claimOnce } from './lock'
import { safeEqual } from './guards'

export interface ConnectionRecord {
  socketId: string
  info: unknown
  /** Set when the connection has disconnected and is waiting to be reclaimed; null while active. */
  staleAt: number | null
  /** Server-issued proof of ownership. A reconnect must present it to reclaim the id. */
  secret?: string
  /** The server instance that owns the socket. Absent on records written before multi-instance support. */
  instanceId?: string
}

export interface ConnectionRegistry {
  /** Registers a brand-new connectionId (no prior entry). */
  register: (connectionId: string, socketId: string, info?: unknown, secret?: string, instanceId?: string) => Promise<void>
  /** Remaps a stale entry to a new socketId and clears staleness. Returns false if no entry existed, the entry is still active (owned by a live connection), or the record has a secret that `secret` does not match. */
  reclaim: (connectionId: string, socketId: string, secret?: string, instanceId?: string) => Promise<boolean>
  lookup: (connectionId: string) => Promise<ConnectionRecord | null>
  /** Marks a connection as disconnected, starting its grace period. Storage write only, no timer. */
  markStale: (connectionId: string, socketId: string) => Promise<void>
  isGraceExpired: (record: ConnectionRecord, now?: number) => boolean
  remove: (connectionId: string) => Promise<void>
  /** Runs `cleanup` then removes the record, if its grace expired. Holds the reclaim mutex throughout, so a reconnect cannot reclaim mid-cleanup and two sweeps cannot clean the same id. */
  expire: (connectionId: string, holder: string, cleanup: () => Promise<void>) => Promise<void>
  /** All connectionIds currently in the registry (active or stale), for the grace-period sweep. */
  listIds: () => Promise<string[]>
}

const PREFIX = '_conn:'
const RECLAIM_PREFIX = '_reclaiming:'
const RECLAIM_MUTEX_TTL_MS = 5000

export function createConnectionRegistry(storage: Storage, options: { staleGraceMs: number }): ConnectionRegistry {
  const { staleGraceMs } = options
  const isGraceExpired = (record: ConnectionRecord, now = Date.now()) => record.staleAt !== null && now - record.staleAt > staleGraceMs

  return {
    async register(connectionId, socketId, info = null, secret, instanceId) {
      await storage.setItem<ConnectionRecord>(PREFIX + connectionId, { socketId, info, staleAt: null, ...(secret && { secret }), ...(instanceId && { instanceId }) })
    },

    async reclaim(connectionId, socketId, secret, instanceId) {
      // Concurrent reconnects can both read the same stale record before either writes back,
      // so the read-check-write below is only safe done by one claimant at a time. `claimOnce`
      // (optimistic write-then-verify, race-free regardless of storage driver) guards it as a
      // mutex, same pattern room-registry.ts uses for its own claim/close critical sections.
      const mutexKey = RECLAIM_PREFIX + connectionId
      const wonMutex = await claimOnce(storage, mutexKey, socketId, RECLAIM_MUTEX_TTL_MS)
      if (!wonMutex) return false

      try {
        const existing = await storage.getItem<ConnectionRecord>(PREFIX + connectionId)
        // A connectionId is client-supplied, so a live (non-stale) record belongs to a socket
        // that's still connected: refuse to hand its identity to a different socket.
        if (!existing || existing.staleAt === null || isGraceExpired(existing)) return false
        // The id alone is not a credential: it is broadcast to other clients as lock/presence owner.
        if (existing.secret !== undefined && !(typeof secret === 'string' && safeEqual(existing.secret, secret))) return false
        await storage.setItem<ConnectionRecord>(PREFIX + connectionId, { ...existing, socketId, staleAt: null, ...(instanceId && { instanceId }) })
        return true
      }
      finally {
        await storage.removeItem(mutexKey)
      }
    },

    async lookup(connectionId) {
      return (await storage.getItem<ConnectionRecord>(PREFIX + connectionId)) ?? null
    },

    async markStale(connectionId, socketId) {
      const existing = await storage.getItem<ConnectionRecord>(PREFIX + connectionId)
      if (!existing || existing.socketId !== socketId) return
      await storage.setItem<ConnectionRecord>(PREFIX + connectionId, { ...existing, staleAt: Date.now() })
    },

    isGraceExpired,

    async remove(connectionId) {
      await storage.removeItem(PREFIX + connectionId)
    },

    async expire(connectionId, holder, cleanup) {
      const mutexKey = RECLAIM_PREFIX + connectionId
      if (!await claimOnce(storage, mutexKey, holder, RECLAIM_MUTEX_TTL_MS)) return
      try {
        const record = await storage.getItem<ConnectionRecord>(PREFIX + connectionId)
        if (!record || !isGraceExpired(record)) return
        await cleanup()
        await storage.removeItem(PREFIX + connectionId)
      }
      finally {
        await storage.removeItem(mutexKey)
      }
    },

    async listIds() {
      // Scoped to PREFIX so a CAS-capable driver (e.g. Redis) can SCAN just this namespace
      // instead of the whole keyspace on every sweep tick.
      const keys = await storage.getKeys(PREFIX)
      return keys.map(k => k.slice(PREFIX.length))
    },
  }
}
