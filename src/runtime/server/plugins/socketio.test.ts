import { describe, it, expect, vi, afterEach } from 'vitest'
import { bootPlugin, collect, createCluster, flush, until, type BootOptions, type Booted, type Handler, type RealtimeClient } from '../../../../test/plugin-harness'

let b: Booted
afterEach(() => {
  vi.restoreAllMocks()
  return b?.close()
})

async function boot(opts: BootOptions = {}) {
  b = await bootPlugin(opts)
  return b
}

const CLEANUP = { heartbeatInterval: 1000, cleanupInterval: 1000, idleThreshold: 5000 }

/** Advances fake time in 1s steps; the given clients heartbeat on every step. */
async function advance(ms: number, heartbeaters: RealtimeClient[] = []) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    await vi.advanceTimersByTimeAsync(1000)
    for (const s of heartbeaters) s.emit('storage:heartbeat')
    if (heartbeaters.length) await flush(...heartbeaters)
  }
}

const ownerOf = async (s: RealtimeClient, key: string) => (await s.emitWithAck('lock:subscribe', key)).owner

describe('transport', () => {
  it('serves the default /socket.io path', async () => {
    await boot()
    await expect(b.connect()).resolves.toBeDefined()
  })

  it('serves a custom socketio.path and not the default one', async () => {
    await boot({ config: { socketio: { path: '/rt/' } } })
    await expect(b.connect()).resolves.toBeDefined()
  })

  it('passes serverOptions to the engine', async () => {
    await boot({ config: { socketio: { serverOptions: { maxHttpBufferSize: 50 } } } })
    const s = await b.connect()
    s.emit('storage:set', { key: 'k', value: 'x'.repeat(500) })
    await until(() => !s.connected)
  })

  it('the nuxt-realtime:io hook receives the server and its middleware runs on every connection', async () => {
    const seen: unknown[] = []
    await boot({ hooks: { 'nuxt-realtime:io': [(io: { use: Handler }) => {
      io.use((socket: { handshake: { auth: unknown } }, next: () => void) => {
        seen.push(socket.handshake.auth)
        next()
      })
    }] } })
    expect(b.io).toBeDefined()
    await b.connect({ token: 't1' })
    expect(seen).toEqual([{ token: 't1' }])
  })

  it('warns that cross-server events are off when no pub/sub is configured', async () => {
    await boot()
    expect(b.logger.warn).toHaveBeenCalledWith(expect.stringContaining('No Redis pub/sub'))
  })

  it('purges pre-0.3 internal keys from the client mount and keeps ordinary keys', async () => {
    await boot({ seed: async ({ storage }) => {
      await storage.setItem('_lock:old', 'x')
      await storage.setItem('_conn:old', 'x')
      await storage.setItem('keep', 'y')
    } })
    expect(await b.storage.getKeys()).toEqual(['keep'])
    const s = await b.connect()
    expect(await s.emitWithAck('storage:get', 'keep')).toBe('y')
  })

  it('a client-mount key shaped like module state grants nothing', async () => {
    const roomCreated = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:roomCreated': [roomCreated] } })
    await b.storage.setItem('_roommember:private-room:someone', true)
    const s = await b.connect({ connectionId: 'someone' })
    await s.emitWithAck('room:join', 'private-room')
    expect(roomCreated).toHaveBeenCalledWith({ roomId: 'private-room' })
  })
})

describe('storage errors', () => {
  it('storage:get answers null when storage throws', async () => {
    await boot()
    const s = await b.connect()
    vi.spyOn(b.storage, 'getItem').mockRejectedValueOnce(new Error('down'))
    expect(await s.emitWithAck('storage:get', 'k')).toBeNull()
    expect(b.logger.error).toHaveBeenCalled()
  })

  it('storage:set answers a failure, and nothing is broadcast, when storage throws', async () => {
    await boot()
    const [s, reader] = [await b.connect(), await b.connect()]
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'k')
    vi.spyOn(b.storage, 'setItem').mockRejectedValueOnce(new Error('down'))
    expect(await s.emitWithAck('storage:set', { key: 'k', value: 1 })).toEqual({ success: false, error: 'Error while updating storage value' })
    await flush(reader)
    expect(updates).toEqual([])
  })

  it('lock:claim answers a failure when storage throws, and the lock stays free', async () => {
    await boot()
    const [s, other] = [await b.connect(), await b.connect()]
    const spy = vi.spyOn(b.internal, 'setItem').mockRejectedValue(new Error('down'))
    expect(await s.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: false, owned: false, error: 'Error while claiming lock' })
    spy.mockRestore()
    expect(await ownerOf(other, 'doc')).toBeNull()
  })
})

describe('idle cleanup and heartbeat', () => {
  it('reaps an idle key and spares a fresh one', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: 'old', value: 1 })
    await advance(4000)
    await s.emitWithAck('storage:set', { key: 'fresh', value: 2 })
    await advance(2000)
    await vi.waitFor(async () => expect(await s.emitWithAck('storage:get', 'old')).toBeNull())
    expect(await s.emitWithAck('storage:get', 'fresh')).toBe(2)
  })

  it('keeps a subscribed key alive while its client heartbeats, and reaps it once it stops', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: 'k', value: 1 })
    await s.emitWithAck('storage:subscribe', 'k')
    await advance(12_000, [s])
    expect(await s.emitWithAck('storage:get', 'k')).toBe(1)

    await advance(7000)
    await vi.waitFor(async () => expect(await s.emitWithAck('storage:get', 'k')).toBeNull())
  })

  it('does not refresh a key the client is not subscribed to', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: 'k', value: 1 })
    await advance(7000, [s])
    await vi.waitFor(async () => expect(await s.emitWithAck('storage:get', 'k')).toBeNull())
  })

  it('leaves keys that never had a lease alone', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    await b.storage.setItem('unmanaged', 'x')
    const s = await b.connect()
    await advance(10_000)
    expect(await s.emitWithAck('storage:get', 'unmanaged')).toBe('x')
  })

  it('a heartbeating owner keeps its lock; an idle lock is released and subscribers are told', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    const [holder, idle, watcher] = [await b.connect(), await b.connect(), await b.connect()]
    const changes = collect<{ key: string, owner: string | null }>(watcher, 'lock:changed')
    await holder.emitWithAck('lock:claim', { key: 'held' })
    await idle.emitWithAck('lock:claim', { key: 'idle' })
    await watcher.emitWithAck('lock:subscribe', 'held')
    await watcher.emitWithAck('lock:subscribe', 'idle')

    await advance(10_000, [holder])
    await vi.waitFor(async () => expect(await ownerOf(watcher, 'idle')).toBeNull())
    expect(await ownerOf(watcher, 'held')).toBe(holder.id)
    expect(changes).toContainEqual({ key: 'idle', owner: null })
    expect(changes.some(c => c.key === 'held')).toBe(false)
  })

  it('idle lock keys that differ only after normalization never reap each other', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    const [a, c] = [await b.connect(), await b.connect()]
    await a.emitWithAck('lock:claim', { key: 'doc' })
    await c.emitWithAck('lock:claim', { key: 'doc?x' })

    await advance(10_000, [a])
    await vi.waitFor(async () => expect(await ownerOf(a, 'doc?x')).toBeNull())
    expect(await ownerOf(c, 'doc')).toBe(a.id)
  })

  it('stops the cleanup job when the server closes', async () => {
    await boot({ fakeTimers: true, config: { cleanup: CLEANUP } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: 'k', value: 1 })
    await Promise.all(b.hooks.close!.map(cb => cb()))
    await advance(10_000)
    expect(await s.emitWithAck('storage:get', 'k')).toBe(1)
  })
})

describe('locks', () => {
  it('claim is exclusive, idempotent for the owner, and release is owner-only', async () => {
    await boot()
    const [a, c] = [await b.connect(), await b.connect()]
    expect(await a.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: true })
    expect(await a.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: true })
    expect(await c.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: false })
    expect(await c.emitWithAck('lock:release', { key: 'doc' })).toEqual({ success: false })
    expect(await ownerOf(c, 'doc')).toBe(a.id)

    expect(await a.emitWithAck('lock:release', { key: 'doc' })).toEqual({ success: true })
    expect(await c.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: true })
  })

  it('subscribers see claim and release, with owner info, changed and meta', async () => {
    await boot()
    const [a, watcher] = [await b.connect(), await b.connect()]
    const changes = collect(watcher, 'lock:changed')
    expect(await watcher.emitWithAck('lock:subscribe', 'doc')).toEqual({ key: 'doc', owner: null, ownerInfo: null })

    const info = { name: 'Ann', nested: { tags: ['a', 1, null] } }
    await a.emitWithAck('lock:claim', { key: 'doc', ownerInfo: info })
    await a.emitWithAck('lock:release', { key: 'doc', changed: true, meta: { v: 2 } })
    await flush(watcher)
    expect(changes).toEqual([
      { key: 'doc', owner: a.id, ownerInfo: info },
      { key: 'doc', owner: null, changed: true, meta: { v: 2 } },
    ])
  })

  it('late subscribers get the current owner and info', async () => {
    await boot()
    const [a, late] = [await b.connect(), await b.connect()]
    await a.emitWithAck('lock:claim', { key: 'doc', ownerInfo: { n: 1 } })
    expect(await late.emitWithAck('lock:subscribe', 'doc')).toEqual({ key: 'doc', owner: a.id, ownerInfo: { n: 1 } })
  })

  it('lock:unsubscribe stops notifications', async () => {
    await boot()
    const [a, watcher] = [await b.connect(), await b.connect()]
    const changes = collect(watcher, 'lock:changed')
    await watcher.emitWithAck('lock:subscribe', 'doc')
    watcher.emit('lock:unsubscribe', 'doc')
    await flush(watcher)
    await a.emitWithAck('lock:claim', { key: 'doc' })
    await flush(watcher)
    expect(changes).toEqual([])
  })

  it('rejects non-string keys and negative ttls', async () => {
    await boot()
    const s = await b.connect()
    expect((await s.emitWithAck('lock:claim', { key: 42 })).success).toBe(false)
    expect((await s.emitWithAck('lock:claim', { key: 'doc', ttl: -1 })).success).toBe(false)
    expect(await ownerOf(s, 'doc')).toBeNull()
  })

  it('a ttl-expired lock can be claimed by someone else without a release', async () => {
    await boot({ fakeTimers: true })
    const [a, c] = [await b.connect(), await b.connect()]
    await a.emitWithAck('lock:claim', { key: 'doc', ttl: 1000 })
    expect((await c.emitWithAck('lock:claim', { key: 'doc' })).owned).toBe(false)
    await vi.advanceTimersByTimeAsync(1500)
    expect((await c.emitWithAck('lock:claim', { key: 'doc' })).owned).toBe(true)
  })

  it('releases held locks and notifies subscribers when a socket without a connectionId disconnects', async () => {
    await boot()
    const [a, watcher] = [await b.connect(), await b.connect()]
    const changes = collect<{ owner: unknown }>(watcher, 'lock:changed')
    await watcher.emitWithAck('lock:subscribe', 'doc')
    await a.emitWithAck('lock:claim', { key: 'doc' })
    await b.drop(a)
    await flush(watcher)
    expect(await ownerOf(watcher, 'doc')).toBeNull()
    expect(changes.at(-1)!.owner).toBeNull()
  })

  it('room snapshot lists every lock in the room and room subscribers get live diffs', async () => {
    await boot()
    const [a, viewer] = [await b.connect(), await b.connect()]
    await a.emitWithAck('lock:claim', { key: 'k1', room: 'proj', ownerInfo: { n: 1 } })
    await a.emitWithAck('lock:claim', { key: 'k2' })
    const changes = collect<{ key: string, owner: string | null }>(viewer, 'lock:changed')

    expect(await viewer.emitWithAck('lock:subscribeRoom', 'proj')).toEqual({ k1: { owner: a.id, ownerInfo: { n: 1 } } })
    await a.emitWithAck('lock:claim', { key: 'k3', room: 'proj' })
    await a.emitWithAck('lock:release', { key: 'k1' })
    await flush(viewer)
    expect(changes.map(c => [c.key, c.owner])).toEqual([['k3', a.id], ['k1', null]])

    viewer.emit('lock:unsubscribeRoom', 'proj')
    await flush(viewer)
    await a.emitWithAck('lock:release', { key: 'k3' })
    await flush(viewer)
    expect(changes).toHaveLength(2)
  })

  it('lock:subscribeRoom and presence:subscribeRoom answer {} and join nothing when canJoinRoom denies', async () => {
    await boot({ hooks: { 'nuxt-realtime:canJoinRoom': [(ctx: { roomId: string, allow: boolean }) => {
      ctx.allow = ctx.roomId !== 'secret'
    }] } })
    const [a, viewer] = [await b.connect(), await b.connect()]
    const locks = collect(viewer, 'lock:changed')
    const presence = collect(viewer, 'presence:changed')
    expect(await viewer.emitWithAck('lock:subscribeRoom', 'secret')).toEqual({})
    expect(await viewer.emitWithAck('presence:subscribeRoom', 'secret')).toEqual({})

    // The legitimate room members act in a room the viewer never joined.
    b.hooks['nuxt-realtime:canJoinRoom'] = []
    await a.emitWithAck('lock:claim', { key: 'k', room: 'secret' })
    await a.emitWithAck('presence:join', { room: 'secret' })
    await flush(viewer)
    expect(locks).toEqual([])
    expect(presence).toEqual([])
  })

  describe('forceRelease', () => {
    const allowForce = (ctx: { allow: boolean }) => {
      ctx.allow = true
    }

    it('releases the lock and broadcasts when a hook allows it', async () => {
      await boot({ hooks: { 'nuxt-realtime:canForceRelease': [allowForce] } })
      const [a, admin] = [await b.connect(), await b.connect()]
      const changes = collect(a, 'lock:changed')
      await a.emitWithAck('lock:claim', { key: 'doc' })
      await a.emitWithAck('lock:subscribe', 'doc')
      expect(await admin.emitWithAck('lock:forceRelease', { key: 'doc' })).toEqual({ success: true })
      await flush(a)
      expect(changes).toEqual([{ key: 'doc', owner: null }])
      expect(await ownerOf(admin, 'doc')).toBeNull()
    })

    it('reports a lock that is not held', async () => {
      await boot({ hooks: { 'nuxt-realtime:canForceRelease': [allowForce] } })
      const s = await b.connect()
      expect(await s.emitWithAck('lock:forceRelease', { key: 'nothing' })).toEqual({ success: false, error: 'Lock is not held' })
    })

    it('does not release a lock whose owner changed while the hook was deciding', async () => {
      let open!: () => void
      const gate = new Promise<void>((resolve) => {
        open = resolve
      })
      await boot({ hooks: { 'nuxt-realtime:canForceRelease': [async (ctx: { allow: boolean }) => {
        await gate
        ctx.allow = true
      }] } })
      const [first, second, admin] = [await b.connect(), await b.connect(), await b.connect()]
      await first.emitWithAck('lock:claim', { key: 'doc' })
      const pending = admin.emitWithAck('lock:forceRelease', { key: 'doc' })
      await flush(admin)

      await first.emitWithAck('lock:release', { key: 'doc' })
      await second.emitWithAck('lock:claim', { key: 'doc' })
      open()
      expect(await pending).toEqual({ success: false })
      expect(await ownerOf(admin, 'doc')).toBe(second.id)
    })
  })
})

describe('presence', () => {
  async function room() {
    const [a, viewer] = [await b.connect(), await b.connect()]
    const changes = collect<{ room: string, connectionId: string, info: unknown }>(viewer, 'presence:changed')
    await viewer.emitWithAck('presence:subscribeRoom', 'r')
    return { a, viewer, changes }
  }

  it('join and leave are broadcast and reflected in the snapshot', async () => {
    await boot()
    const { a, viewer, changes } = await room()
    expect(await a.emitWithAck('presence:join', { room: 'r', info: { n: 1 } })).toEqual({ success: true })
    expect(await viewer.emitWithAck('presence:subscribeRoom', 'r')).toEqual({ [a.id!]: { n: 1 } })

    expect(await a.emitWithAck('presence:leave', { room: 'r' })).toEqual({ success: true })
    await flush(viewer)
    expect(changes).toEqual([
      { room: 'r', connectionId: a.id, info: { n: 1 } },
      { room: 'r', connectionId: a.id, info: null, left: true },
    ])
    expect(await viewer.emitWithAck('presence:subscribeRoom', 'r')).toEqual({})
  })

  it('leaving a room never joined is a no-op without a broadcast', async () => {
    await boot()
    const { a, viewer, changes } = await room()
    expect(await a.emitWithAck('presence:leave', { room: 'r' })).toEqual({ success: true })
    await flush(viewer)
    expect(changes).toEqual([])
  })

  it('a socket without a connectionId leaves immediately when it disconnects', async () => {
    await boot()
    const { a, viewer, changes } = await room()
    await a.emitWithAck('presence:join', { room: 'r' })
    const id = a.id
    await b.drop(a)
    await flush(viewer)
    expect(changes.at(-1)).toEqual({ room: 'r', connectionId: id, info: null, left: true })
  })
})

describe('rooms', () => {
  it('roomCreated fires for the first member only and roomEmpty when the last leaves', async () => {
    const created = vi.fn()
    const empty = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:roomCreated': [created], 'nuxt-realtime:roomEmpty': [empty] } })
    const [a, c] = [await b.connect(), await b.connect()]
    await a.emitWithAck('room:join', 'r')
    await a.emitWithAck('room:join', 'r')
    await c.emitWithAck('room:join', 'r')
    expect(created).toHaveBeenCalledTimes(1)
    expect(created).toHaveBeenCalledWith({ roomId: 'r' })

    await a.emitWithAck('room:leave', 'r')
    expect(empty).not.toHaveBeenCalled()
    await c.emitWithAck('room:leave', 'r')
    expect(empty).toHaveBeenCalledWith({ roomId: 'r' })
  })

  it('a socket without a connectionId leaves its rooms immediately when it disconnects', async () => {
    const empty = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:roomEmpty': [empty] } })
    const a = await b.connect()
    await a.emitWithAck('room:join', 'r')
    await b.drop(a)
    expect(empty).toHaveBeenCalledWith({ roomId: 'r' })
  })
})

describe('connection identity', () => {
  it('uses the connectionId, not the socket id, as lock owner', async () => {
    await boot()
    const [a, watcher] = [await b.connect({ connectionId: 'conn-a' }), await b.connect()]
    await a.emitWithAck('lock:claim', { key: 'doc' })
    expect(await ownerOf(watcher, 'doc')).toBe('conn-a')
  })

  it('rejects a connectionId that is not a valid key and falls back to the socket id', async () => {
    await boot()
    const [a, watcher] = [await b.connect({ connectionId: 'x'.repeat(300) }), await b.connect()]
    await a.emitWithAck('lock:claim', { key: 'doc' })
    expect(await ownerOf(watcher, 'doc')).toBe(a.id)
  })

  it('refuses to let a second live socket take over an active connectionId', async () => {
    await boot()
    const [first, second, watcher] = [await b.connect({ connectionId: 'dup' }), await b.connect({ connectionId: 'dup' }), await b.connect()]
    await first.emitWithAck('lock:claim', { key: 'one' })
    await second.emitWithAck('lock:claim', { key: 'two' })
    expect(await ownerOf(watcher, 'one')).toBe('dup')
    expect(await ownerOf(watcher, 'two')).toBe(second.id)
  })

  it('calls identify with the connectionId and socket without vetoing the connection', async () => {
    const identify = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:identify': [identify] } })
    const s = await b.connect({ connectionId: 'c1' })
    await vi.waitFor(() => expect(identify).toHaveBeenCalled())
    expect(identify.mock.calls[0]![0]).toMatchObject({ connectionId: 'c1', socket: { id: s.id } })
    expect((await s.emitWithAck('storage:set', { key: 'k', value: 1 })).success).toBe(true)
  })

  it('an identify hook can rebind the connectionId to its verified principal', async () => {
    await boot({ hooks: { 'nuxt-realtime:identify': [(ctx: { connectionId: string }) => {
      ctx.connectionId = 'verified-user'
    }] } })
    const [s, watcher] = [await b.connect({ connectionId: 'client-claimed' }), await b.connect()]
    expect((await s.identity).connectionId).toBe('verified-user')
    await s.emitWithAck('lock:claim', { key: 'doc' })
    expect(await ownerOf(watcher, 'doc')).toBe('verified-user')
  })

  it('a throwing identify hook continues with auth off', async () => {
    await boot({ hooks: { 'nuxt-realtime:identify': [() => {
      throw new Error('boom')
    }] } })
    const s = await b.connect({ connectionId: 'c1' })
    expect((await s.emitWithAck('storage:set', { key: 'k', value: 1 })).success).toBe(true)
    expect(b.logger.error).toHaveBeenCalled()
  })

  it('a throwing identify hook rejects the connection when auth is required', async () => {
    await boot({ config: { auth: 'required' }, hooks: {
      'nuxt-realtime:authenticate': [(ctx: { user: unknown }) => {
        ctx.user = { id: 'u1' }
      }],
      'nuxt-realtime:identify': [() => {
        throw new Error('boom')
      }],
    } })
    const s = await b.connect({ connectionId: 'c1' })
    await until(() => !s.connected)
  })

  it('a storage failure during identification rejects the connection, and the next one retries', async () => {
    await boot()
    vi.spyOn(b.internal, 'setItem').mockRejectedValueOnce(new Error('down'))
    const failed = await b.connect({ connectionId: 'c1' })
    await until(() => !failed.connected)
    expect(b.logger.error).toHaveBeenCalledWith('Connection identification failed:', expect.any(Error))

    const retry = await b.connect({ connectionId: 'c2' })
    expect((await retry.identity).connectionId).toBe('c2')
    expect(retry.connected).toBe(true)
  })

  it('a client that disconnects while identify is pending, or after being rejected, leaves no error behind', async () => {
    let release!: () => void
    await boot({ hooks: { 'nuxt-realtime:identify': [() => new Promise<void>((resolve) => {
      release = resolve
    })] } })
    const pending = await b.connect({ connectionId: 'c1' })
    pending.close()
    await until(() => b.io.sockets.sockets.size === 0)
    release()

    b.hooks['nuxt-realtime:identify'] = [(ctx: { reject: () => void }) => ctx.reject()]
    const rejected = await b.connect({ connectionId: 'c2' })
    await until(() => !rejected.connected)
    await new Promise(resolve => setImmediate(resolve))
    expect(b.logger.error).not.toHaveBeenCalled()
  })
})

describe('reconnect grace period', () => {
  const GRACE = { lock: { staleGraceMs: 50 } }

  async function setup() {
    await boot({ fakeTimers: true, config: GRACE })
    const watcher = await b.connect()
    const owner = await b.connect({ connectionId: 'c1' })
    const { secret } = await owner.identity
    await owner.emitWithAck('lock:claim', { key: 'doc', room: 'proj' })
    await owner.emitWithAck('presence:join', { room: 'p' })
    await owner.emitWithAck('room:join', 'r')
    const lockChanges = collect<{ owner: unknown }>(watcher, 'lock:changed')
    const presence = collect<{ info: unknown }>(watcher, 'presence:changed')
    await watcher.emitWithAck('lock:subscribe', 'doc')
    await watcher.emitWithAck('presence:subscribeRoom', 'p')
    return { watcher, owner, secret, lockChanges, presence }
  }

  it('reconnecting with the issued secret reclaims locks, presence and rooms', async () => {
    const empty = vi.fn()
    await boot({ fakeTimers: true, config: GRACE, hooks: { 'nuxt-realtime:roomEmpty': [empty] } })
    const watcher = await b.connect()
    const owner = await b.connect({ connectionId: 'c1' })
    const { secret } = await owner.identity
    await owner.emitWithAck('lock:claim', { key: 'doc' })
    await owner.emitWithAck('presence:join', { room: 'p' })
    await owner.emitWithAck('room:join', 'r')
    const lockChanges = collect<{ owner: unknown }>(watcher, 'lock:changed')
    const presence = collect<{ info: unknown }>(watcher, 'presence:changed')
    await watcher.emitWithAck('lock:subscribe', 'doc')
    await watcher.emitWithAck('presence:subscribeRoom', 'p')

    await b.drop(owner)
    const back = await b.connect({ connectionId: 'c1', connectionSecret: secret })
    await vi.advanceTimersByTimeAsync(5000)
    await flush(watcher, back)

    expect(await ownerOf(watcher, 'doc')).toBe('c1')
    expect(await watcher.emitWithAck('presence:subscribeRoom', 'p')).toEqual({ c1: null })
    expect(lockChanges).toEqual([])
    expect(presence).toEqual([])
    expect(empty).not.toHaveBeenCalled()
    // And it is really the owner again: it can release.
    expect(await back.emitWithAck('lock:release', { key: 'doc' })).toEqual({ success: true })
  })

  it('a wrong secret does not reclaim: the socket falls back to its own id and the old lock stays with c1', async () => {
    const { watcher, owner } = await setup()
    await b.drop(owner)
    const impostor = await b.connect({ connectionId: 'c1', connectionSecret: 'wrong-secret' })
    expect(await impostor.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: false })
    expect(await ownerOf(watcher, 'doc')).toBe('c1')
    expect(await impostor.emitWithAck('lock:release', { key: 'doc' })).toEqual({ success: false })
  })

  it('without the secret, the public connectionId alone does not reclaim', async () => {
    const { watcher, owner } = await setup()
    await b.drop(owner)
    const impostor = await b.connect({ connectionId: 'c1' })
    expect(await impostor.emitWithAck('lock:release', { key: 'doc' })).toEqual({ success: false })
    expect(await ownerOf(watcher, 'doc')).toBe('c1')
  })

  it('the sweep releases locks, presence and rooms once the grace period lapses without a reconnect', async () => {
    const empty = vi.fn()
    await boot({ fakeTimers: true, config: GRACE, hooks: { 'nuxt-realtime:roomEmpty': [empty] } })
    const watcher = await b.connect()
    const owner = await b.connect({ connectionId: 'c1' })
    await owner.emitWithAck('lock:claim', { key: 'doc', room: 'proj' })
    await owner.emitWithAck('presence:join', { room: 'p' })
    await owner.emitWithAck('room:join', 'r')
    const lockChanges = collect<{ owner: unknown, key: string }>(watcher, 'lock:changed')
    const presence = collect<{ info: unknown, connectionId: string }>(watcher, 'presence:changed')
    await watcher.emitWithAck('lock:subscribe', 'doc')
    await watcher.emitWithAck('presence:subscribeRoom', 'p')

    await b.drop(owner)
    await advance(2000)
    await vi.waitFor(() => expect(empty).toHaveBeenCalledWith({ roomId: 'r' }))
    await flush(watcher)
    expect(lockChanges).toContainEqual(expect.objectContaining({ key: 'doc', owner: null }))
    expect(presence).toContainEqual({ room: 'p', connectionId: 'c1', info: null, left: true })
    expect(await ownerOf(watcher, 'doc')).toBeNull()
    expect(await watcher.emitWithAck('lock:subscribeRoom', 'proj')).toEqual({})
  })
})

describe('pub/sub relay', () => {
  async function bootWithBus() {
    const cluster = createCluster()
    await boot({ cluster, instanceId: 'me' })
    const [pub, sub] = [await b.connect(), await b.connect()]
    return { cluster, pub, sub, got: collect<{ channel: string, data: unknown }>(sub, 'event:received') }
  }

  it('delivers a published event once: the instance ignores its own relayed message', async () => {
    const { pub, sub, got } = await bootWithBus()
    await sub.emitWithAck('event:subscribe', 'ch')
    await pub.emitWithAck('event:publish', { channel: 'ch', data: 1 })
    await flush(sub)
    expect(got).toEqual([{ channel: 'ch', data: 1 }])
  })

  it('relays a foreign message to exact and wildcard subscribers, and only to those', async () => {
    const { cluster, sub, got } = await bootWithBus()
    await sub.emitWithAck('event:subscribe', 'chat:*')
    const message = (channel: string) => JSON.stringify({ channel, data: channel, origin: 'other' })
    cluster.inject('nuxt-realtime:events', message('chat:room:1'))
    cluster.inject('nuxt-realtime:events', message('news:today'))
    await vi.waitFor(() => expect(got).toHaveLength(1))
    await flush(sub)
    expect(got).toEqual([{ channel: 'chat:room:1', data: 'chat:room:1' }])
  })

  it('survives a malformed relay message', async () => {
    const { cluster, sub, got } = await bootWithBus()
    await sub.emitWithAck('event:subscribe', 'ch')
    cluster.inject('nuxt-realtime:events', 'not json')
    expect(b.logger.error).toHaveBeenCalledWith(expect.stringContaining('failed to parse'), expect.anything())
    cluster.inject('nuxt-realtime:events', JSON.stringify({ channel: 'ch', data: 2, origin: 'other' }))
    await vi.waitFor(() => expect(got).toEqual([{ channel: 'ch', data: 2 }]))
  })

  it('event:publish fails when pub/sub rejects, while lock changes still apply locally', async () => {
    const { cluster, pub, sub } = await bootWithBus()
    const changes = collect(sub, 'lock:changed')
    await sub.emitWithAck('lock:subscribe', 'doc')
    cluster.failPublish = true
    expect(await pub.emitWithAck('event:publish', { channel: 'ch', data: 1 })).toEqual({ success: false, error: 'Error while publishing event' })
    expect(await pub.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: true })
    await flush(sub)
    expect(changes).toHaveLength(1)
  })

  it('the close hook stops the relay and the storage watch', async () => {
    const { cluster, sub, got } = await bootWithBus()
    await sub.emitWithAck('event:subscribe', 'ch')
    expect(cluster.watcherCount()).toBeGreaterThan(0)
    await Promise.all(b.hooks.close!.map(cb => cb()))
    expect(cluster.watcherCount()).toBe(0)

    cluster.inject('nuxt-realtime:events', JSON.stringify({ channel: 'ch', data: 1, origin: 'other' }))
    await flush(sub)
    expect(got).toEqual([])
  })
})

describe('storage:updated delivery on a driver without native watch', () => {
  it('delivers each write once to subscribers and never echoes it to the writer', async () => {
    await boot()
    const writer = await b.connect()
    const viewer = await b.connect()
    await writer.emitWithAck('storage:subscribe', 'k')
    await viewer.emitWithAck('storage:subscribe', 'k')
    const toWriter = collect(writer, 'storage:updated')
    const toViewer = collect(viewer, 'storage:updated')

    await writer.emitWithAck('storage:set', { key: 'k', value: 1 })
    await flush(writer, viewer)

    expect(toViewer).toEqual([{ key: 'k', value: 1 }])
    expect(toWriter).toEqual([])
    expect(b.logger.warn).toHaveBeenCalledWith(expect.stringContaining('does not support watch'))
  })
})
