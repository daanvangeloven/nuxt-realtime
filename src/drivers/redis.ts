import type { Driver, WatchCallback } from 'unstorage'
import redisDriver from 'unstorage/drivers/redis'
import { Redis, type Cluster, type ClusterNode, type ClusterOptions } from 'ioredis'
import type { ConsolaInstance } from 'consola'
import type { PubSubDriver } from '../runtime/server/utils/pubsub'

const STORAGE_CHANNEL = 'nuxt-realtime:watch'

export interface ReactiveRedisDriverOptions {
  /**
   * Key prefix for all stored values.
   */
  base?: string
  /**
   * Redis host. Ignored when `url` is set.
   * @default 'localhost'
   */
  host?: string
  /**
   * Redis port. Ignored when `url` is set.
   * @default 6379
   */
  port?: number
  /**
   * Redis connection URL (e.g. `redis://localhost:6379`). Takes priority over host/port.
   */
  url?: string
  /**
   * Cluster nodes. Takes priority over `url`/`host`/`port`.
   * @example
   * ```ts
   * cluster: [{ host: 'redis-1', port: 6379 }, { host: 'redis-2', port: 6379 }]
   * ```
   */
  cluster?: ClusterNode[]
  /**
   * Options passed to the ioredis cluster client (e.g. `redisOptions`, `scaleReads`).
   */
  clusterOptions?: ClusterOptions
  /**
   * Redis password.
   */
  password?: string
  /**
   * Redis database index.
   */
  db?: number
  /**
   * TLS options passed to ioredis.
   */
  tls?: object
  /**
   * Shared pub/sub service. When provided, the driver reuses its connections
   * instead of opening a dedicated pub/sub pair.
   */
  pubsub?: PubSubDriver
  /**
   * Logger instance for internal driver messages. When omitted, falls back to `console.error`.
   */
  logger?: ConsolaInstance
}

function logError(logger: ConsolaInstance | undefined, message: string, error: unknown) {
  if (logger) {
    logger.error(`reactiveRedisDriver: ${message}`, error)
  }
  else {
    console.error(`[nuxt-realtime] reactiveRedisDriver: ${message}`, error)
  }
}

function createRedisClient(opts: ReactiveRedisDriverOptions): Redis | Cluster {
  if (opts.cluster) {
    return new Redis.Cluster(opts.cluster, opts.clusterOptions)
  }
  if (opts.url) {
    return new Redis(opts.url)
  }
  return new Redis({
    host: opts.host,
    port: opts.port,
    password: opts.password,
    db: opts.db,
    tls: opts.tls as Redis['options']['tls'],
  })
}

/**
 * Shared pub/sub service that manages a single Redis publish connection and a
 * single subscribe connection, regardless of how many features use pub/sub.
 *
 * Multiple channels and handlers are multiplexed over the same two connections.
 */
export class RealtimePubSub implements PubSubDriver {
  private pub: Redis | Cluster
  private sub: Redis | Cluster
  private handlers = new Map<string, Set<(message: string) => void>>()
  readonly instanceId = crypto.randomUUID()

  private logger?: ConsolaInstance

  constructor(opts: ReactiveRedisDriverOptions) {
    this.logger = opts.logger
    this.pub = createRedisClient(opts)
    this.sub = createRedisClient(opts)

    // An 'error' event with no listener would crash the process; ioredis keeps reconnecting.
    this.pub.on('error', e => logError(opts.logger, 'publish connection error', e))
    this.sub.on('error', e => logError(opts.logger, 'subscribe connection error', e))
    this.sub.on('message', (channel, message) => {
      const channelHandlers = this.handlers.get(channel)
      if (channelHandlers) {
        for (const handler of channelHandlers) handler(message)
      }
    })
  }

  async publish(channel: string, data: unknown) {
    await this.pub.publish(channel, JSON.stringify(data))
  }

  /**
   * Subscribes to a Redis channel. Returns an unsubscribe function.
   */
  subscribe(channel: string, handler: (message: string) => void): () => void {
    if (!this.handlers.has(channel)) {
      this.handlers.set(channel, new Set())
      this.sub.subscribe(channel).catch(e => logError(this.logger, `failed to subscribe to ${channel}`, e))
    }
    this.handlers.get(channel)!.add(handler)
    return () => {
      const set = this.handlers.get(channel)
      if (!set?.delete(handler) || set.size) return
      this.handlers.delete(channel)
      this.sub.unsubscribe(channel).catch(e => logError(this.logger, `failed to unsubscribe from ${channel}`, e))
    }
  }

  async dispose() {
    this.pub.disconnect()
    this.sub.disconnect()
  }
}

/**
 * A reactive unstorage driver that wraps the built-in Redis driver and adds
 * pub/sub-based cross-instance change notifications.
 *
 * Storage (CRUD) is handled by the underlying unstorage Redis driver.
 * Reactivity (cross-server change notification) is layered on top via a
 * `RealtimePubSub` instance either provided externally (shared) or created
 * internally (dedicated pair of connections).
 *
 * @example
 * ```ts
 * // nuxt.config.ts
 * import { reactiveRedisDriver } from 'nuxt-realtime/drivers/redis'
 *
 * export default defineNuxtConfig({
 *   nuxtRealtime: {
 *     storage: reactiveRedisDriver({ host: 'localhost', port: 6379 }),
 *   },
 * })
 * ```
 *
 * @example
 * ```ts
 * // nuxt.config.ts with Redis Cluster in production
 * import { reactiveRedisDriver } from 'nuxt-realtime/drivers/redis'
 *
 * export default defineNuxtConfig({
 *   nuxtRealtime: {
 *     storage: reactiveRedisDriver({
 *       cluster: [{ host: 'redis-1', port: 6379 }, { host: 'redis-2', port: 6379 }],
 *     }),
 *   },
 * })
 * ```
 */
export function reactiveRedisDriver(opts: ReactiveRedisDriverOptions = {}): Driver {
  const { pubsub: externalPubSub, logger, ...baseOpts } = opts
  const base = redisDriver(baseOpts)

  const pubsub = externalPubSub ?? new RealtimePubSub(opts)
  const ownsPubSub = !externalPubSub

  const { instanceId } = pubsub
  const listeners = new Set<WatchCallback>()

  // Scope the channel by `base`, otherwise two mounts (or two apps) sharing one Redis
  // instance would resolve each other's relative keys against the wrong prefix.
  const channel = `${STORAGE_CHANNEL}:${baseOpts.base ?? ''}`

  const unsubscribe = pubsub.subscribe(channel, (message) => {
    try {
      const { event, key, origin } = JSON.parse(message) as { event: string, key: string, origin: string }
      if (origin === instanceId) return
      for (const cb of listeners) cb(event as 'update' | 'remove', key)
    }
    catch (e) {
      logError(logger, 'failed to parse pub/sub message', e)
    }
  })

  return {
    ...base,

    async setItem(key, value, setOpts) {
      await base.setItem!(key, value, setOpts)
      await pubsub.publish(channel, { event: 'update', key, origin: instanceId })
    },

    async removeItem(key, removeOpts) {
      await base.removeItem!(key, removeOpts)
      await pubsub.publish(channel, { event: 'remove', key, origin: instanceId })
    },

    watch(callback) {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    },

    async dispose() {
      unsubscribe()
      listeners.clear()
      if (ownsPubSub) {
        await pubsub.dispose()
      }
      await base.dispose?.()
    },
  }
}
