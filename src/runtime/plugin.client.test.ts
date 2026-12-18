import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Server } from 'socket.io'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'socket.io-client'

let hookHandlers: Array<(ctx: { auth: Record<string, unknown>, query: Record<string, string> }) => void | Promise<void>>
let mockSocketUrl: string
let loggerErrorSpy: ReturnType<typeof vi.fn>
let unauthorized = vi.fn<(ctx: unknown) => void>()

vi.mock('#app', () => ({
  defineNuxtPlugin: (factory: (nuxtApp: unknown) => unknown) => factory,
  useRuntimeConfig: () => ({
    public: {
      nuxtRealtime: {
        socketUrl: mockSocketUrl,
        socketPath: undefined,
        cleanup: false,
        logging: { level: 'silent' },
      },
    },
  }),
}))

vi.mock('./composables/useRealtimeLogger', () => ({
  useRealtimeLogger: () => ({
    debug: vi.fn(),
    error: loggerErrorSpy,
  }),
}))

describe('plugin.client - auth passthrough', () => {
  let io: Server
  let httpServer: ReturnType<typeof createServer>
  let capturedAuth: Record<string, unknown> | undefined
  let capturedQuery: Record<string, unknown> | undefined

  beforeEach(async () => {
    vi.resetModules()
    hookHandlers = []
    unauthorized = vi.fn<(ctx: unknown) => void>()
    capturedAuth = undefined
    capturedQuery = undefined
    loggerErrorSpy = vi.fn()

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
    io.close()
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  async function loadPlugin(beforeAppCreated?: () => void): Promise<Socket> {
    const { default: pluginFactory } = await import('./plugin.client')
    const appCreated: Array<() => void> = []
    const nuxtApp = {
      hook: (name: string, fn: () => void) => {
        if (name === 'app:created') appCreated.push(fn)
      },
      hooks: {
        callHook: vi.fn(async (name: string, ctx: unknown) => {
          if (name === 'nuxt-realtime:auth') {
            for (const handler of hookHandlers) {
              await handler(ctx as { auth: Record<string, unknown>, query: Record<string, string> })
            }
          }
          if (name === 'nuxt-realtime:unauthorized') unauthorized(ctx)
        }),
      },
    }
    const result = (pluginFactory as unknown as (app: unknown) => { provide: { realtimeSocket: Socket } })(nuxtApp)
    beforeAppCreated?.()
    appCreated.forEach(fn => fn())
    return result.provide.realtimeSocket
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

  it('runs the first auth after app plugins registered their hooks', async () => {
    const socket = await loadPlugin(() => hookHandlers.push((ctx) => {
      ctx.auth.token = 'late-plugin'
    }))
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toMatchObject({ token: 'late-plugin' })
    socket.close()
  })

  it('refreshes the handshake query before a reconnect attempt', async () => {
    let n = 0
    hookHandlers.push((ctx) => {
      ctx.query.token = `t${++n}`
    })
    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))
    expect(capturedQuery).toMatchObject({ token: 't1' })

    // A transport drop, not a server kick, so the client reconnects on its own.
    for (const s of io.sockets.sockets.values()) s.conn.close()
    await new Promise<void>(resolve => socket.once('connect', resolve))
    expect(capturedQuery).toMatchObject({ token: 't2' })
    socket.close()
  })

  it('does not open a transport when disconnected while the auth hook is pending', async () => {
    let release!: () => void
    hookHandlers.push(() => new Promise<void>(resolve => (release = resolve)))
    const opened = vi.fn()
    io.engine.on('connection', opened)

    const socket = await loadPlugin()
    socket.disconnect()
    release()
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(opened).not.toHaveBeenCalled()
  })

  it('logs and still connects with a default connectionId when the auth hook throws', async () => {
    hookHandlers.push(() => {
      throw new Error('boom')
    })

    const socket = await loadPlugin()
    await new Promise<void>(resolve => socket.on('connect', resolve))

    expect(capturedAuth).toEqual({ connectionId: expect.any(String) })
    expect(loggerErrorSpy).toHaveBeenCalledWith('nuxt-realtime:auth hook failed:', expect.any(Error))

    socket.close()
  })

  it('stores the secret the server issues and presents it on the next connection', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    })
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
    vi.unstubAllGlobals()
  })

  describe('a refused connection', () => {
    const refuse = () => {
      (io.engine as unknown as { opts: { allowRequest: (req: unknown, fn: (err: string, ok: boolean) => void) => void } })
        .opts.allowRequest = (_req, fn) => fn('Unauthorized', false)
    }

    beforeEach(() => {
      vi.stubGlobal('location', { href: `${mockSocketUrl}/page`, protocol: 'http:', host: new URL(mockSocketUrl).host })
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('stops reconnecting and calls nuxt-realtime:unauthorized when the probe answers 401', async () => {
      refuse()
      const probe = vi.fn(async (_url: URL, _init?: RequestInit) => Response.json({ reason: 'expired' }, { status: 401 }))
      vi.stubGlobal('fetch', probe)
      hookHandlers.push((ctx) => {
        ctx.query.token = 't1'
      })

      const socket = await loadPlugin()
      await vi.waitFor(() => expect(unauthorized).toHaveBeenCalledWith({ reason: 'expired' }))

      expect(socket.active).toBe(false)
      // Same origin, path and query as the handshake, with the cookies.
      expect(String(probe.mock.calls[0]![0])).toBe(`${mockSocketUrl}/socket.io/auth?token=t1`)
      expect(probe.mock.calls[0]![1]).toEqual({ credentials: 'include' })
    })

    it('resolves a protocol-relative socket url against the page', async () => {
      refuse()
      const probe = vi.fn(async (_url: URL) => Response.json({}, { status: 401 }))
      vi.stubGlobal('fetch', probe)
      mockSocketUrl = mockSocketUrl.replace(/^http:/, '')

      await loadPlugin()
      await vi.waitFor(() => expect(unauthorized).toHaveBeenCalled())

      expect(String(probe.mock.calls[0]![0])).toBe(`http:${mockSocketUrl}/socket.io/auth`)
    })

    it('ignores a 401 for an attempt that a newer attempt replaced', async () => {
      refuse()
      let answerFirst!: (response: Response) => void
      const probe = vi.fn()
        .mockReturnValueOnce(new Promise<Response>(resolve => (answerFirst = resolve)))
        .mockResolvedValue(new Response(null, { status: 403 }))
      vi.stubGlobal('fetch', probe)
      let runs = 0
      hookHandlers.push(() => void runs++)

      const socket = await loadPlugin()
      // The next attempt ran its auth hook, perhaps with fresh credentials.
      await vi.waitFor(() => expect(runs).toBe(2), { timeout: 5000 })
      answerFirst(Response.json({}, { status: 401 }))
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(socket.active).toBe(true)
      expect(unauthorized).not.toHaveBeenCalled()
      socket.close()
    })

    it('keeps reconnecting when the probe does not answer 401', async () => {
      refuse()
      // An outage, a refused origin or an older server: the probe fails or answers something else.
      const probe = vi.fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValue(new Response(null, { status: 403 }))
      vi.stubGlobal('fetch', probe)

      const socket = await loadPlugin()
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2), { timeout: 5000 })

      expect(socket.active).toBe(true)
      expect(unauthorized).not.toHaveBeenCalled()
      socket.close()
    })
  })
})
