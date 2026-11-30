import { describe, it, expect, afterAll, vi } from 'vitest'
import { createStorage, type Storage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { Server } from 'socket.io'
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { RealtimePubSub, reactiveRedisDriver } from '../../../drivers/redis'
import type { PubSubDriver } from '../utils/pubsub'
import { createConnectionRegistry } from '../utils/connection-registry'
import { claimLock } from '../utils/lock'
import { joinPresence } from '../utils/presence'

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// In-process stand-in for Redis pub/sub: every subscriber of a channel gets every message.
function createMockBus() {
  const handlers = new Map<string, Set<(m: string) => void>>()
  return {
    create(instanceId: string): PubSubDriver {
      const mine: Array<() => void> = []
      return {
        instanceId,
        async publish(channel, data) {
          // Deliver asynchronously, like a network hop.
          const message = JSON.stringify(data)
          await Promise.resolve()
          for (const h of handlers.get(channel) ?? []) h(message)
        },
        subscribe(channel, handler) {
          if (!handlers.has(channel)) handlers.set(channel, new Set())
          handlers.get(channel)!.add(handler)
          const off = () => handlers.get(channel)?.delete(handler)
          mine.push(off)
          return off
        },
        async dispose() {
          mine.forEach(off => off())
        },
      }
    },
  }
}

interface Env {
  makePubSub: (instanceId: string) => PubSubDriver
  makeStorage: () => Storage
}

// The context module holds one global context, so each simulated instance imports its own copy.
async function startInstance(env: Env, internal: Storage, pubsub: PubSubDriver) {
  vi.resetModules()
  const context = await import('../utils/context')
  const sweep = await import('../utils/sweep')
  const httpServer = createServer()
  const io = new Server(httpServer)
  const logger = { error: vi.fn() }
  context.setRealtimeContext({ io, pubsub, internal, storage: internal, logger, instanceId: pubsub.instanceId } as never)
  const unsubscribe = context.relayBroadcasts()
  const port = await new Promise<number>(resolve => httpServer.listen(0, () => resolve((httpServer.address() as AddressInfo).port)))
  const clients: ClientSocket[] = []
  return {
    io,
    context,
    sweep,
    pubsub,
    internal,
    async connect(room: string): Promise<ClientSocket> {
      const client = ioClient(`http://localhost:${port}`)
      clients.push(client)
      await new Promise<void>(resolve => client.on('connect', resolve))
      client.emit('join', room)
      return client
    },
    async stop() {
      clients.forEach(c => c.close())
      unsubscribe()
      io.close()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    },
  }
}

function suite(name: string, getEnv: () => Env) {
  describe(name, () => {
    it('presence and lock changes made on A reach clients on B, once, and skip the sender', async () => {
      const env = getEnv()
      const internal = env.makeStorage()
      const a = await startInstance(env, internal, env.makePubSub('instance-a'))
      const b = await startInstance(env, internal, env.makePubSub('instance-b'))
      // Rooms are joined on the instance that owns the socket.
      for (const inst of [a, b]) inst.io.on('connection', socket => socket.on('join', (room: string) => socket.join(room)))
      // The sender emits through its own instance, excluding itself like `socket.to()`.
      a.io.on('connection', socket => socket.on('announce', async () => {
        await a.context.emitToRooms(['presence:r'], 'presence:changed', { room: 'r', connectionId: 'c1', info: null }, socket)
      }))
      const sender = await a.connect('presence:r')
      const otherOnA = await a.connect('presence:r')
      const onB = await b.connect('presence:r')
      const lockWatcherOnB = await b.connect('lock:k')

      const got = { sender: 0, otherOnA: 0, onB: 0, lock: 0 }
      sender.on('presence:changed', () => got.sender++)
      otherOnA.on('presence:changed', () => got.otherOnA++)
      onB.on('presence:changed', () => got.onB++)
      lockWatcherOnB.on('lock:changed', () => got.lock++)
      await wait(200)

      sender.emit('announce')
      await wait(300)
      expect(got).toEqual({ sender: 0, otherOnA: 1, onB: 1, lock: 0 })

      // No exceptSocket (cleanup job, grace sweep): everyone in the rooms, on both instances.
      await a.context.emitToRooms(['lock:k', 'presence:r'], 'lock:changed', { key: 'k', owner: null })
      await wait(300)
      expect(got.lock).toBe(1)

      await a.stop()
      await b.stop()
      await a.pubsub.dispose()
      await b.pubsub.dispose()
    })

    it('releases a crashed instance\'s locks and presence, but never a live or unmarked record', async () => {
      const env = getEnv()
      const internal = env.makeStorage()
      const a = await startInstance(env, internal, env.makePubSub('instance-a'))
      const b = await startInstance(env, internal, env.makePubSub('instance-b'))
      b.io.on('connection', socket => socket.on('join', (room: string) => socket.join(room)))
      const watcher = await b.connect('lock:doc')
      const presenceWatcher = await b.connect('presence:room')
      const events: unknown[] = []
      watcher.on('lock:changed', e => events.push(e))
      presenceWatcher.on('presence:changed', e => events.push(e))

      const registry = createConnectionRegistry(internal, { staleGraceMs: 100 })
      // "crashed": A heartbeats once and registers a connection, then goes silent without disconnecting.
      await a.sweep.writeInstanceHeartbeat(internal, 'instance-a')
      await registry.register('dead-conn', 's1', null, 'secret', 'instance-a')
      await claimLock(internal, 'doc', 'dead-conn', null, { room: 'room' })
      await joinPresence(internal, 'room', 'dead-conn', null)
      // B's own live record, a record without instanceId (pre-upgrade), and one on a live peer.
      await b.sweep.writeInstanceHeartbeat(internal, 'instance-b')
      await registry.register('live-conn', 's2', null, 'secret', 'instance-b')
      await registry.register('legacy-conn', 's3', null, 'secret')
      await claimLock(internal, 'legacy-lock', 'legacy-conn', null)

      const deps = { internal, registry, instanceId: 'instance-b', instanceTimeoutMs: 300, onRoomEmpty: vi.fn() }
      await b.sweep.sweepConnections(deps)
      await wait(350)
      // A is now past the threshold; B keeps heartbeating through its own sweeps.
      await b.sweep.sweepConnections(deps)
      expect(await registry.lookup('dead-conn')).toMatchObject({ staleAt: expect.any(Number) })
      await wait(150)
      await b.sweep.sweepConnections(deps)
      await wait(300)

      expect(await registry.lookup('dead-conn')).toBeNull()
      expect(await internal.getItem('_lock:doc')).toBeNull()
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'doc', owner: null }),
        expect.objectContaining({ room: 'room', connectionId: 'dead-conn', info: null }),
      ]))
      expect((await registry.lookup('live-conn'))?.staleAt).toBeNull()
      expect((await registry.lookup('legacy-conn'))?.staleAt).toBeNull()
      expect(await internal.getItem('_lock:legacy-lock')).not.toBeNull()

      await a.stop()
      await b.stop()
      await a.pubsub.dispose()
      await b.pubsub.dispose()
    })

    it('judges liveness by heartbeat change, not by comparing clocks, and revives wrongly swept records', async () => {
      const env = getEnv()
      const internal = env.makeStorage()
      const a = await startInstance(env, internal, env.makePubSub('instance-a'))
      const b = await startInstance(env, internal, env.makePubSub('instance-b'))
      const registry = createConnectionRegistry(internal, { staleGraceMs: 1000 })

      // A's clock runs an hour behind; its heartbeat still advances every tick.
      await internal.setItem('_instance:instance-a', Date.now() - 3_600_000)
      await registry.register('a-conn', 's1', null, 'secret', 'instance-a')
      const bDeps = { internal, registry, instanceId: 'instance-b', instanceTimeoutMs: 100, onRoomEmpty: vi.fn() }
      await b.sweep.sweepConnections(bDeps)
      await internal.setItem('_instance:instance-a', Date.now() - 3_600_000 + 1)
      await wait(150)
      await b.sweep.sweepConnections(bDeps)
      expect((await registry.lookup('a-conn'))?.staleAt).toBeNull()

      // A stalls past the timeout, B marks its record stale; A's next tick revives it.
      await wait(150)
      await b.sweep.sweepConnections(bDeps)
      expect(await registry.lookup('a-conn')).toMatchObject({ staleAt: expect.any(Number) })
      const live = new Map([['a-conn', { socketId: 's1', info: null, secret: 'secret' }]])
      await a.sweep.sweepConnections({ ...bDeps, instanceId: 'instance-a', live })
      expect(await registry.lookup('a-conn')).toMatchObject({ socketId: 's1', staleAt: null, secret: 'secret' })

      await a.stop()
      await b.stop()
      await a.pubsub.dispose()
      await b.pubsub.dispose()
    })
  })
}

const bus = createMockBus()
suite('multi-instance (mock pub/sub)', () => ({
  makePubSub: id => bus.create(id),
  makeStorage: () => createStorage({ driver: memoryDriver() }),
}))

describe.skipIf(!process.env.REDIS_URL)('multi-instance (real Redis)', () => {
  const url = process.env.REDIS_URL!
  const prefix = `nrt-test-${randomUUID()}:`
  const pubsubs: RealtimePubSub[] = []
  const storages: Storage[] = []

  suite('real Redis', () => ({
    makePubSub: (instanceId) => {
      const p = new RealtimePubSub({ url })
      // Distinct instance ids per simulated instance (the real one is a random UUID too).
      ;(p as { instanceId: string }).instanceId = instanceId
      pubsubs.push(p)
      return p
    },
    makeStorage: () => {
      const s = createStorage({ driver: reactiveRedisDriver({ url, base: prefix }) })
      storages.push(s)
      return s
    },
  }))

  afterAll(async () => {
    // Keys are under a per-run prefix; remove them and close every connection so the run exits.
    await storages[0]?.clear()
    await Promise.all(storages.map(s => s.dispose()))
    await Promise.all(pubsubs.map(p => p.dispose()))
  })
})
