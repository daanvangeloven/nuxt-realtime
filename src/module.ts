import { defineNuxtModule, addPlugin, createResolver, addServerPlugin, addServerImports, addImportsDir, logger } from '@nuxt/kit'
import type { StorageMounts } from 'nitropack'
import type { ServerOptions } from 'engine.io'
import type { Server, Socket } from 'socket.io'
import type { ReactiveRedisDriverOptions } from './drivers/redis'
import type { RealtimeLimits } from './runtime/server/utils/guards'
import type { AuthenticateContext } from './runtime/server/utils/transport'

/** Shared by every gate hook: `user` is the verified `socket.data.user`. */
interface GateContext {
  user: unknown
  socket: Socket
  /** Vote deny; any deny wins regardless of registration order. */
  deny: (reason?: string) => void
  /** `false` denies, `true` allows; starts `undefined` (abstain). */
  allow?: boolean
}

declare module 'nitropack' {
  interface NitroRuntimeHooks {
    /**
     * Authenticates a connection BEFORE the transport opens: on the Engine.IO polling
     * handshake and on the WebSocket upgrade (before the 101 response). Set `ctx.user` to
     * the verified principal; it becomes `socket.data.user` and is visible to every other
     * hook and to `io.use()` middleware. Call `ctx.reject(reason)` or throw to refuse the
     * connection (polling: 403, WebSocket: 401). With `auth: 'required'`, a connection whose
     * `ctx.user` is still empty after all hooks ran is refused too.
     *
     * `ctx.event` is an h3 event built from the request, so `getCookie`, `getHeader` and
     * `useSession` work. It has no usable response: do not call helpers that write one.
     * The hook may run twice per connection (polling handshake, then WebSocket upgrade).
     *
     * @example
     * ```ts
     * nitroApp.hooks.hook('nuxt-realtime:authenticate', async (ctx) => {
     *   const session = await getSession(ctx.event, { password })
     *   ctx.user = session.data.user
     * })
     * ```
     */
    'nuxt-realtime:authenticate': (ctx: AuthenticateContext) => void | Promise<void>
    /**
     * Called with the Socket.IO `Server` instance before it is bound to the
     * transport engine and before any `connection` handlers are registered.
     * Register `io.use()` middleware here to authenticate/authorize clients.
     *
     * @example
     * ```ts
     * // server/plugins/realtime-auth.ts
     * export default defineNitroPlugin((nitroApp) => {
     *   nitroApp.hooks.hook('nuxt-realtime:io', (io) => {
     *     io.use((socket, next) => {
     *       const token = socket.handshake.auth.token
     *       if (!verifyToken(token)) return next(new Error('Unauthorized'))
     *       next()
     *     })
     *   })
     * })
     * ```
     */
    'nuxt-realtime:io': (io: Server) => void | Promise<void>

    /**
     * Called once per connection, before any of its `lock:*`/`storage:*` messages
     * are handled. `ctx.connectionId` is the client-supplied one, or `socket.id`
     * when the client sent none or an invalid one. Mutate `ctx.info` to attach real user data (e.g. looked up
     * from a session) to the connection registry entry.
     *
     * `ctx.user` is the verified `socket.data.user`. Call `ctx.reject(reason)` to
     * disconnect the socket; every message it sent meanwhile is dropped. With
     * `auth: 'required'` a throwing hook rejects too (otherwise the error is only logged).
     *
     * @example
     * ```ts
     * // server/plugins/realtime-identify.ts
     * export default defineNitroPlugin((nitroApp) => {
     *   nitroApp.hooks.hook('nuxt-realtime:identify', async ({ connectionId, socket, info }) => {
     *     info.user = await lookupUser(socket.handshake.auth.token)
     *   })
     * })
     * ```
     */
    'nuxt-realtime:identify': (ctx: { connectionId: string, socket: Socket, user: unknown, reject: (reason?: string) => void, info: Record<string, unknown> }) => void | Promise<void>

    /**
     * Decides what presence `info` / lock `ownerInfo` is stored and broadcast. The client's
     * value only arrives as `ctx.clientInfo` (untrusted); set `ctx.info` to what other clients
     * may see. `ctx.info` starts as `null` with `auth: 'required'`, else as `clientInfo`.
     * Snapshots and live broadcasts both carry the projected value. A throwing hook yields
     * `null`. `lock:release` `meta` is not projected and stays client data.
     *
     * @example
     * ```ts
     * nitroApp.hooks.hook('nuxt-realtime:publicInfo', (ctx) => {
     *   const u = ctx.user as { name: string }
     *   ctx.info = { name: u.name }
     * })
     * ```
     */
    'nuxt-realtime:publicInfo': (ctx: { kind: 'presence' | 'lock', room?: string, key?: string, user: unknown, connectionId: string, socket: Socket, clientInfo: unknown, info: unknown }) => void | Promise<void>

    /**
     * Called before honoring a `lock:forceRelease` request. Set `ctx.allow = true`
     * to permit it; force-release is always denied unless a hook allows it (and no hook
     * denies). Gate composition: see `nuxt-realtime:canJoinRoom`.
     *
     * @example
     * ```ts
     * // server/plugins/realtime-force-release.ts
     * export default defineNitroPlugin((nitroApp) => {
     *   nitroApp.hooks.hook('nuxt-realtime:canForceRelease', (ctx) => {
     *     ctx.allow = isAdmin(ctx.connectionId)
     *   })
     * })
     * ```
     */
    'nuxt-realtime:canForceRelease': (ctx: GateContext & { key: string, connectionId: string | undefined, currentOwner: string | null }) => void | Promise<void>

    /**
     * Called on every explicit room join (`room:join`, `presence:join`, `presence:subscribeRoom`,
     * `lock:subscribeRoom`; `lock:claim` with a `room` reuses an earlier allow), the single
     * checkpoint for per-room auth. Clients re-join on reconnect, so a revoked permission takes
     * effect then.
     *
     * Gate composition (shared by `canJoinRoom`, `canSubscribe`, `canPublish`, `canWrite`,
     * `canForceRelease`): every registered hook runs with its own copy of `ctx` and votes. A hook
     * denies with `ctx.deny(reason)` or `ctx.allow = false`, allows with `ctx.allow = true`, or
     * abstains (`ctx.allow` starts `undefined`). Any deny wins, else any allow, else the default:
     * allow, or deny when `auth: 'required'`. A hook that throws denies.
     *
     * @example
     * ```ts
     * // server/plugins/realtime-room-auth.ts
     * export default defineNitroPlugin((nitroApp) => {
     *   nitroApp.hooks.hook('nuxt-realtime:canJoinRoom', async (ctx) => {
     *     ctx.allow = await userCanAccessRoom(ctx.connectionId, ctx.roomId)
     *   })
     * })
     * ```
     */
    'nuxt-realtime:canJoinRoom': (ctx: GateContext & { roomId: string, connectionId: string }) => void | Promise<void>

    /**
     * Called before a connection subscribes to an event channel (`event:subscribe`, including
     * the `event:*` wildcards), a lock (`lock:subscribe`, `lock:claim`; with a `room`,
     * `canJoinRoom` must allow too) or a state key (`storage:get`, `storage:subscribe`, `kind: 'state'`). Gate
     * composition: see `nuxt-realtime:canJoinRoom`. Without a hook (and without
     * `auth: 'required'`) any client can read every event, lock owner and state key.
     *
     * @example
     * ```ts
     * nitroApp.hooks.hook('nuxt-realtime:canSubscribe', (ctx) => {
     *   if (ctx.kind === 'event') ctx.allow = !ctx.name.startsWith('admin:') && ctx.name !== '*'
     * })
     * ```
     */
    'nuxt-realtime:canSubscribe': (ctx: GateContext & { kind: 'event' | 'lock' | 'state', name: string, connectionId: string }) => void | Promise<void>

    /**
     * Called before an `event:publish` is broadcast. Gate composition: see
     * `nuxt-realtime:canJoinRoom`.
     */
    'nuxt-realtime:canPublish': (ctx: GateContext & { channel: string, data: unknown, connectionId: string }) => void | Promise<void>

    /**
     * Called before a `storage:set` is stored and broadcast, after the reserved-key, size and
     * key-count checks. `ctx.key` is the normalized key. A deny acks `{ success: false, error }`
     * and stores nothing. Gate composition: see `nuxt-realtime:canJoinRoom`.
     */
    'nuxt-realtime:canWrite': (ctx: GateContext & { key: string, value: unknown, connectionId: string }) => void | Promise<void>

    /**
     * Called after a state write succeeded, from a client `storage:set` (`source: 'client'`, with
     * `connectionId`, `socket` and `user`) or from `useRealtimeServer().setState` (`source:
     * 'server'`). Never fires for a denied or failed write. It is not awaited before the client's
     * ack and a throwing hook is only logged. `key` is the normalized key.
     */
    'nuxt-realtime:afterWrite': (ctx: { key: string, value: unknown, connectionId?: string, socket?: Socket, user?: unknown, source: 'client' | 'server' }) => void | Promise<void>

    /**
     * Called after an event was published, from a client `event:publish` or from
     * `useRealtimeServer().publish`. Same guarantees as `nuxt-realtime:afterWrite`.
     */
    'nuxt-realtime:afterPublish': (ctx: { channel: string, data: unknown, connectionId?: string, socket?: Socket, user?: unknown, source: 'client' | 'server' }) => void | Promise<void>

    /**
     * Called once when a room's membership goes from 0 to 1, the natural place for
     * provisioning logic (e.g. creating a database record for the room).
     *
     * @example
     * ```ts
     * nitroApp.hooks.hook('nuxt-realtime:roomCreated', async ({ roomId }) => {
     *   await db.rooms.upsert({ id: roomId, createdAt: new Date() })
     * })
     * ```
     */
    'nuxt-realtime:roomCreated': (ctx: { roomId: string }) => void | Promise<void>

    /**
     * Called once when a room's membership goes from 1 to 0, either an explicit
     * `room:leave` that empties it, or (after every member's disconnect grace period lapses
     * without a reconnect) the connection-registry sweep. The natural place for teardown
     * logic (e.g. archiving the room).
     *
     * @example
     * ```ts
     * nitroApp.hooks.hook('nuxt-realtime:roomEmpty', async ({ roomId }) => {
     *   await db.rooms.archive(roomId)
     * })
     * ```
     */
    'nuxt-realtime:roomEmpty': (ctx: { roomId: string }) => void | Promise<void>
  }
}

declare module '#app' {
  interface RuntimeNuxtHooks {
    /**
     * Called before every connection attempt (including reconnects). Mutate
     * `ctx.auth` to attach data to the Socket.IO handshake, read on the server
     * via `socket.handshake.auth` inside a `nuxt-realtime:io` middleware.
     *
     * Runs again on every reconnect, so a fresh/refreshed token can be supplied
     * each time rather than baked in once at connect time.
     *
     * `ctx.auth` is sent at Socket.IO CONNECT time, after the transport opened.
     * `ctx.query` is sent as the Engine.IO handshake query, which the server's
     * `nuxt-realtime:authenticate` hook can read (`getQuery(ctx.event)`) before the
     * transport opens. Use it for a token the server must check up front.
     *
     * @example
     * ```ts
     * // plugins/realtime-auth.client.ts
     * export default defineNuxtPlugin((nuxtApp) => {
     *   nuxtApp.hook('nuxt-realtime:auth', (ctx) => {
     *     ctx.auth.token = useAuthToken().value
     *   })
     * })
     * ```
     */
    'nuxt-realtime:auth': (ctx: { auth: Record<string, unknown>, query: Record<string, string> }) => void | Promise<void>
    /**
     * Called when the server refused the connection because of its credentials (a `401` from
     * `nuxt-realtime:authenticate`), for example after the session expired. The client has stopped
     * reconnecting; call `$realtimeSocket.connect()` once the user is signed in again.
     *
     * Not called while the server is unreachable or the origin is refused: those keep retrying.
     *
     * @example
     * ```ts
     * // plugins/realtime-auth.client.ts
     * export default defineNuxtPlugin((nuxtApp) => {
     *   nuxtApp.hook('nuxt-realtime:unauthorized', async () => {
     *     await signInAgain()
     *     nuxtApp.$realtimeSocket.connect()
     *   })
     * })
     * ```
     */
    'nuxt-realtime:unauthorized': (ctx: { reason?: string }) => void | Promise<void>
  }
}

declare module '@nuxt/schema' {
  interface PublicRuntimeConfig {
    nuxtRealtime: {
      socketUrl: string | undefined
      socketPath: string | undefined
      cleanup: { heartbeatInterval: number, cleanupInterval: number, idleThreshold: number } | false
      logging: { level: string | undefined, format: string }
      devtoolsEnabled: boolean
    }
  }

  interface RuntimeConfig {
    nuxtRealtime: {
      redis?: ReactiveRedisDriverOptions
      socketio?: {
        path?: string
        serverOptions?: ServerOptions
      }
      eventLogSize?: number
      lock: { defaultTtl: number | undefined, staleGraceMs: number }
      instanceTimeoutMs?: number
      auth?: 'required'
      limits?: Partial<RealtimeLimits>
    }
  }
}

export interface LoggingOptions {
  /**
   * Minimum log level to emit. Defaults to `'debug'` in development and `'warn'` in production.
   * Set to `'silent'` to suppress all output.
   */
  level?: 'debug' | 'info' | 'warn' | 'error' | 'silent'
  /**
   * Log output format.
   * - `'pretty'` (default): human-readable output via consola
   * - `'json'`: newline-delimited JSON, useful for structured log ingestion
   */
  format?: 'pretty' | 'json'
}

export interface CleanupOptions {
  /**
   * How often (ms) the client sends a heartbeat to keep leases alive.
   * @default 30_000
   */
  heartbeatInterval?: number
  /**
   * How often (ms) the server scans for and removes expired leases.
   * @default 300_000
   */
  cleanupInterval?: number
  /**
   * How long (ms) a key can be idle before it is removed.
   * @default 3_600_000
   */
  idleThreshold?: number
}

export interface ModuleOptions {
  /**
   * `'required'` refuses every connection that no `nuxt-realtime:authenticate` hook
   * identified (sets `ctx.user`), before the transport opens. Leave unset to keep the
   * current behavior of accepting anonymous connections.
   *
   * @default undefined
   */
  auth?: 'required'

  /**
   * Abuse limits enforced per connection. Each can be raised or lowered.
   *
   * @default { maxKeyLength: 256, maxValueBytes: 262_144, maxKeysPerSocket: 1000, maxEventsPerSecond: 120 }
   */
  limits?: Partial<RealtimeLimits>

  /**
   * Storage configuration for the realtime module. Accepts any Nitro storage driver config.
   * For cross-server sync across multiple instances, use the `redis` option instead.
   * @example
   * ```ts
   * storage: {
   *   driver: 'memory', // default
   * }
   * ```
   */
  storage?: StorageMounts[string]

  /**
   * Redis connection options for cross-server state synchronisation.
   * When set, the module uses `reactiveRedisDriver` under the hood, which layers
   * Redis pub/sub on top of the standard Redis storage driver so that writes on
   * one server instance are broadcast to Socket.IO clients connected to other
   * instances in real time.
   *
   * Requires `ioredis >= 5` to be installed as a peer dependency.
   *
   * @example
   * ```ts
   * redis: {
   *   host: 'localhost',
   *   port: 6379,
   * }
   * ```
   *
   * @example Using a Redis URL
   * ```ts
   * redis: {
   *   url: 'redis://localhost:6379',
   * }
   * ```
   */
  redis?: ReactiveRedisDriverOptions

  /**
   * Socket.io configuration options. If not provided, the module will attempt to connect to a socket.io server on the same origin.
   * @example
   * ```ts
   * socketio: {
   *   serverUrl: 'https://my-realtime-server.com',
   *   path: '/socket.io'
   * }
   * ```
   */
  socketio?: {
    serverUrl?: string
    path?: string

    /**
     * Passthrough options for the underlying Engine.IO server
     *
     * @example
     * ```ts
     * serverOptions: {
     *   cors: {
     *     origin: ['https://myapp.com'],
     *     credentials: true,
     *   },
     *   maxHttpBufferSize: 1e6, // 1 MB, the Engine.IO default
     * }
     * ```
     */
    serverOptions?: ServerOptions
  }

  /**
   * Lease-based cleanup for inactive storage keys.
   * Set to `false` to disable. Pass an object to override defaults.
   *
   * @default { heartbeatInterval: 30_000, cleanupInterval: 300_000, idleThreshold: 3_600_000 }
   */
  cleanup?: CleanupOptions | false

  /**
   * Logging configuration for the realtime module.
   * @example
   * ```ts
   * logging: {
   *   level: 'warn', // 'debug' | 'info' | 'warn' | 'error' | 'silent'
   *   format: 'json' // 'pretty' | 'json'
   * }
   * ```
   */
  logging?: LoggingOptions

  /**
   * Configures the "Realtime" Nuxt DevTools tab (connections, storage keys,
   * event log). Only ever active in development. Set to `false` to disable.
   *
   * @default {}
   */
  devtools?: {
    /**
     * Max number of recent events kept in the in-memory event log shown in
     * the DevTools tab.
     * @default 200
     */
    eventLogSize?: number
  } | false

  /**
   * Lock-specific configuration. Server-only, none of this reaches the client.
   */
  lock?: LockOptions

  /**
   * Multi-instance only. Each server instance writes a liveness timestamp every sweep tick; a
   * connection owned by an instance whose timestamp is older than this (ms), or missing, is
   * treated as disconnected: after `lock.staleGraceMs` its locks, presence and rooms are released.
   * Raised (with a warning) to 2.5× the sweep interval (`lock.staleGraceMs / 3`, at least 1 s) when set lower.
   * @default 30_000
   */
  instanceTimeoutMs?: number
}

export interface LockOptions {
  /**
   * Default TTL (ms) applied to a claim that doesn't specify its own `ttl`.
   * @default undefined (no expiry)
   */
  defaultTtl?: number
  /**
   * How long (ms) to wait after a connection disconnects, giving it a chance
   * to reconnect with the same `connectionId`, before releasing its locks.
   * @default 10_000
   */
  staleGraceMs?: number
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'nuxt-realtime',
    configKey: 'nuxtRealtime',
  },
  defaults: {},
  async setup(options, nuxt) {
    const resolver = createResolver(import.meta.url)

    if (options.redis && options.storage) {
      logger.warn('nuxt-realtime: both `redis` and `storage` are configured. `redis` takes precedence and `storage` will be ignored.')
    }

    nuxt.hook('nitro:config', (nitroConfig) => {
      // With `redis` set, the server plugin mounts the real driver at runtime, so register a
      // memory placeholder here and ignore `options.storage` so it can't shadow it.
      const memoryOverride = options.redis ? {} : options.storage
      // Two mounts: `nuxt-realtime` is client-facing (storage:get/set reach every key in it);
      // `_nuxt-realtime` holds module state and is never addressable from a socket event.
      // The mount itself is the trust boundary, not a prefix check.
      nitroConfig.storage ??= {}
      nitroConfig.storage['nuxt-realtime'] = { driver: 'memory', ...memoryOverride }
      nitroConfig.storage['_nuxt-realtime'] = { driver: 'memory', ...memoryOverride }
    })

    const cleanupConfig = options.cleanup === false
      ? false
      : {
          heartbeatInterval: 30_000,
          cleanupInterval: 300_000,
          idleThreshold: 3_600_000,
          ...options.cleanup,
        }

    const devtoolsEnabled = options.devtools !== false && nuxt.options.dev

    // TODO: add warning if no ws server url is provided and nitro websockets aren't enabled
    nuxt.options.runtimeConfig.public.nuxtRealtime = {
      socketUrl: options.socketio?.serverUrl, // undefined = same origin
      socketPath: options.socketio?.path,
      cleanup: cleanupConfig,
      logging: {
        level: options.logging?.level, // undefined = auto (debug in dev, warn in prod)
        format: options.logging?.format ?? 'pretty',
      },
      devtoolsEnabled,
    }

    const corsOrigin = (options.socketio?.serverOptions?.cors as { origin?: unknown } | undefined)?.origin
    if (options.socketio?.serverUrl && corsOrigin === undefined && !options.socketio.serverOptions?.allowRequest) {
      logger.warn('nuxt-realtime: `socketio.serverUrl` is set but `socketio.serverOptions.cors.origin` is not, so the realtime server only accepts same-origin connections. Set `cors.origin` to the origin(s) of this app.')
    }

    nuxt.options.runtimeConfig.nuxtRealtime = {
      auth: options.auth,
      limits: options.limits,
      redis: options.redis,
      socketio: {
        // Shared with the client (`runtimeConfig.public.nuxtRealtime.socketPath`) so the
        // server route registration and client connection always agree on the same path.
        path: options.socketio?.path,
        serverOptions: options.socketio?.serverOptions,
      },
      eventLogSize: options.devtools === false ? 200 : (options.devtools?.eventLogSize ?? 200),
      lock: {
        defaultTtl: options.lock?.defaultTtl,
        staleGraceMs: options.lock?.staleGraceMs ?? 10_000,
      },
      instanceTimeoutMs: options.instanceTimeoutMs ?? 30_000,
    }

    // Add server plugin for socket.io initialization
    addServerPlugin(resolver.resolve('./runtime/server/plugins/socketio'))

    // `guard()` and `useRealtimeServer()` for server code, including other modules' Nitro plugins
    const context = resolver.resolve('./runtime/server/utils/context')
    addServerImports([
      { name: 'guard', from: context },
      { name: 'useRealtimeServer', from: context },
    ])

    // Add client plugin
    addPlugin(resolver.resolve('./runtime/plugin.client'))

    // Add composables for auto-import
    addImportsDir(resolver.resolve('./runtime/composables'))

    if (devtoolsEnabled) {
      const { setupDevtoolsTab } = await import('./devtools/setup')
      setupDevtoolsTab(nuxt, resolver)
    }
  },
})
