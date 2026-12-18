import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createApp, toNodeListener, eventHandler, getCookie, getSession, useSession, type H3Event } from 'h3'
import { Server as Engine } from 'engine.io'
import { Server } from 'socket.io'
import { io as connect } from 'socket.io-client'
import WebSocket from 'ws'
// Aliased in vitest.config.ts to the crossws Nitro resolves (the root one is a newer major).
// @ts-expect-error resolved by the vitest alias only
import wsAdapter from 'nitro-crossws/adapters/node'
import { createTransport, type AuthenticateContext } from './transport'
import { isOriginAllowed } from './guards'

const PASSWORD = 'a-session-password-of-at-least-32-chars!'

type Hook = (ctx: AuthenticateContext) => void | Promise<void>

let cleanup: Array<() => void> = []

async function start(opts: { authRequired?: boolean } = {}) {
  const hooks: Hook[] = []
  const calls: Array<{ transport: string }> = []
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const transport = createTransport({
    checkOrigin: (req, fn) => fn(null, isOriginAllowed(req, undefined)),
    runAuthHook: async (ctx) => {
      calls.push({ transport: ctx.transport })
      for (const hook of hooks) await hook(ctx)
    },
    authRequired: opts.authRequired ?? false,
    logger,
  })
  const engine = new Engine({ allowRequest: transport.allowRequest })
  const io = new Server()
  const seen: Array<{ transport: string, user: unknown }> = []
  io.use((socket, next) => {
    socket.data.user = transport.userFor(socket.request)
    next()
  })
  io.on('connection', socket => seen.push({ transport: socket.conn.transport.name, user: socket.data.user }))
  io.bind(engine)

  const app = createApp()
  app.use('/login', eventHandler(async (event) => {
    const session = await useSession(event, { password: PASSWORD })
    await session.update({ user: 'alice' })
    return 'ok'
  }))
  // createApp matches by prefix (Nitro's router does not), so the probe goes first.
  app.use('/socket.io/auth', transport.createAuthProbe())
  app.use('/socket.io/', transport.createHandler(engine))
  const server = http.createServer(toNodeListener(app))
  server.on('upgrade', wsAdapter(app.websocket).handleUpgrade)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  cleanup.push(() => {
    io.close()
    engine.close()
    server.closeAllConnections()
    server.close()
  })

  async function sessionCookie() {
    const res = await fetch(`${url}/login`)
    return res.headers.get('set-cookie')!.split(';')[0]!
  }

  function attempt(transports: string[], headers: Record<string, string> = {}) {
    return new Promise<string>((resolve) => {
      const c = connect(url, { transports, extraHeaders: headers, reconnection: false, timeout: 1500 })
      c.on('connect', async () => {
        if (transports.length > 1 && c.io.engine.transport.name !== 'websocket') await new Promise<void>(r => c.io.engine.once('upgrade', () => r()))
        resolve(`connected:${c.io.engine.transport.name}`)
        c.close()
      })
      c.on('connect_error', (e) => {
        resolve(`error:${e.message}`)
        c.close()
      })
    })
  }

  /** Raw WebSocket handshake: resolves with the HTTP status, or 101 when it opened. */
  function rawUpgrade(headers: Record<string, string> = {}) {
    return new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${url.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`, { headers })
      ws.on('open', () => {
        resolve(101)
        ws.close()
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode!))
      ws.on('error', reject)
    })
  }

  return { hooks, calls, seen, url, logger, sessionCookie, attempt, rawUpgrade }
}

afterEach(() => {
  cleanup.forEach(fn => fn())
  cleanup = []
})

describe('transport authentication', () => {
  it('auth required, no user: WebSocket gets 401 and no 101, polling gets 403 and no sid', async () => {
    const t = await start({ authRequired: true })
    expect(await t.rawUpgrade()).toBe(401)

    const res = await fetch(`${t.url}/socket.io/?EIO=4&transport=polling`)
    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('sid')
    expect(t.seen).toEqual([])
  })

  it('auth required, hook sets user: both transports connect with socket.data.user, also after upgrade', async () => {
    const t = await start({ authRequired: true })
    t.hooks.push((ctx) => {
      if (getCookie(ctx.event, 'who') === 'bob') ctx.user = { id: 'bob' }
    })
    const headers = { cookie: 'who=bob' }

    expect(await t.attempt(['polling'], headers)).toBe('connected:polling')
    expect(await t.attempt(['websocket'], headers)).toBe('connected:websocket')
    const before = t.calls.length
    expect(await t.attempt(['polling', 'websocket'], headers)).toBe('connected:websocket')

    await vi.waitFor(() => expect(t.seen).toHaveLength(3))
    expect(t.seen.map(s => s.user)).toEqual([{ id: 'bob' }, { id: 'bob' }, { id: 'bob' }])
    // The upgrade went through the hook as well as the handshake.
    expect(t.calls.slice(before).map(c => c.transport)).toEqual(['polling', 'websocket'])
  })

  it('reject() refuses even with auth off, and a throwing hook refuses', async () => {
    const t = await start()
    expect(await t.attempt(['websocket'])).toBe('connected:websocket')

    t.hooks.push(ctx => ctx.reject('banned'))
    expect(await t.rawUpgrade()).toBe(401)
    expect((await fetch(`${t.url}/socket.io/?EIO=4&transport=polling`)).status).toBe(403)

    t.hooks.length = 0
    t.hooks.push(() => {
      throw new Error('boom')
    })
    expect(await t.rawUpgrade()).toBe(503)
    expect((await fetch(`${t.url}/socket.io/?EIO=4&transport=polling`)).status).toBe(403)
    expect(t.logger.error).toHaveBeenCalled()
  })

  it('reject() is sticky across hooks', async () => {
    const t = await start()
    t.hooks.push(ctx => ctx.reject('no'), (ctx) => {
      ctx.user = 'x'
    })
    expect(await t.rawUpgrade()).toBe(401)
  })

  it('auth off and a user set: the user still reaches socket.data.user', async () => {
    const t = await start()
    t.hooks.push((ctx) => {
      ctx.user = 'u'
    })
    await t.attempt(['polling'])
    await t.attempt(['websocket'])
    await vi.waitFor(() => expect(t.seen.map(s => s.user)).toEqual(['u', 'u']))
  })

  it('a bad origin gets 403 and no 101 on WebSocket, 403 on polling', async () => {
    const t = await start()
    const headers = { origin: 'https://evil.test' }
    expect(await t.rawUpgrade(headers)).toBe(403)
    const res = await fetch(`${t.url}/socket.io/?EIO=4&transport=polling`, { headers })
    expect(res.status).toBe(403)
    expect(t.calls).toEqual([])
  })

  it('logs a refused credential at info and a refused origin at warn', async () => {
    const t = await start({ authRequired: true })
    await t.rawUpgrade()
    await fetch(`${t.url}/socket.io/?EIO=4&transport=polling`)
    expect(t.logger.info.mock.calls).toEqual([['Rejected WebSocket upgrade: Unauthorized'], ['Rejected polling handshake: Unauthorized']])
    expect(t.logger.warn).not.toHaveBeenCalled()

    await t.rawUpgrade({ origin: 'https://evil.test' })
    expect(t.logger.warn).toHaveBeenCalledOnce()
  })

  describe('auth probe', () => {
    it('answers what the handshake would: 401 with the reason, 204 for a user', async () => {
      const t = await start({ authRequired: true })
      t.hooks.push((ctx) => {
        if (getCookie(ctx.event, 'who') === 'bob') ctx.user = { id: 'bob' }
      })

      const refused = await fetch(`${t.url}/socket.io/auth`)
      expect(refused.status).toBe(401)
      expect(await refused.json()).toEqual({ reason: 'Unauthorized' })

      expect((await fetch(`${t.url}/socket.io/auth`, { headers: { cookie: 'who=bob' } })).status).toBe(204)
      // The probe itself is not a rejected connection.
      expect(t.logger.info).not.toHaveBeenCalled()
      expect(t.seen).toEqual([])
    })

    it('answers 503 when the hook throws, so the client keeps retrying', async () => {
      const t = await start({ authRequired: true })
      t.hooks.push(() => {
        throw new Error('session store down')
      })

      expect((await fetch(`${t.url}/socket.io/auth`)).status).toBe(503)
    })

    it('passes the reason of reject() and the handshake query to the hook', async () => {
      const t = await start()
      t.hooks.push((ctx) => {
        if (new URL(ctx.req.url!, t.url).searchParams.get('token') !== 'good') ctx.reject('Bad token')
      })

      expect(await (await fetch(`${t.url}/socket.io/auth?token=bad`)).json()).toEqual({ reason: 'Bad token' })
      expect((await fetch(`${t.url}/socket.io/auth?token=good`)).status).toBe(204)
    })

    it('lets an allowed origin read the answer, and a refused origin not', async () => {
      const t = await start({ authRequired: true })

      const allowed = await fetch(`${t.url}/socket.io/auth`, { headers: { origin: t.url } })
      expect(allowed.status).toBe(401)
      expect(allowed.headers.get('access-control-allow-origin')).toBe(t.url)
      expect(allowed.headers.get('access-control-allow-credentials')).toBe('true')

      const refused = await fetch(`${t.url}/socket.io/auth`, { headers: { origin: 'https://evil.test' } })
      expect(refused.status).toBe(403)
      expect(refused.headers.get('access-control-allow-origin')).toBeNull()
      expect(t.calls).toHaveLength(1)
    })
  })

  describe('ctx.event with h3 1.x helpers', () => {
    const read = async (event: H3Event) => {
      const session = await getSession<{ user?: string }>(event, { password: PASSWORD })
      return session.data.user
    }

    it.each(['polling', 'websocket'])('getCookie and getSession/useSession read the request cookies over %s', async (transportName) => {
      const t = await start({ authRequired: true })
      const sessions: Array<string | undefined> = []
      t.hooks.push(async (ctx) => {
        const user = await read(ctx.event)
        sessions.push(user)
        // useSession too (same sealed cookie)
        const viaUse = await useSession<{ user?: string }>(ctx.event, { password: PASSWORD })
        if (user && viaUse.data.user === user && getCookie(ctx.event, 'plain') === 'p') ctx.user = user
      })
      const cookie = `${await t.sessionCookie()}; plain=p`

      expect(await t.attempt([transportName], { cookie })).toBe(`connected:${transportName}`)
      await vi.waitFor(() => expect(t.seen).toHaveLength(1))
      expect(t.seen[0]!.user).toBe('alice')

      // Without a session the hook gets an empty one (and getSession writes its cookie to the
      // throwaway response) instead of throwing, so the connection is simply refused.
      sessions.length = 0
      expect(await t.attempt([transportName])).toMatch(/^error:/)
      expect(sessions).toEqual([undefined])
      expect(t.logger.error).not.toHaveBeenCalled()
    })
  })
})
