import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import type { Socket } from 'socket.io'
import { DEFAULT_LIMITS } from './guards'
import { guard, publishEvent, registerSocket, setRealtimeContext, useRealtimeServer, writeState, type RealtimeContext } from './context'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => unknown

describe('guard and useRealtimeServer', () => {
  let hooks: Record<string, Handler[]>
  let emit: ReturnType<typeof vi.fn>
  let pubsub: { instanceId: string, publish: ReturnType<typeof vi.fn> }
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
    pubsub = { instanceId: 'a', publish: vi.fn(async () => {}) }
    setRealtimeContext({
      io: { to: vi.fn(() => ({ emit })) },
      hooks: {
        callHook: async (name: string, ...args: unknown[]) => {
          for (const cb of hooks[name] ?? []) await (cb as (...a: unknown[]) => unknown)(...args)
        },
        callHookWith: (caller: (fns: Handler[], args: unknown[]) => unknown, name: string, ...args: unknown[]) =>
          caller([...(hooks[name] ?? [])], args),
      },
      limits,
      authRequired,
      pubsub: hasPubsub ? pubsub : null,
      storage,
      internal: createStorage({ driver: memoryDriver() }),
      logger: { error: vi.fn() },
    } as unknown as RealtimeContext)
    selfEmit = vi.fn()
    socket = { id: 's1', rooms: new Set(['s1']), data: { user: { id: 'u1' } }, to: vi.fn(() => ({ emit: selfEmit })) } as unknown as Socket
    registerSocket(socket, { ready, rejected: () => rejected, identity: () => 'conn-1', writtenKeys: new Set() })
  }

  beforeEach(() => {
    hooks = {}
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
    const votes: Handler[] = [(ctx: { channel: string, data: unknown, connectionId: string, user: unknown, allow: boolean }) => {
      seen(ctx.channel, ctx.data, ctx.connectionId, ctx.user)
      ctx.allow = true
    }]
    hooks['nuxt-realtime:canPublish'] = votes
    expect(await guard(socket, { kind: 'publish', name: 'chat', data: 'hi' })).toEqual({ allowed: true })
    expect(seen).toHaveBeenCalledWith('chat', 'hi', 'conn-1', { id: 'u1' })

    votes.push((ctx: { deny: (r: string) => void }) => ctx.deny('nope'))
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
    hooks[hook] = [(ctx: { allow: boolean }) => {
      ctx.allow = true
    }] as never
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

  it('meters allowed writes against maxKeysPerSocket and subscriptions against room capacity', async () => {
    limits = { ...DEFAULT_LIMITS, maxKeysPerSocket: 2 }
    init()
    expect((await guard(socket, { kind: 'write', name: 'a' })).allowed).toBe(true)
    expect((await guard(socket, { kind: 'write', name: 'b' })).allowed).toBe(true)
    expect(await guard(socket, { kind: 'write', name: 'c' })).toEqual({ allowed: false, reason: 'Too many keys written by this connection' })
    expect((await guard(socket, { kind: 'write', name: 'a' })).allowed).toBe(true)

    // Concurrent writes cannot both take the last slot, and a denied write frees its slot.
    init()
    const both = await Promise.all([guard(socket, { kind: 'write', name: 'x' }), guard(socket, { kind: 'write', name: 'y' }), guard(socket, { kind: 'write', name: 'z' })])
    expect(both.map(v => v.allowed)).toEqual([true, true, false])
    init()
    hooks['nuxt-realtime:canWrite'] = [(ctx: { deny: () => void }) => ctx.deny()] as never
    await guard(socket, { kind: 'write', name: 'x' })
    hooks['nuxt-realtime:canWrite'] = []
    expect((await guard(socket, { kind: 'write', name: 'p' })).allowed).toBe(true)
    expect((await guard(socket, { kind: 'write', name: 'q' })).allowed).toBe(true)

    socket.rooms.add('event:joined')
    expect(await guard(socket, { kind: 'subscribe', name: 'new' })).toEqual({ allowed: false, reason: 'Too many subscriptions on this connection' })
    expect((await guard(socket, { kind: 'subscribe', name: 'joined' })).allowed).toBe(true)
  })

  it('waits for identification before deciding', async () => {
    let resolve!: () => void
    ready = new Promise(r => (resolve = r))
    init()
    const hook = vi.fn()
    hooks['nuxt-realtime:canPublish'] = [hook] as never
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
    hooks['nuxt-realtime:canPublish'] = [((ctx: { deny: () => void }) => ctx.deny()) as never]
    const after = vi.fn()
    hooks['nuxt-realtime:afterPublish'] = [after] as never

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
    hooks['nuxt-realtime:afterWrite'] = [after] as never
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
    hooks['nuxt-realtime:afterWrite'] = [after] as never
    await expect(writeState('k', 'v', socket)).resolves.toBeUndefined()
    await flush()
    expect(after).toHaveBeenCalledWith(expect.objectContaining({ key: 'k', value: 'v', connectionId: 'conn-1', user: { id: 'u1' }, socket, source: 'client' }))

    after.mockClear()
    pubsub.publish.mockRejectedValue(new Error('down'))
    const afterPublish = vi.fn()
    hooks['nuxt-realtime:afterPublish'] = [afterPublish] as never
    await expect(publishEvent('c', 1, socket)).rejects.toThrow('down')
    await flush()
    expect(afterPublish).not.toHaveBeenCalled()
  })

  it('throws a clear error before the plugin initialized', async () => {
    vi.resetModules()
    const fresh = await import('./context')
    expect(() => fresh.useRealtimeServer()).toThrow(/not initialized/)
  })
})
