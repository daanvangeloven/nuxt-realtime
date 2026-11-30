import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Server } from 'socket.io'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'socket.io-client'

let hookHandlers: Array<(ctx: { auth: Record<string, unknown>, query: Record<string, string> }) => void | Promise<void>>
let mockSocketUrl: string
let mockCleanup: false | { heartbeatInterval: number }
let loggerErrorSpy: ReturnType<typeof vi.spyOn>

vi.mock('#app', () => ({
  defineNuxtPlugin: (factory: (nuxtApp: unknown) => unknown) => factory,
  useRuntimeConfig: () => ({
    public: {
      nuxtRealtime: {
        socketUrl: mockSocketUrl,
        socketPath: undefined,
        cleanup: mockCleanup,
        logging: { level: 'silent' },
      },
    },
  }),
}))

function stubSessionStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  })
  return store
}

describe('plugin.client - auth passthrough', () => {
  let io: Server
  let httpServer: ReturnType<typeof createServer>
  let capturedAuth: Record<string, unknown> | undefined
  let capturedQuery: Record<string, unknown> | undefined

  beforeEach(async () => {
    vi.resetModules()
    hookHandlers = []
    capturedAuth = undefined
    capturedQuery = undefined
    mockCleanup = false

    httpServer = createServer()
    io = new Server(httpServer)
    io.use((socket, next) => {
      capturedAuth = socket.handshake.auth as Record<string, unknown>
      capturedQuery = socket.handshake.query as Record<string, unknown>
      next()
    })
    io.on('connection', () => {})

    const port = await new Promise<number>(resolve => httpServer.listen(0, () => {
      resolve((httpServer.address() as AddressInfo).port)
    }))
    mockSocketUrl = `http://localhost:${port}`
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    io.close()
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  async function loadPlugin(): Promise<Socket> {
    return (await loadPluginResult()).provide.realtimeSocket
  }

  async function loadPluginResult() {
    const { default: pluginFactory } = await import('./plugin.client')
    const { useRealtimeLogger } = await import('./composables/useRealtimeLogger')
    loggerErrorSpy = vi.spyOn(useRealtimeLogger(), 'error')
    const nuxtApp = {
      hooks: {
        callHook: vi.fn(async (name: string, ctx: unknown) => {
          if (name === 'nuxt-realtime:auth') {
            for (const handler of hookHandlers) {
              await handler(ctx as { auth: Record<string, unknown>, query: Record<string, string> })
            }
          }
        }),
      },
    }
    return (pluginFactory as unknown as (app: unknown) => { provide: { realtimeSocket: Socket, realtimeConnectionId: { value: string } } })(nuxtApp)
  }

  it('connects with a default connectionId when no hook is registered', async () => {
    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toEqual({ connectionId: expect.any(String) })

    socket.close()
  })

  it('forwards auth data set by a registered nuxt-realtime:auth hook, alongside the default connectionId', async () => {
    hookHandlers.push((ctx) => {
      ctx.auth.token = 'test-token'
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toEqual({ token: 'test-token', connectionId: expect.any(String) })

    socket.close()
  })

  it('lets a registered nuxt-realtime:auth hook override the default connectionId', async () => {
    hookHandlers.push((ctx) => {
      ctx.auth.connectionId = 'custom-connection-id'
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toEqual({ connectionId: 'custom-connection-id' })

    socket.close()
  })

  it('sends ctx.query as the handshake query on the first connection', async () => {
    hookHandlers.push((ctx) => {
      ctx.query.token = 'abc'
    })
    let engineQuery: Record<string, unknown> | undefined
    io.engine.on('connection', (raw: { request: { _query: Record<string, unknown> } }) => {
      engineQuery = raw.request._query
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(engineQuery).toMatchObject({ token: 'abc' })
    expect(capturedQuery).toMatchObject({ token: 'abc' })

    socket.close()
  })

  it('logs and still connects with a default connectionId when the auth hook throws', async () => {
    hookHandlers.push(() => {
      throw new Error('boom')
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toEqual({ connectionId: expect.any(String) })
    expect(loggerErrorSpy).toHaveBeenCalledWith('nuxt-realtime:auth hook failed:', expect.objectContaining({ message: 'boom' }))

    socket.close()
  })

  it('stores the secret the server issues and presents it on the next connection', async () => {
    const store = stubSessionStorage()
    io.on('connection', (serverSocket) => {
      const { connectionId } = serverSocket.handshake.auth as { connectionId: string }
      serverSocket.emit('connection:identity', { connectionId, secret: 's3cret' })
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))
    expect(capturedAuth).not.toHaveProperty('connectionSecret')
    await vi.waitFor(() => expect(store.get('nuxt-realtime:connectionSecret')).toMatch(/:s3cret$/))

    socket.disconnect().connect()
    await new Promise<void>(resolve => socket.once('connect', resolve))
    expect(capturedAuth).toEqual({ connectionId: expect.any(String), connectionSecret: 's3cret' })

    socket.close()
  })

  it('does not send a stored secret that was issued for a different connectionId', async () => {
    stubSessionStorage({
      'nuxt-realtime:connectionId': 'mine',
      'nuxt-realtime:connectionSecret': 'someone-else:their-secret',
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toEqual({ connectionId: 'mine' })
    socket.close()
  })

  it('presents the stored secret for the connectionId a hook substituted', async () => {
    stubSessionStorage({ 'nuxt-realtime:connectionSecret': 'custom-id:the-secret' })
    hookHandlers.push((ctx) => {
      ctx.auth.connectionId = 'custom-id'
    })

    const { provide } = await loadPluginResult()
    await new Promise<void>(resolve => provide.realtimeSocket.on('connect', resolve))

    expect(capturedAuth).toEqual({ connectionId: 'custom-id', connectionSecret: 'the-secret' })
    expect(provide.realtimeConnectionId.value).toBe('custom-id')
    provide.realtimeSocket.close()
  })

  it('runs the auth hook again and sends its fresh query on later reconnects', async () => {
    let runs = 0
    hookHandlers.push((ctx) => {
      ctx.query.run = String(++runs)
    })
    const engineQueries: string[] = []
    io.engine.on('connection', (raw: { request: { _query: Record<string, string> } }) => {
      engineQueries.push(raw.request._query.run!)
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))
    for (let i = 0; i < 2; i++) {
      const back = new Promise<void>(resolve => socket.once('disconnect', () => socket.once('connect', () => resolve())))
      socket.io.engine.close()
      await back
    }

    // The query is applied one attempt late (see plugin.client.ts), so the third connection carries run 2.
    expect(engineQueries).toEqual(['1', '1', '2'])
    expect(runs).toBe(3)
    socket.close()
  })

  describe('heartbeat', () => {
    const countHeartbeats = () => {
      const counter = { count: 0 }
      io.on('connection', (serverSocket) => {
        serverSocket.on('storage:heartbeat', () => counter.count++)
      })
      return counter
    }

    it('sends heartbeats while connected, stops on disconnect and resumes on reconnect', async () => {
      mockCleanup = { heartbeatInterval: 20 }
      const beats = countHeartbeats()

      const socket = await loadPlugin()
      await vi.waitFor(() => expect(beats.count).toBeGreaterThanOrEqual(2))

      socket.disconnect()
      await new Promise(resolve => setTimeout(resolve, 50)) // let in-flight beats land
      const stopped = beats.count
      // Proving silence takes waiting for several intervals. Emits made while disconnected are
      // buffered rather than sent, so a heartbeat that kept running would show up there.
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(socket.sendBuffer).toHaveLength(0)
      expect(beats.count).toBe(stopped)

      socket.connect()
      await vi.waitFor(() => expect(beats.count).toBeGreaterThan(stopped))
      socket.close()
    })

    it('sends no heartbeats when cleanup is disabled', async () => {
      const beats = countHeartbeats()

      const socket = await loadPlugin()
      await new Promise<void>(resolve => socket.on('connect', resolve))
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(beats.count).toBe(0)
      socket.close()
    })
  })
})
