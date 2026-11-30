import { describe, it, expect, vi, afterEach } from 'vitest'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { claimLock } from './lock'
import { joinPresence } from './presence'
import { joinRoom } from './room-registry'
import {
  getConnectionSummaries,
  getStorageSnapshot,
  getLockSnapshot,
  getPresenceOverview,
  getRoomMembershipSnapshot,
  createEventLog,
  safeSerialize,
  type DevtoolsIoLike,
  type DevtoolsSocketLike,
} from './devtools-state'

const memoryStorage = () => createStorage({ driver: memoryDriver() })

function fakeSocket(overrides: Partial<DevtoolsSocketLike> & { id: string }): DevtoolsSocketLike {
  return {
    handshake: { address: '127.0.0.1', issued: 1000 },
    conn: { transport: { name: 'websocket' } },
    rooms: [overrides.id],
    ...overrides,
  }
}

function fakeIo(sockets: DevtoolsSocketLike[], rooms: Map<string, Set<string>> = new Map()): DevtoolsIoLike {
  return {
    sockets: {
      sockets: new Map(sockets.map(s => [s.id, s])),
      adapter: { rooms },
    },
  }
}

describe('getConnectionSummaries', () => {
  it('returns an empty list when there are no sockets', () => {
    expect(getConnectionSummaries(fakeIo([]))).toEqual([])
  })

  it('splits rooms into channels, storage keys, presence rooms, lock keys, and rooms, excluding the socket\'s own id room', () => {
    const socket = fakeSocket({
      id: 'socket-1',
      rooms: ['socket-1', 'event:chat', 'event:notifications:*', 'key:counter', 'presence:doc-1', 'lock:doc-1', 'room:doc-1'],
    })

    const [summary] = getConnectionSummaries(fakeIo([socket]))

    expect(summary).toEqual({
      id: 'socket-1',
      address: '127.0.0.1',
      transport: 'websocket',
      connectedAt: 1000,
      channels: ['chat', 'notifications:*'],
      storageKeys: ['counter'],
      presenceRooms: ['doc-1'],
      lockKeys: ['doc-1'],
      rooms: ['doc-1'],
    })
  })

  it('summarizes multiple sockets independently', () => {
    const socketA = fakeSocket({ id: 'a', rooms: ['a', 'event:x'] })
    const socketB = fakeSocket({ id: 'b', rooms: ['b', 'key:y'] })

    const summaries = getConnectionSummaries(fakeIo([socketA, socketB]))

    expect(summaries).toHaveLength(2)
    expect(summaries.find(s => s.id === 'a')?.channels).toEqual(['x'])
    expect(summaries.find(s => s.id === 'b')?.storageKeys).toEqual(['y'])
  })
})

describe('getStorageSnapshot', () => {
  it('filters out _lease: shadow keys', async () => {
    const storage = memoryStorage()
    await storage.setItem('counter', 42)
    await storage.setItem('_lease:counter', { lastSeen: 123 })

    const snapshot = await getStorageSnapshot(storage, fakeIo([]))

    expect(snapshot).toEqual([{ key: 'counter', value: 42, subscriberCount: 0 }])
  })

  it('reads the subscriber count from the matching key: room size', async () => {
    const storage = memoryStorage()
    await storage.setItem('counter', 42)
    const rooms = new Map([['key:counter', new Set(['socket-1', 'socket-2'])]])

    const [entry] = await getStorageSnapshot(storage, fakeIo([], rooms))

    expect(entry!.subscriberCount).toBe(2)
  })

  it('defaults subscriber count to 0 when no room exists for the key', async () => {
    const storage = memoryStorage()
    await storage.setItem('orphan', 'value')

    const [entry] = await getStorageSnapshot(storage, fakeIo([]))

    expect(entry!.subscriberCount).toBe(0)
  })
})

describe('getLockSnapshot', () => {
  afterEach(() => vi.useRealTimers())

  it('returns an empty list when no lock is held', async () => {
    expect(await getLockSnapshot(memoryStorage())).toEqual([])
  })

  it('assembles owner, info, and room from a claimed lock', async () => {
    const storage = memoryStorage()
    await claimLock(storage, 'doc-1', 'alice', { name: 'Alice' }, { room: 'project-42', ttl: 60_000 })

    expect(await getLockSnapshot(storage)).toEqual([
      { key: 'doc-1', owner: 'alice', ownerInfo: { name: 'Alice' }, room: 'project-42', expiresAt: expect.any(Number) },
    ])
  })

  it('reports room as null and expiresAt as undefined when neither was set', async () => {
    const storage = memoryStorage()
    await claimLock(storage, 'doc-1', 'alice')

    expect(await getLockSnapshot(storage)).toEqual([
      { key: 'doc-1', owner: 'alice', ownerInfo: null, room: null, expiresAt: undefined },
    ])
  })

  it('skips a lock whose ttl has lazily lapsed', async () => {
    vi.useFakeTimers()
    const storage = memoryStorage()
    await claimLock(storage, 'doc-1', 'alice', undefined, { ttl: 1000 })
    vi.advanceTimersByTime(2000)

    expect(await getLockSnapshot(storage)).toEqual([])
  })

  it('returns keys, owners and rooms with special characters as the client sent them', async () => {
    const storage = memoryStorage()
    await claimLock(storage, 'doc?x/y:z', 'alice', 'info', { room: 'r/1:2' })
    await claimLock(storage, 'doc', 'bob')

    const entries = await getLockSnapshot(storage)
    expect(entries.find(e => e.key === 'doc?x/y:z')).toMatchObject({ owner: 'alice', ownerInfo: 'info', room: 'r/1:2' })
    expect(entries.find(e => e.key === 'doc')).toMatchObject({ owner: 'bob', ownerInfo: null, room: null })
  })
})

describe('getPresenceOverview', () => {
  it('returns an empty list for a connectionId with no presence', async () => {
    expect(await getPresenceOverview(memoryStorage(), ['conn-1'])).toEqual([])
  })

  it('resolves room and info for rooms containing colons, slashes and question marks', async () => {
    const storage = memoryStorage()
    await joinPresence(storage, 'document:123', 'conn-1', { name: 'Alice' })
    await joinPresence(storage, 'a/b?c', 'conn-1', 'x')

    const entries = await getPresenceOverview(storage, ['conn-1'])
    expect(entries).toHaveLength(2)
    expect(entries).toEqual(expect.arrayContaining([
      { room: 'document:123', connectionId: 'conn-1', info: { name: 'Alice' } },
      { room: 'a/b?c', connectionId: 'conn-1', info: 'x' },
    ]))
  })

  it('collects entries across multiple connectionIds', async () => {
    const storage = memoryStorage()
    await joinPresence(storage, 'room-a', 'conn-1', 'Alice')
    await joinPresence(storage, 'room-b', 'conn-2?x', 'Bob')

    expect(await getPresenceOverview(storage, ['conn-1', 'conn-2?x'])).toEqual([
      { room: 'room-a', connectionId: 'conn-1', info: 'Alice' },
      { room: 'room-b', connectionId: 'conn-2?x', info: 'Bob' },
    ])
  })
})

describe('getRoomMembershipSnapshot', () => {
  it('returns an empty list for a connectionId in no rooms', async () => {
    expect(await getRoomMembershipSnapshot(memoryStorage(), ['conn-1'])).toEqual([])
  })

  it('resolves roomIds containing special characters', async () => {
    const storage = memoryStorage()
    await joinRoom(storage, 'document:123', 'conn-1')
    await joinRoom(storage, 'a/b?c', 'conn-1')

    const entries = await getRoomMembershipSnapshot(storage, ['conn-1'])
    expect(entries.map(e => e.roomId).sort()).toEqual(['a/b?c', 'document:123'])
    expect(entries.every(e => e.connectionId === 'conn-1')).toBe(true)
  })
})

describe('safeSerialize', () => {
  it('returns small values unchanged', () => {
    expect(safeSerialize({ a: 1 })).toEqual({ a: 1 })
    expect(safeSerialize('short')).toBe('short')
    expect(safeSerialize(null)).toBe(null)
  })

  it('truncates values whose JSON representation exceeds maxLen', () => {
    const big = 'x'.repeat(100)
    const result = safeSerialize(big, 10)

    expect(typeof result).toBe('string')
    expect((result as string).length).toBeLessThan(big.length + 20)
    expect(result).toContain('truncated')
  })

  it('falls back to a placeholder for unserializable (circular) values', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular

    expect(safeSerialize(circular)).toBe('[unserializable value]')
  })
})

describe('createEventLog', () => {
  it('assigns monotonically increasing ids', () => {
    const log = createEventLog(10)

    log.record('connect', 'socket-1')
    log.record('connect', 'socket-2')
    log.record('disconnect', 'socket-1')

    const entries = log.list()
    expect(entries.map(e => e.id)).toEqual([1, 2, 3])
  })

  it('filters entries by sinceId', () => {
    const log = createEventLog(10)

    log.record('connect', 'socket-1')
    log.record('connect', 'socket-2')
    log.record('connect', 'socket-3')

    expect(log.list(1).map(e => e.socketId)).toEqual(['socket-2', 'socket-3'])
    expect(log.list(3)).toEqual([])
  })

  it('evicts the oldest entry once capacity is exceeded', () => {
    const log = createEventLog(2)

    log.record('connect', 'socket-1')
    log.record('connect', 'socket-2')
    log.record('connect', 'socket-3')

    const entries = log.list()
    expect(entries).toHaveLength(2)
    expect(entries.map(e => e.socketId)).toEqual(['socket-2', 'socket-3'])
  })

  it('stores the optional detail string and a timestamp', () => {
    const log = createEventLog(10)

    log.record('storage:set', 'socket-1', 'counter')

    const [entry] = log.list()
    expect(entry!.detail).toBe('counter')
    expect(entry!.timestamp).toBeCloseTo(Date.now(), -2)
  })
})
