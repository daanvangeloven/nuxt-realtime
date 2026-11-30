import type { Storage } from 'unstorage'
import { emitToRooms } from './context'
import type { ConnectionRegistry } from './connection-registry'
import { getLockRoom, getLocksOwnedBy, releaseLock } from './lock'
import { getRoomsForConnection as getPresenceRoomsForConnection, leavePresence } from './presence'
import { getRoomsForConnection, leaveRoom } from './room-registry'

const INSTANCE_PREFIX = '_instance:'

/** Written by every instance on each sweep tick; its age tells the others whether it is alive. */
export async function writeInstanceHeartbeat(internal: Storage, instanceId: string): Promise<void> {
  await internal.setItem(INSTANCE_PREFIX + instanceId, Date.now())
}

export async function removeInstanceHeartbeat(internal: Storage, instanceId: string): Promise<void> {
  await internal.removeItem(INSTANCE_PREFIX + instanceId)
}

async function isInstanceDead(internal: Storage, instanceId: string, timeoutMs: number): Promise<boolean> {
  const seen = await internal.getItem<number>(INSTANCE_PREFIX + instanceId)
  return typeof seen !== 'number' || Date.now() - seen > timeoutMs
}

export interface SweepDeps {
  internal: Storage
  registry: ConnectionRegistry
  instanceId: string
  instanceTimeoutMs: number
  onRoomEmpty: (roomId: string) => unknown
}

/**
 * One pass of the connection sweep. First heartbeats this instance, then marks active records of
 * dead instances (no recent heartbeat) stale, then releases locks, presence and room membership
 * of every record whose grace period lapsed. Records without an `instanceId` (written before
 * multi-instance support) and this instance's own records are never treated as dead.
 */
export async function sweepConnections(deps: SweepDeps): Promise<void> {
  const { internal, registry, instanceId, instanceTimeoutMs, onRoomEmpty } = deps
  await writeInstanceHeartbeat(internal, instanceId)

  for (const connectionId of await registry.listIds()) {
    let record = await registry.lookup(connectionId)
    if (!record) continue

    if (record.staleAt === null && record.instanceId && record.instanceId !== instanceId
      && await isInstanceDead(internal, record.instanceId, instanceTimeoutMs)) {
      // markStale is a no-op if a reclaim changed the socketId meanwhile, so a client that
      // just reconnected elsewhere is never marked.
      await registry.markStale(connectionId, record.socketId)
      continue
    }
    if (!registry.isGraceExpired(record)) continue

    const keys = await getLocksOwnedBy(internal, connectionId)
    await Promise.all(keys.map(async (key) => {
      const room = await getLockRoom(internal, key)
      if (await releaseLock(internal, key, connectionId)) {
        const rooms = [`lock:${key}`]
        if (room) rooms.push(`lockroom:${room}`)
        await emitToRooms(rooms, 'lock:changed', { key, owner: null, room: room ?? undefined })
      }
    }))

    const presenceRoomsHeld = await getPresenceRoomsForConnection(internal, connectionId)
    await Promise.all(presenceRoomsHeld.map(async (room) => {
      if (await leavePresence(internal, room, connectionId)) {
        await emitToRooms([`presence:${room}`], 'presence:changed', { room, connectionId, info: null })
      }
    }))

    const memberOfRooms = await getRoomsForConnection(internal, connectionId)
    await Promise.all(memberOfRooms.map(async (roomId) => {
      const { left, nowEmpty } = await leaveRoom(internal, roomId, connectionId)
      if (left && nowEmpty) await onRoomEmpty(roomId)
    }))

    // Re-check right before removing: releasing the locks/presence/rooms above (a full
    // key scan plus N releases) takes long enough that a reconnect could have reclaimed this
    // connectionId in the meantime. Removing unconditionally would wipe out that fresh
    // reclaim, and since markStale() is a no-op on a missing record, a later disconnect
    // would never re-enter the grace period, so those locks would then never be released.
    record = await registry.lookup(connectionId)
    if (record && registry.isGraceExpired(record)) {
      await registry.remove(connectionId)
    }
  }
}
