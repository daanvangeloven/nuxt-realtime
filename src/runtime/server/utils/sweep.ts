import type { Storage } from 'unstorage'
import { emitLockChanged, emitToRooms } from './context'
import type { ConnectionRegistry } from './connection-registry'
import { getLockRoom, getLocksOwnedBy, releaseLock } from './lock'
import { getRoomsForConnection as getPresenceRoomsForConnection, leavePresence } from './presence'
import { getRoomsForConnection, leaveRoom } from './room-registry'

const INSTANCE_PREFIX = '_instance:'

export async function writeInstanceHeartbeat(internal: Storage, instanceId: string): Promise<void> {
  await internal.setItem(INSTANCE_PREFIX + instanceId, Date.now())
}

export async function removeInstanceHeartbeat(internal: Storage, instanceId: string): Promise<void> {
  await internal.removeItem(INSTANCE_PREFIX + instanceId)
}

// Last heartbeat value each observer saw per peer, timed on the observer's own clock.
const observed = new Map<string, { value: unknown, at: number }>()

// Dead = heartbeat unchanged for `timeoutMs` locally. Comparing its timestamp to our clock
// would sweep a live peer whose clock is skewed.
async function isInstanceDead(internal: Storage, observer: string, instanceId: string, timeoutMs: number): Promise<boolean> {
  const value = await internal.getItem(INSTANCE_PREFIX + instanceId)
  const key = `${observer}>${instanceId}`
  const prev = observed.get(key)
  const now = Date.now()
  if (!prev || prev.value !== value) {
    observed.set(key, { value, at: now })
    return false
  }
  return now - prev.at > timeoutMs
}

export interface LiveConnection {
  socketId: string
  info: unknown
  secret?: string
}

export interface SweepDeps {
  internal: Storage
  registry: ConnectionRegistry
  instanceId: string
  instanceTimeoutMs: number
  onRoomEmpty: (roomId: string) => unknown
  live?: Map<string, LiveConnection>
}

/**
 * Heartbeats, revives this instance's own live records, marks dead instances' records stale,
 * then releases everything held by records whose grace period lapsed.
 */
export async function sweepConnections(deps: SweepDeps): Promise<void> {
  const { internal, registry, instanceId, instanceTimeoutMs, onRoomEmpty, live } = deps
  await writeInstanceHeartbeat(internal, instanceId)

  // A peer may have wrongly judged us dead (storage stall). The tick is shorter than the grace
  // period, so the record is revived before anyone removes it.
  for (const [connectionId, conn] of live ?? []) {
    const record = await registry.lookup(connectionId)
    if (record && (record.socketId !== conn.socketId || record.staleAt === null)) continue
    await registry.register(connectionId, conn.socketId, record?.info ?? conn.info, record?.secret ?? conn.secret, instanceId)
  }

  const peers = new Set<string>()
  for (const connectionId of await registry.listIds()) {
    let record = await registry.lookup(connectionId)
    if (!record) continue
    if (record.instanceId) peers.add(record.instanceId)

    if (record.staleAt === null && record.instanceId && record.instanceId !== instanceId
      && await isInstanceDead(internal, instanceId, record.instanceId, instanceTimeoutMs)) {
      // No-op if a reclaim changed the socketId meanwhile.
      await registry.markStale(connectionId, record.socketId)
      continue
    }
    if (!registry.isGraceExpired(record)) continue

    const keys = await getLocksOwnedBy(internal, connectionId)
    await Promise.all(keys.map(async (key) => {
      const room = await getLockRoom(internal, key)
      if (await releaseLock(internal, key, connectionId)) await emitLockChanged(key, room, { owner: null })
    }))

    const presenceRoomsHeld = await getPresenceRoomsForConnection(internal, connectionId)
    await Promise.all(presenceRoomsHeld.map(async (room) => {
      if (await leavePresence(internal, room, connectionId)) {
        await emitToRooms([`presence:${room}`], 'presence:changed', { room, connectionId, info: null, left: true })
      }
    }))

    const memberOfRooms = await getRoomsForConnection(internal, connectionId)
    await Promise.all(memberOfRooms.map(async (roomId) => {
      const { left, nowEmpty } = await leaveRoom(internal, roomId, connectionId)
      if (left && nowEmpty) await onRoomEmpty(roomId)
    }))

    // A reconnect may have reclaimed the id while the releases above ran.
    record = await registry.lookup(connectionId)
    if (record && registry.isGraceExpired(record)) {
      await registry.remove(connectionId)
    }
  }

  // Forget peers with no records left, so `observed` does not grow with every instance ever seen.
  for (const key of observed.keys()) {
    if (key.startsWith(`${instanceId}>`) && !peers.has(key.slice(instanceId.length + 1))) observed.delete(key)
  }
}
