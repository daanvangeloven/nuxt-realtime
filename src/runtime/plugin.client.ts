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

  // `auth` is only sent after the transport opened; the server's authenticate hook sees `query`.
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

  let authCtx: ReturnType<typeof runAuthHook>
  // Counts connection attempts, so a probe can tell whether a newer attempt started while it ran.
  let attempts = 0

  // Defaults to window.location.host if no socket url is provided
  const socket: RealtimeSocket = io(socketUrl, {
    path: socketPath || '/socket.io',
    // Connected below, once the hook has supplied the handshake query.
    autoConnect: false,
    auth: async (cb) => {
      const ctx = await authCtx
      const connectionSecret = typeof ctx.auth.connectionId === 'string' ? readConnectionSecret(ctx.auth.connectionId) : undefined
      cb(connectionSecret ? { ...ctx.auth, connectionSecret } : ctx.auth)
    },
  })

  // Every attempt, first or reconnect, runs the auth hook before Engine.IO opens and reads
  // `opts.query`. The Manager keeps its own backoff and reconnect events.
  const open = socket.io.open.bind(socket.io)
  socket.io.open = socket.io.connect = (fn?: (err?: Error) => void) => {
    attempts++
    authCtx = runAuthHook()
    authCtx.then((ctx) => {
      socket.io.opts.query = ctx.query
      // socket.disconnect() during the hook: don't open a transport nobody listens on.
      if (socket.active) open(fn)
    })
    return socket.io
  }

  // After every plugin ran, so hooks registered by app plugins see the first connect too.
  nuxtApp.hook('app:created', () => {
    socket.connect()
  })

  // A browser hides the status of a refused WebSocket handshake, so Socket.IO retries a 401 forever, as if
  // the server were down. Ask the server why; only a definite 401 stops the retries.
  socket.on('connect_error', async () => {
    // Not active: a Socket.IO middleware refused the connection, and the client already gave up.
    if (!socket.active) return
    const attempt = attempts
    const { query } = await authCtx
    // Resolved against the page, like Socket.IO does, so a protocol-relative `//host` works too.
    const server = new URL(socketUrl || '', location.href)
    server.protocol = server.protocol.replace(/^ws/, 'http')
    // Must match the server's probe route in socketio.ts.
    const probe = new URL(`${(socketPath || '/socket.io').replace(/\/$/, '')}/auth`, server)
    for (const [name, value] of Object.entries(query)) probe.searchParams.set(name, value)
    const response = await fetch(probe, { credentials: 'include' }).catch(() => undefined)
    // Closed, or a newer attempt (perhaps with fresh credentials) started while the probe ran: not ours to stop.
    if (response?.status !== 401 || !socket.active || attempt !== attempts) return

    socket.disconnect()
    const { reason } = await response.json().catch(() => ({})) as { reason?: string }
    logger.debug('Realtime connection refused, not retrying:', reason)
    try {
      await nuxtApp.hooks.callHook('nuxt-realtime:unauthorized', { reason })
    }
    catch (error) {
      logger.error('nuxt-realtime:unauthorized hook failed:', error)
    }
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
