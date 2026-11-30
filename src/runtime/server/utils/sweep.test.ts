import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { createConnectionRegistry, type ConnectionRegistry } from './connection-registry'
import { claimLock, getLockOwner } from './lock'
import { joinRoom } from './room-registry'
import { sweepConnections, writeInstanceHeartbeat } from './sweep'

vi.mock('./context', () => ({ emitLockChanged: vi.fn(async () => {}), emitToRooms: vi.fn(async () => {}) }))

const TIMEOUT = 500
const GRACE = 1000
let n = 0

describe('sweepConnections', () => {
  let internal: ReturnType<typeof createStorage>
  let registry: ConnectionRegistry
  let me: string
  const onRoomEmpty = vi.fn()
  const sweep = () => sweepConnections({ internal, registry, instanceId: me, instanceTimeoutMs: TIMEOUT, onRoomEmpty })

  beforeEach(() => {
    vi.useFakeTimers()
    internal = createStorage({ driver: memoryDriver() })
    registry = createConnectionRegistry(internal, { staleGraceMs: GRACE })
    me = `me-${n++}` // `observed` is module-level, keep observers unique per test
    onRoomEmpty.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  it('marks a peer dead only after its heartbeat stayed unchanged for the timeout, then frees everything it held', async () => {
    await writeInstanceHeartbeat(internal, 'peer')
    await registry.register('c1', 's1', null, undefined, 'peer')
    await claimLock(internal, 'doc', 'c1')
    await joinRoom(internal, 'room', 'c1')

    await sweep()
    vi.advanceTimersByTime(TIMEOUT - 1)
    await sweep()
    expect((await registry.lookup('c1'))?.staleAt).toBeNull()

    vi.advanceTimersByTime(2)
    await sweep()
    expect((await registry.lookup('c1'))?.staleAt).not.toBeNull()

    vi.advanceTimersByTime(GRACE + 1)
    await sweep()
    expect(await registry.lookup('c1')).toBeNull()
    expect(await getLockOwner(internal, 'doc')).toBeNull()
    expect(onRoomEmpty).toHaveBeenCalledWith('room')
  })

  it('never marks a legacy record without an instanceId stale', async () => {
    await registry.register('legacy', 's1')
    await sweep()
    vi.advanceTimersByTime(TIMEOUT * 10)
    await sweep()
    expect((await registry.lookup('legacy'))?.staleAt).toBeNull()
  })

  it('does not remove a record that a reconnect reclaimed while its releases were running', async () => {
    await registry.register('c1', 's1', null, undefined, me)
    await registry.markStale('c1', 's1')
    await joinRoom(internal, 'room', 'c1')
    vi.advanceTimersByTime(GRACE + 1)
    onRoomEmpty.mockImplementation(async () => {
      expect(await registry.reclaim('c1', 's2')).toBe(true)
    })

    await sweep()
    expect(onRoomEmpty).toHaveBeenCalled()
    expect(await registry.lookup('c1')).toMatchObject({ socketId: 's2', staleAt: null })
  })

  it('removes an expired record when no reconnect raced it', async () => {
    await registry.register('c1', 's1', null, undefined, me)
    await registry.markStale('c1', 's1')
    vi.advanceTimersByTime(GRACE + 1)
    await sweep()
    expect(await registry.lookup('c1')).toBeNull()
  })

  it('forgets observations of peers no longer seen, so a returning peer gets a fresh timeout', async () => {
    await writeInstanceHeartbeat(internal, 'peer')
    await registry.register('c1', 's1', null, undefined, 'peer')
    await sweep() // observes the peer's heartbeat at t0

    await registry.remove('c1')
    vi.advanceTimersByTime(TIMEOUT * 4)
    await sweep() // peer no longer seen

    await registry.register('c1', 's1', null, undefined, 'peer') // same unchanged heartbeat value
    await sweep()
    expect((await registry.lookup('c1'))?.staleAt).toBeNull()
  })
})
