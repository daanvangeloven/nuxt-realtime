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
  /** The owning instance re-registers its live socket's record, unless a peer is expiring it right now. Shares the reclaim mutex with `expire`. */
  revive: (connectionId: string, socketId: string, info: unknown, secret: string | undefined, instanceId: string) => Promise<void>
  /** All connectionIds currently in the registry (active or stale), for the grace-period sweep. */
  listIds: () => Promise<string[]>
}

const PREFIX = '_conn:'
const RECLAIM_PREFIX = '_reclaiming:'
const RECLAIM_MUTEX_TTL_MS = 5000

export function createConnectionRegistry(storage: Storage, options: { staleGraceMs: number }): ConnectionRegistry {
  const { staleGraceMs } = options
  const isGraceExpired = (record: ConnectionRecord, now = Date.now()) => record.staleAt !== null && now - record.staleAt > staleGraceMs

  // ponytail: claimOnce is optimistic write-then-verify, not CAS, so two callers can rarely both win on a non-atomic driver; Redis SET NX would make it exclusive.
  async function withMutex<T>(connectionId: string, holder: string, fn: () => Promise<T>): Promise<T | undefined> {
    const mutexKey = RECLAIM_PREFIX + connectionId
    if (!await claimOnce(storage, mutexKey, holder, RECLAIM_MUTEX_TTL_MS)) return undefined
    try {
      return await fn()
    }
    finally {
      // Never drop a mutex that expired and was taken over meanwhile.
      if ((await storage.getItem<{ owner: string }>(mutexKey))?.owner === holder) await storage.removeItem(mutexKey)
    }
  }

  return {
    async register(connectionId, socketId, info = null, secret, instanceId) {
      await storage.setItem<ConnectionRecord>(PREFIX + connectionId, { socketId, info, staleAt: null, ...(secret && { secret }), ...(instanceId && { instanceId }) })
    },

    async reclaim(connectionId, socketId, secret, instanceId) {
      // Concurrent reconnects can both read the same stale record before either writes back,
      // so the read-check-write below runs under the per-connection mutex.
      return (await withMutex(connectionId, socketId, async () => {
        const existing = await storage.getItem<ConnectionRecord>(PREFIX + connectionId)
        // A connectionId is client-supplied, so a live (non-stale) record belongs to a socket
        // that's still connected: refuse to hand its identity to a different socket.
        if (!existing || existing.staleAt === null || isGraceExpired(existing)) return false
        // The id alone is not a credential: it is broadcast to other clients as lock/presence owner.
        if (existing.secret !== undefined && !(typeof secret === 'string' && safeEqual(existing.secret, secret))) return false
        await storage.setItem<ConnectionRecord>(PREFIX + connectionId, { ...existing, socketId, staleAt: null, ...(instanceId && { instanceId }) })
        return true
      })) ?? false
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
      await withMutex(connectionId, holder, async () => {
        const record = await storage.getItem<ConnectionRecord>(PREFIX + connectionId)
        if (!record || !isGraceExpired(record)) return
        await cleanup()
        await storage.removeItem(PREFIX + connectionId)
      })
    },

    async revive(connectionId, socketId, info, secret, instanceId) {
      await withMutex(connectionId, socketId, async () => {
        const record = await storage.getItem<ConnectionRecord>(PREFIX + connectionId)
        if (record && (record.socketId !== socketId || record.staleAt === null)) return
        await storage.setItem<ConnectionRecord>(PREFIX + connectionId, { socketId, info: record?.info ?? info, staleAt: null, ...((record?.secret ?? secret) && { secret: record?.secret ?? secret }), instanceId })
      })
    },

    async listIds() {
      // Scoped to PREFIX so a CAS-capable driver (e.g. Redis) can SCAN just this namespace
      // instead of the whole keyspace on every sweep tick.
      const keys = await storage.getKeys(PREFIX)
      return keys.map(k => k.slice(PREFIX.length))
    },
  }
}
