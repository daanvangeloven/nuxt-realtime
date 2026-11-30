import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHooks } from 'hookable'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import type { Socket } from 'socket.io'
import { DEFAULT_LIMITS } from './guards'
import { emitToRooms, guard, publishEvent, relayBroadcasts, registerSocket, setRealtimeContext, useRealtimeServer, writeState, type RealtimeContext } from './context'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => unknown

describe('guard and useRealtimeServer', () => {
  let hooks: ReturnType<typeof createHooks>
  const on = (name: string, fn: Handler) => hooks.hook(name, fn as never)
  let emit: ReturnType<typeof vi.fn>
  let pubsub: { instanceId: string, publish: ReturnType<typeof vi.fn>, subscribe: ReturnType<typeof vi.fn> }
  let logger: { error: ReturnType<typeof vi.fn> }
  let io: { to: ReturnType<typeof vi.fn> }
  let storage: ReturnType<typeof createStorage>
  let ready: Promise<void>
  let rejected: boolean
  let socket: Socket
  let selfEmit: ReturnType<typeof vi.fn>
  let authRequired: boolean
  let limits: typeof DEFAULT_LIMITS
  let hasPubsub: boolean

  function init() {
    storage = createStorage({ driver: memoryDriver() })
    emit = vi.fn()
    pubsub = { instanceId: 'a', publish: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) }
    logger = { error: vi.fn() }
    io = { to: vi.fn(() => ({ emit })) }
    setRealtimeContext({
      io,
      hooks,
      limits,
      authRequired,
      pubsub: hasPubsub ? pubsub : null,
      storage,
      internal: createStorage({ driver: memoryDriver() }),
      logger,
      instanceId: 'self',
    } as unknown as RealtimeContext)
    selfEmit = vi.fn()
    socket = { id: 's1', data: { user: { id: 'u1' } }, to: vi.fn(() => ({ emit: selfEmit })) } as unknown as Socket
    registerSocket(socket, { ready, rejected: () => rejected, identity: () => 'conn-1', writtenKeys: new Set() })
  }

  beforeEach(() => {
    hooks = createHooks()
    ready = Promise.resolve()
    rejected = false
    authRequired = false
    hasPubsub = true
    limits = { ...DEFAULT_LIMITS }
    init()
  })

  const flush = () => new Promise(resolve => setTimeout(resolve, 0))

  it('denies when a hook denies, allows when all allow, with the built-in ctx shape', async () => {
    const seen = vi.fn()
    const vote = (ctx: { channel: string, data: unknown, connectionId: string, user: unknown, allow: boolean }) => {
      seen(ctx.channel, ctx.data, ctx.connectionId, ctx.user)
      ctx.allow = true
    }
    on('nuxt-realtime:canPublish', vote)
    expect(await guard(socket, { kind: 'publish', name: 'chat', data: 'hi' })).toEqual({ allowed: true })
    expect(seen).toHaveBeenCalledWith('chat', 'hi', 'conn-1', { id: 'u1' })

    on('nuxt-realtime:canPublish', (ctx: { deny: (r: string) => void }) => ctx.deny('nope'))
    expect(await guard(socket, { kind: 'publish', name: 'chat', data: 'hi' })).toEqual({ allowed: false, reason: 'nope' })
  })

  it.each([
    ['write', 'nuxt-realtime:canWrite'],
    ['subscribe', 'nuxt-realtime:canSubscribe'],
    ['join', 'nuxt-realtime:canJoinRoom'],
  ] as const)('%s runs %s and defaults to deny under required auth', async (kind, hook) => {
    authRequired = true
    init()
    expect((await guard(socket, { kind, name: 'x' })).allowed).toBe(false)
    on(hook, (ctx: { allow: boolean }) => {
      ctx.allow = true
    })
    expect((await guard(socket, { kind, name: 'x' })).allowed).toBe(true)
  })

  it('applies key, size, rejection and rate limits like the built-ins', async () => {
    expect((await guard(socket, { kind: 'write', name: '/_lock:x' })).allowed).toBe(false)
    expect((await guard(socket, { kind: 'publish', name: '' })).allowed).toBe(false)
    expect(await guard(socket, { kind: 'publish', name: 'c', data: 'x'.repeat(limits.maxValueBytes) })).toEqual({ allowed: false, reason: 'Value too large' })

    rejected = true
    expect(await guard(socket, { kind: 'publish', name: 'c' })).toEqual({ allowed: false, reason: 'Connection rejected' })
    rejected = false

    limits = { ...DEFAULT_LIMITS, maxEventsPerSecond: 2 }
    init()
    await guard(socket, { kind: 'publish', name: 'c' })
    await guard(socket, { kind: 'publish', name: 'c' })
    expect(await guard(socket, { kind: 'publish', name: 'c' })).toEqual({ allowed: false, reason: 'Rate limit exceeded' })
  })

  it('waits for identification before deciding', async () => {
    let resolve!: () => void
    ready = new Promise(r => (resolve = r))
    init()
    const hook = vi.fn()
    on('nuxt-realtime:canPublish', hook)
    const pending = guard(socket, { kind: 'publish', name: 'c' })
    await flush()
    expect(hook).not.toHaveBeenCalled()
    resolve()
    await pending
    expect(hook).toHaveBeenCalled()
  })

  it('denies a socket the plugin never registered', async () => {
    expect((await guard({ data: {} } as Socket, { kind: 'publish', name: 'c' })).allowed).toBe(false)
  })

  it('useRealtimeServer publishes locally and to pub/sub without gates, and fires afterPublish', async () => {
    on('nuxt-realtime:canPublish', (ctx: { deny: () => void }) => ctx.deny())
    const after = vi.fn()
    on('nuxt-realtime:afterPublish', after)

    await useRealtimeServer().publish('chat:room', { a: 1 })
    expect(emit).toHaveBeenCalledWith('event:received', { channel: 'chat:room', data: { a: 1 } })
    expect(pubsub.publish).toHaveBeenCalledWith('nuxt-realtime:events', { channel: 'chat:room', data: { a: 1 }, origin: 'a' })
    await flush()
    expect(after).toHaveBeenCalledWith({ channel: 'chat:room', data: { a: 1 }, source: 'server' })
  })

  it('useRealtimeServer works without pub/sub', async () => {
    hasPubsub = false
    init()
    await expect(useRealtimeServer().publish('c', 1)).resolves.toBeUndefined()
    expect(emit).toHaveBeenCalled()
  })

  it('setState stores, notifies subscribers and fires afterWrite; getState reads', async () => {
    const after = vi.fn()
    on('nuxt-realtime:afterWrite', after)
    const server = useRealtimeServer()
    await server.setState('/doc/1', { t: 'x' })
    expect(await server.getState('doc:1')).toEqual({ t: 'x' })
    expect(emit).toHaveBeenCalledWith('storage:updated', { key: 'doc:1', value: { t: 'x' } })
    await flush()
    expect(after).toHaveBeenCalledWith({ key: 'doc:1', value: { t: 'x' }, source: 'server' })
  })

  it.each(['_lock:x', '/_conn:x', '', 42])('useRealtimeServer rejects reserved or invalid key %p', async (key) => {
    const server = useRealtimeServer()
    await expect(server.setState(key as string, 1)).rejects.toThrow(/key/)
    await expect(server.getState(key as string)).rejects.toThrow(/key/)
    // Channels are not storage keys, so only malformed ones are refused.
    if (key === '' || key === 42) await expect(server.publish(key as string, 1)).rejects.toThrow(/key/)
    expect(await storage.getKeys()).toEqual([])
  })

  it('after hooks carry the client actor, never fire for failures, and errors are only logged', async () => {
    const after = vi.fn(() => {
      throw new Error('boom')
    })
    on('nuxt-realtime:afterWrite', after)
    await expect(writeState('k', 'v', socket)).resolves.toBeUndefined()
    await flush()
    expect(after).toHaveBeenCalledWith(expect.objectContaining({ key: 'k', value: 'v', connectionId: 'conn-1', user: { id: 'u1' }, socket, source: 'client' }))

    after.mockClear()
    pubsub.publish.mockRejectedValue(new Error('down'))
    const afterPublish = vi.fn()
    on('nuxt-realtime:afterPublish', afterPublish)
    await expect(publishEvent('c', 1, socket)).rejects.toThrow('down')
    await flush()
    expect(afterPublish).not.toHaveBeenCalled()
  })

  it('denies a write to a new key once the socket reached maxKeysPerSocket, but still allows rewriting a known key', async () => {
    limits = { ...DEFAULT_LIMITS, maxKeysPerSocket: 2 }
    init()
    for (const key of ['a', 'b']) {
      expect((await guard(socket, { kind: 'write', name: key, data: 1 })).allowed).toBe(true)
      await writeState(key, 1, socket)
    }
    expect(await guard(socket, { kind: 'write', name: 'c', data: 1 })).toEqual({ allowed: false, reason: 'Too many keys written by this connection' })
    expect((await guard(socket, { kind: 'write', name: 'a', data: 2 })).allowed).toBe(true)
  })

  it('emitToRooms emits locally and relays over pub/sub, swallowing and logging a relay failure', async () => {
    await emitToRooms(['r'], 'ev', { x: 1 })
    expect(io.to).toHaveBeenCalledWith(['r'])
    expect(emit).toHaveBeenCalledWith('ev', { x: 1 })
    expect(pubsub.publish).toHaveBeenCalledWith('nuxt-realtime:broadcast', { rooms: ['r'], event: 'ev', payload: { x: 1 }, origin: 'self' })

    pubsub.publish.mockRejectedValue(new Error('down'))
    await expect(emitToRooms(['r'], 'ev', 1)).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalledWith('Broadcast relay: publish failed', expect.any(Error))
  })

  it('publishEvent still delivers locally but rethrows a pub/sub failure to the caller', async () => {
    pubsub.publish.mockRejectedValue(new Error('down'))
    await expect(publishEvent('c', 1)).rejects.toThrow('down')
    expect(emit).toHaveBeenCalledWith('event:received', { channel: 'c', data: 1 })
  })

  describe('relayBroadcasts', () => {
    function relay() {
      relayBroadcasts()
      expect(pubsub.subscribe).toHaveBeenCalledWith('nuxt-realtime:broadcast', expect.any(Function))
      return pubsub.subscribe.mock.calls[0]![1] as (message: string) => void
    }

    it('re-emits messages from other instances to the local rooms', () => {
      relay()('{"rooms":["r"],"event":"ev","payload":{"x":1},"origin":"other"}')
      expect(io.to).toHaveBeenCalledWith(['r'])
      expect(emit).toHaveBeenCalledWith('ev', { x: 1 })
    })

    it('ignores messages this instance published itself', () => {
      relay()('{"rooms":["r"],"event":"ev","payload":1,"origin":"self"}')
      expect(emit).not.toHaveBeenCalled()
    })

    it('logs and survives malformed JSON', () => {
      relay()('not json')
      expect(emit).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledWith('Broadcast relay: failed to parse pub/sub message', expect.any(SyntaxError))
    })
  })

  it('throws a clear error before the plugin initialized', async () => {
    vi.resetModules()
    const fresh = await import('./context')
    expect(() => fresh.useRealtimeServer()).toThrow(/not initialized/)
  })
})
