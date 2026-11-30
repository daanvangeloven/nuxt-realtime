import { describe, it, expect, vi, beforeEach } from 'vitest'
import { reactiveRedisDriver, RealtimePubSub } from './redis'
import type { PubSubDriver } from '../runtime/server/utils/pubsub'

// A tiny in-memory Redis: one shared pub/sub bus and key space across every client, so two
// driver instances behave like two server instances on the same Redis.
const fake = vi.hoisted(() => {
  const state = { clients: [] as unknown[], kv: new Map<string, string>() }
  return state
})

vi.mock('ioredis', async () => {
  const { EventEmitter } = await import('node:events')
  class FakeRedis extends EventEmitter {
    channels = new Set<string>()
    subscribe = vi.fn(async (channel: string) => void this.channels.add(channel))
    unsubscribe = vi.fn(async (channel: string) => void this.channels.delete(channel))
    disconnect = vi.fn()
    constructor() {
      super()
      fake.clients.push(this)
    }

    async publish(channel: string, message: string) {
      for (const c of fake.clients as FakeRedis[]) {
        if (c.channels.has(channel)) c.emit('message', channel, message)
      }
    }

    async set(key: string, value: string) {
      fake.kv.set(key, value)
    }

    async unlink(key: string) {
      fake.kv.delete(key)
    }
  }
  class FakeCluster extends FakeRedis {}
  const Redis = Object.assign(FakeRedis, { Cluster: FakeCluster })
  return { Redis, default: Redis }
})

type FakeClient = {
  channels: Set<string>
  subscribe: ReturnType<typeof vi.fn>
  unsubscribe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  emit: (event: string, ...args: unknown[]) => boolean
}
const clients = () => fake.clients as FakeClient[]
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

beforeEach(() => {
  fake.clients.length = 0
  fake.kv.clear()
})

describe('RealtimePubSub', () => {
  it('fans a published message out to every handler of the channel, and only that channel', async () => {
    const bus = new RealtimePubSub({})
    const a = vi.fn()
    const b = vi.fn()
    const other = vi.fn()
    bus.subscribe('ch', a)
    bus.subscribe('ch', b)
    bus.subscribe('other', other)

    await bus.publish('ch', { x: 1 })

    expect(a).toHaveBeenCalledWith('{"x":1}')
    expect(b).toHaveBeenCalledWith('{"x":1}')
    expect(other).not.toHaveBeenCalled()
  })

  it('subscribes to a Redis channel once however many handlers it has', () => {
    const bus = new RealtimePubSub({})
    bus.subscribe('ch', vi.fn())
    bus.subscribe('ch', vi.fn())
    bus.subscribe('other', vi.fn())

    const sub = clients().find(c => c.subscribe.mock.calls.length)!
    expect(sub.subscribe.mock.calls.map(c => c[0])).toEqual(['ch', 'other'])
  })

  it('unsubscribes from Redis only when the last handler leaves, and resubscribes afterwards', async () => {
    const bus = new RealtimePubSub({})
    const a = vi.fn()
    const off1 = bus.subscribe('ch', a)
    const off2 = bus.subscribe('ch', vi.fn())
    const sub = clients().find(c => c.subscribe.mock.calls.length)!

    off1()
    expect(sub.unsubscribe).not.toHaveBeenCalled()
    await bus.publish('ch', 1)
    expect(a).not.toHaveBeenCalled()

    off2()
    expect(sub.unsubscribe).toHaveBeenCalledExactlyOnceWith('ch')
    expect(sub.channels.has('ch')).toBe(false)

    bus.subscribe('ch', a)
    expect(sub.subscribe).toHaveBeenCalledTimes(2)
    await bus.publish('ch', 2)
    expect(a).toHaveBeenCalledWith('2')
  })

  it('survives client errors instead of leaving them unhandled, and logs them', () => {
    const logger = { error: vi.fn() }
    new RealtimePubSub({ logger: logger as never })

    for (const client of clients()) expect(() => client.emit('error', new Error('conn lost'))).not.toThrow()
    expect(logger.error).toHaveBeenCalledTimes(2)
  })

  it('uses cluster clients when cluster nodes are configured', () => {
    const bus = new RealtimePubSub({ cluster: [{ host: 'redis-1', port: 6379 }], url: 'redis://ignored' })
    expect(clients()).toHaveLength(2)
    expect(clients().every(c => c.constructor.name === 'FakeCluster')).toBe(true)
    void bus
  })

  it('dispose disconnects both connections', async () => {
    const bus = new RealtimePubSub({})
    await bus.dispose()
    expect(clients().map(c => c.disconnect.mock.calls.length)).toEqual([1, 1])
  })
})

describe('reactiveRedisDriver', () => {
  function fakePubSub(instanceId = 'inst-a') {
    const handlers = new Map<string, (m: string) => void>()
    const unsub = vi.fn()
    const pubsub: PubSubDriver = {
      instanceId,
      publish: vi.fn(async () => {}),
      subscribe: vi.fn((channel, handler) => {
        handlers.set(channel, handler)
        return unsub
      }),
      dispose: vi.fn(async () => {}),
    }
    return { pubsub, handlers, unsub }
  }

  it('notifies watchers of changes made by other instances, but not of its own', async () => {
    const { pubsub, handlers } = fakePubSub()
    const driver = reactiveRedisDriver({ base: 'app', pubsub })
    const seen = vi.fn()
    driver.watch!(seen)
    const deliver = handlers.get('nuxt-realtime:watch:app')!

    deliver(JSON.stringify({ event: 'update', key: 'k', origin: 'inst-b' }))
    deliver(JSON.stringify({ event: 'remove', key: 'k2', origin: 'inst-b' }))
    deliver(JSON.stringify({ event: 'update', key: 'mine', origin: 'inst-a' }))

    expect(seen.mock.calls).toEqual([['update', 'k'], ['remove', 'k2']])
  })

  it('publishes writes and removals on a channel scoped by base', async () => {
    const { pubsub } = fakePubSub()
    const driver = reactiveRedisDriver({ base: 'app', pubsub })

    await driver.setItem!('k', 'v', {})
    await driver.removeItem!('k', {})

    expect(pubsub.publish).toHaveBeenNthCalledWith(1, 'nuxt-realtime:watch:app', { event: 'update', key: 'k', origin: 'inst-a' })
    expect(pubsub.publish).toHaveBeenNthCalledWith(2, 'nuxt-realtime:watch:app', { event: 'remove', key: 'k', origin: 'inst-a' })
  })

  it('two mounts with different bases do not hear each other', () => {
    const { pubsub, handlers } = fakePubSub()
    reactiveRedisDriver({ base: 'one', pubsub })
    reactiveRedisDriver({ base: 'two', pubsub })
    expect([...handlers.keys()].sort()).toEqual(['nuxt-realtime:watch:one', 'nuxt-realtime:watch:two'])
  })

  it('logs a malformed message and keeps delivering later ones', () => {
    const { pubsub, handlers } = fakePubSub()
    const logger = { error: vi.fn() }
    const driver = reactiveRedisDriver({ pubsub, logger: logger as never })
    const seen = vi.fn()
    driver.watch!(seen)
    const deliver = handlers.get('nuxt-realtime:watch:')!

    deliver('not json')
    deliver(JSON.stringify({ event: 'update', key: 'k', origin: 'other' }))

    expect(logger.error).toHaveBeenCalledWith('reactiveRedisDriver: failed to parse pub/sub message', expect.any(SyntaxError))
    expect(seen).toHaveBeenCalledWith('update', 'k')
  })

  it('falls back to console.error for a malformed message when no logger is given', () => {
    const { pubsub, handlers } = fakePubSub()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    reactiveRedisDriver({ pubsub })
    handlers.get('nuxt-realtime:watch:')!('not json')
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('dispose detaches its subscription but leaves a shared pubsub alive', async () => {
    const { pubsub, unsub } = fakePubSub()
    const driver = reactiveRedisDriver({ pubsub })
    await driver.dispose!()
    expect(unsub).toHaveBeenCalledOnce()
    expect(pubsub.dispose).not.toHaveBeenCalled()
  })

  it('dispose tears down the pub/sub connections it created itself', async () => {
    const driver = reactiveRedisDriver({})
    const pubsubClients = clients().slice()
    expect(pubsubClients).toHaveLength(2)
    await driver.dispose!()
    expect(pubsubClients.every(c => c.disconnect.mock.calls.length === 1)).toBe(true)
  })

  it('two drivers on one Redis see each other\'s writes through real pub/sub plumbing', async () => {
    const a = reactiveRedisDriver({ base: 'app' })
    const b = reactiveRedisDriver({ base: 'app' })
    const seenByB = vi.fn()
    const seenByA = vi.fn()
    b.watch!(seenByB)
    a.watch!(seenByA)

    await a.setItem!('k', 'v', {})
    await tick()

    expect(seenByB).toHaveBeenCalledWith('update', 'k')
    expect(seenByA).not.toHaveBeenCalled()
  })
})

describe.skipIf(!process.env.REDIS_URL)('reactiveRedisDriver against a real Redis', () => {
  it('relays a write from one instance to the other\'s watchers', async () => {
    vi.doUnmock('ioredis')
    vi.resetModules()
    const { reactiveRedisDriver: create } = await import('./redis')
    const base = `test-${crypto.randomUUID()}`
    const a = create({ url: process.env.REDIS_URL, base })
    const b = create({ url: process.env.REDIS_URL, base })
    try {
      const seen = new Promise(resolve => b.watch!((event, key) => resolve([event, key])))
      await new Promise(resolve => setTimeout(resolve, 100)) // let SUBSCRIBE land
      await a.setItem!('k', 'v', {})
      await expect(seen).resolves.toEqual(['update', 'k'])
      await a.removeItem!('k', {})
    }
    finally {
      await a.dispose!()
      await b.dispose!()
    }
  })
})
