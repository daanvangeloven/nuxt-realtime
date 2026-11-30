import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { vi } from 'vitest'
import { createApp, createRouter, toNodeListener } from 'h3'
import { createStorage, prefixStorage, type Driver, type Storage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client'
import type { Server } from 'socket.io'
import type { PubSubDriver } from '../src/runtime/server/utils/pubsub'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Handler = (...args: any[]) => unknown

export interface PluginConfig {
  limits?: Record<string, number>
  auth?: 'required'
  lock?: { staleGraceMs?: number, defaultTtl?: number }
  socketio?: { path?: string, serverOptions?: Record<string, unknown> }
  cleanup?: { heartbeatInterval: number, cleanupInterval: number, idleThreshold: number } | false
  instanceTimeoutMs?: number
}

export type RealtimeClient = ClientSocket & {
  /** Resolves when the server sends `connection:identity` (only when a connectionId was supplied and accepted). */
  identity: Promise<{ connectionId: string, secret: string }>
}

/**
 * What two server instances share in production through Redis: the data, storage change
 * notifications and pub/sub. Pass the same cluster to several bootPlugin calls.
 */
export function createCluster() {
  const data = { client: memoryDriver(), internal: memoryDriver() }
  const watchers = new Set<{ owner: string, cb: (event: 'update' | 'remove', key: string) => void }>()
  const channels = new Map<string, Set<(message: string) => void>>()
  const cluster = {
    /** Make every pubsub.publish reject. */
    failPublish: false,
    /** Deliver a raw message to every subscriber, as if another instance had published it. */
    inject(channel: string, message: string) {
      for (const handler of channels.get(channel) ?? []) handler(message)
    },
    watcherCount: () => watchers.size,
    /** Like reactiveRedisDriver: writes notify the watchers of the other instances only. */
    driver(owner: string, which: 'client' | 'internal'): Driver {
      const inner = data[which]
      const notify = (event: 'update' | 'remove', key: string) => {
        for (const w of watchers) if (w.owner !== owner) w.cb(event, key)
      }
      return {
        ...inner,
        async setItem(key, value, opts) {
          await inner.setItem!(key, value, opts)
          notify('update', key)
        },
        async removeItem(key, opts) {
          await inner.removeItem!(key, opts)
          notify('remove', key)
        },
        watch: (cb) => {
          // The internal mount is not user-visible; only the client mount is watched.
          const entry = { owner, cb: which === 'client' ? cb : () => {} }
          watchers.add(entry)
          return () => void watchers.delete(entry)
        },
      }
    },
    pubsub(instanceId: string): PubSubDriver {
      const mine: Array<() => void> = []
      return {
        instanceId,
        async publish(channel, payload) {
          if (cluster.failPublish) throw new Error('pubsub down')
          await Promise.resolve()
          cluster.inject(channel, JSON.stringify(payload))
        },
        subscribe(channel, handler) {
          if (!channels.has(channel)) channels.set(channel, new Set())
          channels.get(channel)!.add(handler)
          const off = () => channels.get(channel)?.delete(handler)
          mine.push(off)
          return off
        },
        async dispose() {
          mine.forEach(off => off())
        },
      }
    },
  }
  return cluster
}

export type Cluster = ReturnType<typeof createCluster>

export interface BootOptions {
  config?: PluginConfig
  /** Hook callbacks live at boot; the returned `hooks` object stays mutable afterwards. */
  hooks?: Record<string, Handler[]>
  /** Share data, change notifications and pub/sub with other instances. */
  cluster?: Cluster
  instanceId?: string
  /** Fake setInterval/Date (not setTimeout), so cleanup and sweep ticks run via vi.advanceTimersByTimeAsync. */
  fakeTimers?: boolean
  /** Runs against the storages before the plugin starts, e.g. to leave pre-0.3 keys behind. */
  seed?: (stores: { storage: Storage, internal: Storage }) => Promise<void>
}

/**
 * Boots the real socketio.ts plugin behind a real http server with real socket.io, and returns
 * what a test needs to drive it with real socket.io-clients. Only nitropack/runtime and the logger
 * are mocked. Call `close()` when done.
 */
export async function bootPlugin(opts: BootOptions = {}) {
  const { config = {}, cluster, fakeTimers } = opts
  const instanceId = opts.instanceId ?? `instance-${Math.random().toString(36).slice(2, 8)}`
  if (fakeTimers) vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })

  const root = createStorage({ driver: memoryDriver() })
  const mountStores = () => {
    root.mount('nuxt-realtime', cluster ? cluster.driver(instanceId, 'client') : memoryDriver())
    root.mount('_nuxt-realtime', cluster ? cluster.driver(instanceId, 'internal') : memoryDriver())
  }
  mountStores()
  const storage = prefixStorage(root, 'nuxt-realtime')
  const internal = prefixStorage(root, '_nuxt-realtime')

  await opts.seed?.({ storage, internal })
  const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }
  const hooks: Record<string, Handler[]> = { ...opts.hooks }
  let io!: Server
  hooks['nuxt-realtime:io'] = [(server: Server) => {
    io = server
  }, ...(hooks['nuxt-realtime:io'] ?? [])]

  const app = createApp()
  const router = createRouter()
  app.use(router)

  vi.resetModules()
  vi.doMock('../src/runtime/server/utils/logger', () => ({ createRealtimeLogger: () => logger }))
  if (cluster) {
    // The plugin mounts the redis driver and pub/sub when `redis` is configured.
    vi.doMock('nuxt-realtime/drivers/redis', () => ({
      RealtimePubSub: vi.fn(function () {
        return cluster.pubsub(instanceId)
      }),
      reactiveRedisDriver: ({ base }: { base?: string }) => cluster.driver(instanceId, base ? 'internal' : 'client'),
    }))
  }
  vi.doMock('nitropack/runtime', () => ({
    defineNitroPlugin: (factory: unknown) => factory,
    useRuntimeConfig: () => ({
      public: { nuxtRealtime: { cleanup: config.cleanup ?? false, logging: { level: null, format: 'text' }, devtoolsEnabled: false } },
      nuxtRealtime: {
        lock: config.lock,
        limits: config.limits,
        auth: config.auth,
        instanceTimeoutMs: config.instanceTimeoutMs,
        socketio: config.socketio,
        redis: cluster ? { base: '' } : undefined,
      },
    }),
    useStorage: (base?: string) => (base === '_nuxt-realtime' ? internal : base === 'nuxt-realtime' ? storage : root),
  }))

  const { default: plugin } = await import('../src/runtime/server/plugins/socketio')
  await (plugin as unknown as (nitro: unknown) => Promise<void>)({
    hooks: {
      hook: (name: string, cb: Handler) => {
        (hooks[name] ??= []).push(cb)
      },
      callHook: async (name: string, ...args: unknown[]) => {
        for (const cb of [...(hooks[name] ?? [])]) await cb(...args)
      },
      callHookWith: (caller: (fns: Handler[], args: unknown[]) => unknown, name: string, ...args: unknown[]) =>
        caller([...(hooks[name] ?? [])], args),
    },
    router: { use: (path: string, handler: Parameters<typeof router.use>[1]) => router.use(path, handler) },
  })

  const httpServer = createServer(toNodeListener(app))
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
  const path = config.socketio?.path ?? '/socket.io'
  const clients = new Set<ClientSocket>()

  /** Connects a client; rejects when the server refuses the handshake, resolves once connected. */
  function connect(auth?: Record<string, unknown>, clientOpts: { headers?: Record<string, string> } = {}): Promise<RealtimeClient> {
    const socket = ioClient(url, { path, auth, transports: ['polling'], forceNew: true, reconnection: false, extraHeaders: clientOpts.headers }) as RealtimeClient
    clients.add(socket)
    // Registered before connect so an identity event that arrives right after it is never missed.
    socket.identity = new Promise(resolve => socket.on('connection:identity', resolve))
    return new Promise((resolve, reject) => {
      socket.on('connect', () => resolve(socket))
      socket.on('connect_error', reject)
    })
  }

  /** Closes a client and waits until the server has processed the disconnect. */
  async function drop(socket: ClientSocket) {
    const id = socket.id!
    socket.close()
    await until(() => !io.sockets.sockets.has(id))
    // Memory storage settles within a macrotask, so the disconnect handler has finished after this.
    await new Promise(resolve => setImmediate(resolve))
  }

  return {
    url,
    connect,
    drop,
    storage,
    internal,
    hooks,
    logger,
    get io() {
      return io
    },
    async close() {
      for (const c of clients) c.close()
      await Promise.all((hooks.close ?? []).map(cb => cb()))
      io.close()
      httpServer.closeAllConnections()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
      if (fakeTimers) vi.useRealTimers()
    },
  }
}

export type Booted = Awaited<ReturnType<typeof bootPlugin>>

/** Records every payload a client receives for `event`. */
export function collect<T = unknown>(socket: ClientSocket, event: string): T[] {
  const got: T[] = []
  socket.on(event, (payload: T) => {
    got.push(payload)
  })
  return got
}

/**
 * Round-trips an acked event on each socket. Anything the server broadcast to them before the
 * round trip was answered has arrived, so "nothing was received" can be asserted without sleeping.
 */
export async function flush(...sockets: ClientSocket[]): Promise<void> {
  await Promise.all(sockets.map(s => s.emitWithAck('storage:get', 'flush-marker')))
}

/** Polls on real timers, which stay untouched when fakeTimers is on. */
export async function until(condition: () => boolean, attempts = 500): Promise<void> {
  for (let i = 0; i < attempts && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 2))
  if (!condition()) throw new Error('until: condition not met')
}
