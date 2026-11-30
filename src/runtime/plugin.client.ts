import { defineNuxtPlugin, useRuntimeConfig } from '#app'
import { io } from 'socket.io-client'
import { ref, type Ref } from 'vue'
import type { RealtimeSocket } from './types'
import { useRealtimeLogger } from './composables/useRealtimeLogger'

const CONNECTION_ID_STORAGE_KEY = 'nuxt-realtime:connectionId'
const CONNECTION_SECRET_STORAGE_KEY = 'nuxt-realtime:connectionSecret'

function generateId(): string {
  try {
    return crypto.randomUUID() // Throws on non https connection
  }
  catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

// A stable id that survives reconnects
function getOrCreateConnectionId(): string {
  try {
    const existing = sessionStorage.getItem(CONNECTION_ID_STORAGE_KEY)
    if (existing) return existing
    const generated = generateId()
    sessionStorage.setItem(CONNECTION_ID_STORAGE_KEY, generated)
    return generated
  }
  catch {
    // fall back to an id that's stable for this page load only if sessionStorage is unavailable.
    return generateId()
  }
}

// The server issues a secret per connectionId and requires it to reclaim that id after a
// disconnect, since the id itself is visible to other clients. Stored as `id:secret` so a secret
// is never sent for a different id than the one it was issued for.
function readConnectionSecret(connectionId: string): string | undefined {
  try {
    const stored = sessionStorage.getItem(CONNECTION_SECRET_STORAGE_KEY)
    const separator = stored?.indexOf(':') ?? -1
    if (stored && separator > 0 && stored.slice(0, separator) === connectionId) return stored.slice(separator + 1)
  }
  catch {
    // sessionStorage unavailable: reconnects just can't reclaim, they get a fresh identity
  }
  return undefined
}

function storeConnectionSecret(connectionId: string, secret: string): void {
  try {
    // Per-tab reclaim token, verified server-side. Under XSS the live socket is already usable, so storing it adds no exposure.
    // codeql[js/clear-text-storage-of-sensitive-data]
    sessionStorage.setItem(CONNECTION_SECRET_STORAGE_KEY, `${connectionId}:${secret}`)
  }
  catch {
    // see readConnectionSecret
  }
}

export default defineNuxtPlugin<{ realtimeSocket: RealtimeSocket, realtimeConnectionId: Ref<string> }>((nuxtApp) => {
  const config = useRuntimeConfig()
  const { socketUrl, socketPath, cleanup } = config.public.nuxtRealtime satisfies {
    socketUrl: string | undefined
    socketPath: string | undefined
    cleanup: { heartbeatInterval: number } | false
    logging: { level: string | undefined, format: string }
  }

  const logger = useRealtimeLogger()
  const connectionId = ref(getOrCreateConnectionId())

  // The hook runs before every attempt. `auth` is only read by Socket.IO at CONNECT time, after
  // the transport opened, so the server's pre-handshake `nuxt-realtime:authenticate` hook can
  // only see `query` (the Engine.IO handshake query).
  async function runAuthHook() {
    const ctx = { auth: { connectionId: connectionId.value } as Record<string, unknown>, query: {} as Record<string, string> }
    try {
      await nuxtApp.hooks.callHook('nuxt-realtime:auth', ctx)
    }
    catch (error) {
      logger.error('nuxt-realtime:auth hook failed:', error)
    }
    if (typeof ctx.auth.connectionId === 'string') {
      connectionId.value = ctx.auth.connectionId
    }
    return ctx
  }

  let firstRun: Awaited<ReturnType<typeof runAuthHook>> | undefined

  // Defaults to window.location.host if no socket url is provided
  const socket: RealtimeSocket = io(socketUrl, {
    path: socketPath || '/socket.io',
    // Connected below, once the hook has supplied the handshake query.
    autoConnect: false,
    // Re-invoked by socket.io-client on every (re)connection attempt, so a
    // registered `nuxt-realtime:auth` hook can supply a fresh/refreshed token
    // each time rather than one baked in at initial connect.
    auth: async (cb) => {
      const ctx = firstRun ?? await runAuthHook()
      firstRun = undefined
      // ponytail: reconnects read the query this hook run just stored, i.e. it is applied one
      // attempt late. A token that expired in between is refused once, then the retry succeeds.
      socket.io.opts.query = ctx.query
      const connectionSecret = typeof ctx.auth.connectionId === 'string' ? readConnectionSecret(ctx.auth.connectionId) : undefined
      cb(connectionSecret ? { ...ctx.auth, connectionSecret } : ctx.auth)
    },
  })

  runAuthHook().then((ctx) => {
    firstRun = ctx
    socket.io.opts.query = ctx.query
    socket.connect()
  })

  socket.on('connection:identity', ({ connectionId: id, secret }) => {
    storeConnectionSecret(id, secret)
  })

  socket.on('connect', () => {
    logger.debug('Connected to realtime server')
  })

  if (cleanup) {
    let heartbeatInterval: ReturnType<typeof setInterval> | null = null

    const startHeartbeat = () => {
      if (heartbeatInterval !== null) return
      heartbeatInterval = setInterval(() => {
        socket.emit('storage:heartbeat')
      }, cleanup.heartbeatInterval)
    }

    const stopHeartbeat = () => {
      if (heartbeatInterval !== null) {
        clearInterval(heartbeatInterval)
        heartbeatInterval = null
      }
    }

    socket.on('connect', startHeartbeat)
    socket.on('disconnect', stopHeartbeat)

    if (socket.connected) {
      startHeartbeat()
    }
  }

  return {
    provide: {
      realtimeSocket: socket,
      realtimeConnectionId: connectionId,
    },
  }
})
