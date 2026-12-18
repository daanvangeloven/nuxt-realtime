import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createStorage, prefixStorage, type Storage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => unknown

const EVENTS = [
  'storage:get', 'storage:set', 'storage:subscribe', 'storage:unsubscribe', 'storage:heartbeat',
  'lock:claim', 'lock:release', 'lock:subscribe', 'lock:unsubscribe', 'lock:subscribeRoom',
  'lock:unsubscribeRoom', 'lock:forceRelease', 'presence:join', 'presence:leave',
  'presence:subscribeRoom', 'room:join', 'room:leave', 'event:subscribe', 'event:unsubscribe',
  'event:publish',
]

describe('socketio plugin hardening', () => {
  let client: Storage
  let internal: Storage
  let hooks: Record<string, Handler[]>
  let limits: Record<string, number> | undefined
  let connectionHandler: (socket: unknown) => void
  let engineOptions: { allowRequest: (req: unknown, fn: (err: unknown, ok: boolean) => void) => void }
  let routeHandler: { websocket: { upgrade: (request: unknown) => Promise<Response | undefined> } }
  let rooms: Set<string>
  let toEmit: ReturnType<typeof vi.fn>
  let handlers: Record<string, Handler>
  let socket: Record<string, unknown>
  let serverOptions: Record<string, unknown> | undefined
  let auth: string | undefined

  async function boot() {
    vi.resetModules()
    const root = createStorage({ driver: memoryDriver() })
    root.mount('nuxt-realtime', memoryDriver())
    root.mount('_nuxt-realtime', memoryDriver())
    client = prefixStorage(root, 'nuxt-realtime')
    internal = prefixStorage(root, '_nuxt-realtime')

    vi.doMock('engine.io', () => ({
      Server: vi.fn(function (opts: typeof engineOptions) {
        engineOptions = opts
      }),
    }))
    vi.doMock('socket.io', () => {
      const IoServer = vi.fn()
      IoServer.prototype.bind = vi.fn()
      IoServer.prototype.use = vi.fn()
      IoServer.prototype.on = vi.fn((event: string, cb: (s: unknown) => void) => {
        if (event === 'connection') connectionHandler = cb
      })
      IoServer.prototype.sockets = { adapter: { rooms: { has: vi.fn().mockReturnValue(false) } } }
      IoServer.prototype.to = vi.fn(() => ({ emit: vi.fn() }))
      return { Server: IoServer }
    })
    vi.doMock('h3', () => ({ defineEventHandler: (h: unknown) => h, getQuery: vi.fn(), createError: vi.fn(), createEvent: vi.fn(() => ({})) }))
    vi.doMock('../utils/logger', () => ({
      createRealtimeLogger: () => ({ debug: vi.fn(), error: vi.fn(), warn: vi.fn() }),
    }))
    vi.doMock('nitropack/runtime', () => ({
      defineNitroPlugin: (factory: unknown) => factory,
      useRuntimeConfig: () => ({
        public: { nuxtRealtime: { cleanup: false, logging: { level: null, format: 'text' }, devtoolsEnabled: false } },
        nuxtRealtime: { lock: { staleGraceMs: 50 }, limits, auth, socketio: { serverOptions } },
      }),
      useStorage: (base?: string) => (base === '_nuxt-realtime' ? internal : client),
    }))

    const { default: pluginFactory } = await import('./socketio')
    await (pluginFactory as unknown as (app: unknown) => Promise<void>)({
      hooks: {
        hook: (name: string, cb: Handler) => {
          (hooks[name] ??= []).push(cb)
        },
        callHook: async (name: string, ...args: unknown[]) => {
          for (const cb of hooks[name] ?? []) await cb(...args)
        },
        callHookWith: (caller: (fns: Handler[], args: unknown[]) => unknown, name: string, ...args: unknown[]) =>
          caller([...(hooks[name] ?? [])], args),
      },
      router: {
        use: (path: string, handler: typeof routeHandler) => {
          // The auth probe is registered on `<path>auth`.
          if (path.endsWith('/')) routeHandler = handler
        },
      },
    })

    handlers = {}
    rooms = new Set(['socket-a'])
    toEmit = vi.fn()
    socket = {
      id: 'socket-a',
      handshake: { auth: {} },
      data: auth === 'required' ? { user: { id: 'u1' } } : {},
      disconnect: vi.fn(),
      rooms,
      emit: vi.fn(),
      join: vi.fn((r: string) => rooms.add(r)),
      leave: vi.fn((r: string) => rooms.delete(r)),
      to: vi.fn(() => ({ emit: toEmit })),
      on: vi.fn((event: string, handler: Handler) => {
        handlers[event] = handler
      }),
    }
    connectionHandler(socket)
  }

  beforeEach(async () => {
    hooks = {}
    limits = undefined
    serverOptions = undefined
    auth = undefined
    await boot()
  })

  afterEach(() => {
    vi.resetModules()
  })

  describe('malformed requests never reject', () => {
    it.each(EVENTS)('%s survives a null/primitive payload and a non-function ack', async (event) => {
      for (const payload of [null, undefined, 42, 'x', true, [], {}]) {
        await expect(Promise.resolve(handlers[event]!(payload, 'not-a-function'))).resolves.not.toThrow()
        await expect(Promise.resolve(handlers[event]!(payload))).resolves.not.toThrow()
      }
    })
  })

  describe('reserved keys are judged after unstorage normalization', () => {
    it.each(['/_lock:victim', '//_lock:victim', ':_conn:victim', '\\_lease:victim', '/_internal:_lock:victim', '?x', '/'])(
      'storage:set rejects %p and writes nothing',
      async (key) => {
        const callback = vi.fn()
        await handlers['storage:set']!({ key, value: 'pwned' }, callback)

        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }))
        expect(await client.getKeys()).toEqual([])
        expect(await internal.getKeys()).toEqual([])
      },
    )

    it.each(['/_lock:victim', ':_conn:victim', '/_internal:_lock:victim'])('storage:get and subscribe reject %p', async (key) => {
      const callback = vi.fn()
      await handlers['storage:get']!(key, callback)
      expect(callback).toHaveBeenCalledWith(null)

      await handlers['storage:subscribe']!(key)
      expect(socket.join).not.toHaveBeenCalled()
    })

    it('stores an ordinary key under its normalized form', async () => {
      const callback = vi.fn()
      await handlers['storage:set']!({ key: '/chat/room', value: 'hi' }, callback)

      expect(callback).toHaveBeenCalledWith({ success: true, status: 'ok' })
      expect(await client.getItem('chat:room')).toBe('hi')
    })
  })

  describe('subscribe/publish authorization hooks', () => {
    it('allows by default', async () => {
      await handlers['event:subscribe']!('admin:feed')
      expect(socket.join).toHaveBeenCalledWith('event:admin:feed')
    })

    it('canSubscribe can deny an event channel, including the wildcard', async () => {
      hooks['nuxt-realtime:canSubscribe'] = [(ctx: { kind: string, name: string, allow: boolean }) => {
        ctx.allow = !(ctx.kind === 'event' && ctx.name.startsWith('admin:')) && ctx.name !== '*'
      }]

      await handlers['event:subscribe']!('admin:feed')
      await handlers['event:subscribe']!('*')
      expect(socket.join).not.toHaveBeenCalled()

      await handlers['event:subscribe']!('public:feed')
      expect(socket.join).toHaveBeenCalledWith('event:public:feed')
    })

    it('canSubscribe gates lock:subscribe and hides the owner', async () => {
      await internal.setItem('_lock:doc', { owner: 'someone' })
      hooks['nuxt-realtime:canSubscribe'] = [(ctx: { allow: boolean }) => {
        ctx.allow = false
      }]

      const callback = vi.fn()
      await handlers['lock:subscribe']!('doc', callback)

      expect(socket.join).not.toHaveBeenCalled()
      expect(callback).toHaveBeenCalledWith({ key: 'doc', owner: null, ownerInfo: null })
    })

    it('fails closed when a canSubscribe or canPublish hook throws', async () => {
      hooks['nuxt-realtime:canSubscribe'] = [() => {
        throw new Error('boom')
      }]
      hooks['nuxt-realtime:canPublish'] = [() => {
        throw new Error('boom')
      }]

      await handlers['event:subscribe']!('x')
      expect(socket.join).not.toHaveBeenCalled()

      const callback = vi.fn()
      await handlers['event:publish']!({ channel: 'x', data: 1 }, callback)
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }))
      expect(socket.to).not.toHaveBeenCalled()
    })

    it('canPublish can deny a publish', async () => {
      hooks['nuxt-realtime:canPublish'] = [(ctx: { channel: string, allow: boolean }) => {
        ctx.allow = ctx.channel !== 'locked'
      }]

      const denied = vi.fn()
      await handlers['event:publish']!({ channel: 'locked', data: 1 }, denied)
      expect(denied).toHaveBeenCalledWith({ success: false, error: 'Not allowed to publish to this channel' })
      expect(socket.to).not.toHaveBeenCalled()

      const allowed = vi.fn()
      await handlers['event:publish']!({ channel: 'open', data: 1 }, allowed)
      expect(allowed).toHaveBeenCalledWith({ success: true })
      expect(toEmit).toHaveBeenCalledWith('event:received', { channel: 'open', data: 1 })
    })

    it.each([42, '', 'x'.repeat(257), null])('rejects an invalid event channel %p', async (channel) => {
      await handlers['event:subscribe']!(channel)
      expect(socket.join).not.toHaveBeenCalled()

      const callback = vi.fn()
      await handlers['event:publish']!({ channel, data: 1 }, callback)
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }))
    })
  })

  describe('gate composition', () => {
    const GATES = ['canJoinRoom', 'canSubscribe', 'canPublish', 'canWrite'] as const
    const allowHook = (ctx: { allow?: boolean }) => {
      ctx.allow = true
    }
    const denyHook = (ctx: { deny: (r?: string) => void }) => ctx.deny('nope')
    const run = async () => {
      const set = vi.fn()
      await handlers['storage:set']!({ key: 'k', value: 1 }, set)
      return set.mock.calls[0]![0]
    }

    it.each([[allowHook, denyHook], [denyHook, allowHook]])('one allow and one deny deny, in either registration order', async (a, b) => {
      hooks['nuxt-realtime:canWrite'] = [a, b]
      expect(await run()).toEqual({ success: false, error: expect.any(String) })
      expect(await client.hasItem('k')).toBe(false)
    })

    it('a legacy ctx.allow = false hook cannot be undone by a later ctx.allow = true', async () => {
      hooks['nuxt-realtime:canWrite'] = [(ctx: { allow?: boolean }) => {
        ctx.allow = false
      }, allowHook]
      expect((await run()).success).toBe(false)
    })

    it('gives each hook its own ctx that starts undefined, and propagates the deny reason', async () => {
      const seen: unknown[] = []
      hooks['nuxt-realtime:canWrite'] = [(ctx: { allow?: boolean }) => {
        seen.push(ctx.allow)
        ctx.allow = true
      }, (ctx: { allow?: boolean, deny: (r: string) => void }) => {
        seen.push(ctx.allow)
        ctx.deny('read-only key')
      }]
      expect(await run()).toEqual({ success: false, error: 'read-only key' })
      expect(seen).toEqual([undefined, undefined])
    })

    it('abstaining hooks fall back to the default', async () => {
      hooks['nuxt-realtime:canWrite'] = [() => {}]
      expect((await run()).success).toBe(true)
    })

    it('a hook sees user and socket', async () => {
      const seen = vi.fn()
      socket.data = { user: { id: 'u1' } }
      hooks['nuxt-realtime:canWrite'] = [(ctx: { user: unknown, socket: unknown, key: string }) => seen(ctx.user, ctx.socket, ctx.key)]
      await run()
      expect(seen).toHaveBeenCalledWith({ id: 'u1' }, socket, 'k')
    })

    describe('auth required', () => {
      beforeEach(async () => {
        auth = 'required'
        await boot()
      })

      it('denies every gate when no hook is registered', async () => {
        const set = vi.fn()
        await handlers['storage:set']!({ key: 'k', value: 1 }, set)
        expect(set.mock.calls[0]![0].success).toBe(false)

        const pub = vi.fn()
        await handlers['event:publish']!({ channel: 'c', data: 1 }, pub)
        expect(pub.mock.calls[0]![0].success).toBe(false)

        const sub = vi.fn()
        await handlers['event:subscribe']!('c', sub)
        expect(sub.mock.calls[0]![0].success).toBe(false)

        const join = vi.fn()
        await handlers['room:join']!('r', join)
        expect(join.mock.calls[0]![0].success).toBe(false)

        expect(socket.join).not.toHaveBeenCalled()
        expect(await client.getKeys()).toEqual([])
      })

      it('a single allow vote opens the gate', async () => {
        hooks['nuxt-realtime:canWrite'] = [allowHook]
        expect((await run()).success).toBe(true)
      })

      it.each(GATES)('%s stays closed when the hook only abstains', async (gateName) => {
        hooks[`nuxt-realtime:${gateName}`] = [() => {}]
        const cb = vi.fn()
        await handlers[{ canJoinRoom: 'room:join', canSubscribe: 'event:subscribe', canPublish: 'event:publish', canWrite: 'storage:set' }[gateName]]!(
          gateName === 'canJoinRoom' ? 'r' : gateName === 'canSubscribe' ? 'c' : gateName === 'canPublish' ? { channel: 'c', data: 1 } : { key: 'k', value: 1 }, cb)
        expect(cb.mock.calls[0]![0].success).toBe(false)
      })
    })

    it('a throwing hook denies', async () => {
      hooks['nuxt-realtime:canWrite'] = [allowHook, () => {
        throw new Error('boom')
      }]
      expect(await run()).toEqual({ success: false, error: 'Hook error' })
    })

    it('canForceRelease is denied unless a hook allows', async () => {
      await internal.setItem('_lock:doc', { owner: 'someone' })
      const cb = vi.fn()
      await handlers['lock:forceRelease']!({ key: 'doc' }, cb)
      expect(cb).toHaveBeenCalledWith({ success: false, error: 'Force-release is disabled' })
    })
  })

  describe('new gates', () => {
    it('canWrite deny stores and broadcasts nothing', async () => {
      hooks['nuxt-realtime:canWrite'] = [(ctx: { deny: () => void }) => ctx.deny()]
      const cb = vi.fn()
      await handlers['storage:set']!({ key: 'k', value: 1 }, cb)
      expect(cb).toHaveBeenCalledWith({ success: false, error: 'Not allowed to write this key' })
      expect(await client.hasItem('k')).toBe(false)
      expect(socket.to).not.toHaveBeenCalled()
    })

    it('canWrite sees the normalized key', async () => {
      const seen = vi.fn()
      hooks['nuxt-realtime:canWrite'] = [(ctx: { key: string }) => seen(ctx.key)]
      await handlers['storage:set']!({ key: '/chat/room', value: 1 }, vi.fn())
      expect(seen).toHaveBeenCalledWith('chat:room')
    })

    it('canPublish deny broadcasts nothing and reports the reason', async () => {
      hooks['nuxt-realtime:canPublish'] = [(ctx: { deny: (r: string) => void }) => ctx.deny('muted')]
      const cb = vi.fn()
      await handlers['event:publish']!({ channel: 'c', data: 1 }, cb)
      expect(cb).toHaveBeenCalledWith({ success: false, error: 'muted' })
      expect(socket.to).not.toHaveBeenCalled()
    })

    it('canSubscribe kind state gates storage:get and storage:subscribe', async () => {
      await client.setItem('secret', 'x')
      hooks['nuxt-realtime:canSubscribe'] = [(ctx: { kind: string, deny: () => void }) => ctx.kind === 'state' && ctx.deny()]

      const get = vi.fn()
      await handlers['storage:get']!('secret', get)
      expect(get).toHaveBeenCalledWith(null)

      const sub = vi.fn()
      await handlers['storage:subscribe']!('secret', sub)
      expect(sub).toHaveBeenCalledWith({ success: false, error: 'Not allowed to subscribe to this key' })
      expect(socket.join).not.toHaveBeenCalled()
    })

    it('storage:subscribe acks success', async () => {
      const sub = vi.fn()
      await handlers['storage:subscribe']!('k', sub)
      expect(sub).toHaveBeenCalledWith({ success: true })
      expect(socket.join).toHaveBeenCalledWith('key:k')
    })

    it('a plain lock:claim runs canSubscribe kind lock', async () => {
      hooks['nuxt-realtime:canSubscribe'] = [(ctx: { kind: string, name: string, deny: (r: string) => void }) => ctx.kind === 'lock' && ctx.deny(`no ${ctx.name}`)]
      const cb = vi.fn()
      await handlers['lock:claim']!({ key: 'doc' }, cb)
      expect(cb).toHaveBeenCalledWith({ success: false, owned: false, error: 'no doc' })
      expect(await internal.getKeys()).toEqual([])
    })

    it('a lock:claim with an allowed room still runs canSubscribe kind lock', async () => {
      hooks['nuxt-realtime:canSubscribe'] = [(ctx: { kind: string, deny: () => void }) => ctx.kind === 'lock' && ctx.deny()]
      const cb = vi.fn()
      await handlers['lock:claim']!({ key: 'doc', room: 'lobby' }, cb)
      expect(cb).toHaveBeenCalledWith(expect.objectContaining({ success: false, owned: false }))
      expect(await internal.getItem('_lock:doc')).toBeNull()
    })

    it('a malformed payload still gets a failure ack', async () => {
      const cb = vi.fn()
      await handlers['lock:claim']!(null, cb)
      expect(cb).toHaveBeenCalledWith({ success: false, owned: false, error: 'Malformed request' })
    })

    it('rate-limit drops answer each event in its own failure shape', async () => {
      limits = { maxEventsPerSecond: 1 }
      await boot()
      await handlers['storage:get']!('k', vi.fn())

      const get = vi.fn()
      await handlers['storage:get']!('k', get)
      expect(get).toHaveBeenCalledWith(null)

      const room = vi.fn()
      await handlers['presence:subscribeRoom']!('r', room)
      expect(room).toHaveBeenCalledWith({})

      const claim = vi.fn()
      await handlers['lock:claim']!({ key: 'k' }, claim)
      expect(claim).toHaveBeenCalledWith({ success: false, owned: false, error: 'Rate limit exceeded' })
    })
  })

  describe('room join re-evaluation', () => {
    it('runs canJoinRoom on every explicit join and a later deny blocks it', async () => {
      let allowNow = true
      const seen = vi.fn()
      hooks['nuxt-realtime:canJoinRoom'] = [(ctx: { roomId: string, allow: boolean }) => {
        seen(ctx.roomId)
        ctx.allow = allowNow
      }]

      const first = vi.fn()
      await handlers['room:join']!('r1', first)
      expect(first).toHaveBeenCalledWith({ success: true })

      // A reconnect re-emits the join: the permission was revoked in between.
      allowNow = false
      const again = vi.fn()
      await handlers['room:join']!('r1', again)
      expect(seen).toHaveBeenCalledTimes(2)
      expect(again).toHaveBeenCalledWith({ success: false, error: 'Not allowed to join this room' })
      expect(socket.leave).toHaveBeenCalledWith('room:r1')
    })

    it('lock:claim with a room reuses an earlier allow instead of asking again', async () => {
      const seen = vi.fn()
      hooks['nuxt-realtime:canJoinRoom'] = [(ctx: { allow: boolean }) => {
        seen()
        ctx.allow = true
      }]
      await handlers['room:join']!('r1', vi.fn())
      const cb = vi.fn()
      await handlers['lock:claim']!({ key: 'doc', room: 'r1' }, cb)
      expect(cb).toHaveBeenCalledWith({ success: true, owned: true })
      expect(seen).toHaveBeenCalledTimes(1)
    })
  })

  describe('presence/lock projection', () => {
    const spoof = { user: { id: 'evil' }, connectionId: 'evil-id', owner: 'evil-owner', ownerInfo: 'evil', secret: 's' }
    const allowAll = (ctx: { allow?: boolean }) => {
      ctx.allow = true
    }

    it('with auth off and no hook, client info is stored and broadcast as before', async () => {
      await handlers['presence:join']!({ room: 'r', info: { n: 1 } }, vi.fn())
      await handlers['lock:claim']!({ key: 'k', ownerInfo: { n: 2 } }, vi.fn())
      expect(toEmit).toHaveBeenCalledWith('presence:changed', { room: 'r', connectionId: 'socket-a', info: { n: 1 } })
      expect(toEmit).toHaveBeenCalledWith('lock:changed', { key: 'k', owner: 'socket-a', ownerInfo: { n: 2 }, room: undefined })
      expect(await internal.getItem('_lockinfo:k')).toEqual({ n: 2 })
    })

    it('auth off: a hook can rewrite info, and snapshots match the broadcast', async () => {
      hooks['nuxt-realtime:publicInfo'] = [(ctx: { clientInfo: { n: number }, info: unknown }) => {
        ctx.info = { n: ctx.clientInfo.n, extra: true }
      }]
      await handlers['presence:join']!({ room: 'r', info: { n: 1, junk: 'x' } }, vi.fn())
      const snap = vi.fn()
      await handlers['presence:subscribeRoom']!('r', snap)
      expect(snap).toHaveBeenCalledWith({ 'socket-a': { n: 1, extra: true } })
      expect(toEmit).toHaveBeenCalledWith('presence:changed', { room: 'r', connectionId: 'socket-a', info: { n: 1, extra: true } })
    })

    describe('auth required', () => {
      beforeEach(async () => {
        auth = 'required'
        hooks['nuxt-realtime:canJoinRoom'] = [allowAll]
        hooks['nuxt-realtime:canSubscribe'] = [allowAll]
        hooks['nuxt-realtime:canPublish'] = [allowAll]
        hooks['nuxt-realtime:canWrite'] = [allowAll]
        await boot()
      })

      it('defaults info to null and never exposes client data', async () => {
        await handlers['presence:join']!({ room: 'r', info: spoof }, vi.fn())
        await handlers['lock:claim']!({ key: 'k', ownerInfo: spoof }, vi.fn())
        expect(toEmit).toHaveBeenCalledWith('presence:changed', { room: 'r', connectionId: 'socket-a', info: null })
        expect(toEmit).toHaveBeenCalledWith('lock:changed', { key: 'k', owner: 'socket-a', ownerInfo: null, room: undefined })
        expect(await internal.getItem('_lockinfo:k')).toBeNull()
        const snap = vi.fn()
        await handlers['presence:subscribeRoom']!('r', snap)
        expect(snap).toHaveBeenCalledWith({ 'socket-a': null })
      })

      it('only hook fields reach storage, with untrusted input as clientInfo', async () => {
        const seen: unknown[] = []
        hooks['nuxt-realtime:publicInfo'] = [(ctx: { kind: string, clientInfo: unknown, user: { id: string }, info: unknown }) => {
          seen.push(ctx.clientInfo)
          ctx.info = { kind: ctx.kind, id: ctx.user.id }
        }]
        await handlers['lock:claim']!({ key: 'k', ownerInfo: spoof, room: 'r' }, vi.fn())
        expect(await internal.getItem('_lockinfo:k')).toEqual({ kind: 'lock', id: 'u1' })
        expect(seen).toEqual([spoof])
        const snap = vi.fn()
        await handlers['lock:subscribeRoom']!('r', snap)
        expect(snap.mock.calls[0]![0].k.ownerInfo).toEqual({ kind: 'lock', id: 'u1' })
      })

      it('a throwing hook yields null', async () => {
        hooks['nuxt-realtime:publicInfo'] = [() => {
          throw new Error('boom')
        }]
        await handlers['presence:join']!({ room: 'r', info: spoof }, vi.fn())
        expect(toEmit).toHaveBeenCalledWith('presence:changed', { room: 'r', connectionId: 'socket-a', info: null })
      })

      it('the size limit still applies to the client input', async () => {
        const cb = vi.fn()
        await handlers['presence:join']!({ room: 'r', info: 'x'.repeat(300_000) }, cb)
        expect(cb.mock.calls[0]![0].success).toBe(false)
      })

      it('spoofed identity fields in any payload never change user, owner or member id', async () => {
        const cbs = [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()]
        await handlers['storage:set']!({ ...spoof, key: 'k', value: spoof }, cbs[0])
        await handlers['event:publish']!({ ...spoof, channel: 'c', data: spoof }, cbs[1])
        await handlers['lock:claim']!({ ...spoof, key: 'l', ownerInfo: spoof }, cbs[2])
        await handlers['lock:release']!({ ...spoof, key: 'l', meta: spoof }, cbs[3])
        await handlers['presence:join']!({ ...spoof, room: 'r', info: spoof }, cbs[4])

        expect(socket.data).toEqual({ user: { id: 'u1' } })
        expect(await internal.getKeys('_presence:')).toEqual(['_presence:r:socket-a'])
        for (const [event, payload] of toEmit.mock.calls) {
          if (event === 'lock:changed') {
            expect(payload.owner === 'socket-a' || payload.owner === null).toBe(true)
            expect(payload.ownerInfo ?? null).toBeNull()
          }
          if (event === 'presence:changed') expect(JSON.stringify(payload)).not.toContain('evil')
        }
      })
    })
  })

  describe('extension seams', () => {
    const flush = () => new Promise(resolve => setTimeout(resolve, 0))

    it('afterWrite and afterPublish fire for successful client calls with the actor', async () => {
      const afterWrite = vi.fn()
      const afterPublish = vi.fn()
      hooks['nuxt-realtime:afterWrite'] = [afterWrite]
      hooks['nuxt-realtime:afterPublish'] = [afterPublish]

      await handlers['storage:set']!({ key: '/a/b', value: 1 }, vi.fn())
      await handlers['event:publish']!({ channel: 'c', data: 2 }, vi.fn())
      await flush()

      expect(afterWrite).toHaveBeenCalledWith(expect.objectContaining({ key: 'a:b', value: 1, connectionId: 'socket-a', socket, source: 'client' }))
      expect(afterPublish).toHaveBeenCalledWith(expect.objectContaining({ channel: 'c', data: 2, connectionId: 'socket-a', source: 'client' }))
    })

    it('after hooks do not fire for denied calls and never fail or delay the ack', async () => {
      const after = vi.fn()
      hooks['nuxt-realtime:afterWrite'] = [after]
      hooks['nuxt-realtime:afterPublish'] = [after]
      hooks['nuxt-realtime:canWrite'] = [(ctx: { deny: () => void }) => ctx.deny()]
      hooks['nuxt-realtime:canPublish'] = [(ctx: { deny: () => void }) => ctx.deny()]
      await handlers['storage:set']!({ key: 'k', value: 1 }, vi.fn())
      await handlers['event:publish']!({ channel: 'c', data: 1 }, vi.fn())
      await flush()
      expect(after).not.toHaveBeenCalled()

      hooks['nuxt-realtime:canWrite'] = []
      hooks['nuxt-realtime:afterWrite'] = [() => new Promise(() => {})]
      const cb = vi.fn()
      await handlers['storage:set']!({ key: 'k', value: 1 }, cb)
      expect(cb).toHaveBeenCalledWith({ success: true, status: 'ok' })
    })

    it('guard shares the built-in rate limiter and denies a rejected socket', async () => {
      limits = { maxEventsPerSecond: 2 }
      await boot()
      const { guard } = await import('../utils/context')
      expect((await guard(socket as never, { kind: 'publish', name: 'c' })).allowed).toBe(true)
      await handlers['event:publish']!({ channel: 'c', data: 1 }, vi.fn())
      expect(await guard(socket as never, { kind: 'publish', name: 'c' })).toEqual({ allowed: false, reason: 'Rate limit exceeded' })

      hooks['nuxt-realtime:identify'] = [(ctx: { reject: () => void }) => ctx.reject()]
      limits = undefined
      await boot()
      ;(socket.handshake as { auth: object }).auth = { connectionId: 'c1' }
      handlers = {}
      connectionHandler(socket)
      const { guard: guard2 } = await import('../utils/context')
      expect((await guard2(socket as never, { kind: 'publish', name: 'c' })).allowed).toBe(false)
    })
  })

  describe('limits', () => {
    const big = 'x'.repeat(300_000)

    it('rejects oversized storage values, lock ownerInfo, presence info and event data', async () => {
      const set = vi.fn()
      await handlers['storage:set']!({ key: 'k', value: big }, set)
      expect(set).toHaveBeenCalledWith({ success: false, error: 'Value too large' })
      expect(await client.getKeys()).toEqual([])

      const claim = vi.fn()
      await handlers['lock:claim']!({ key: 'k', ownerInfo: big }, claim)
      expect(claim).toHaveBeenCalledWith(expect.objectContaining({ success: false }))

      const join = vi.fn()
      await handlers['presence:join']!({ room: 'r', info: big }, join)
      expect(join).toHaveBeenCalledWith(expect.objectContaining({ success: false }))

      const publish = vi.fn()
      await handlers['event:publish']!({ channel: 'c', data: big }, publish)
      expect(publish).toHaveBeenCalledWith(expect.objectContaining({ success: false }))
    })

    it('caps distinct keys written and rooms subscribed per socket', async () => {
      limits = { maxKeysPerSocket: 3 }
      await boot()

      const results: unknown[] = []
      for (const key of ['a', 'b', 'c', 'd', 'a']) {
        const cb = vi.fn()
        await handlers['storage:set']!({ key, value: 1 }, cb)
        results.push(cb.mock.calls[0]![0])
      }
      expect(results.map(r => (r as { success: boolean }).success)).toEqual([true, true, true, false, true])

      // `rooms` already holds the socket's own id room
      await handlers['event:subscribe']!('e1')
      await handlers['event:subscribe']!('e2')
      await handlers['event:subscribe']!('e3')
      expect(rooms.has('event:e1')).toBe(true)
      expect(rooms.has('event:e3')).toBe(false)
    })

    it('rate limits a socket and drops the excess events', async () => {
      limits = { maxEventsPerSecond: 3 }
      await boot()

      const callbacks = [vi.fn(), vi.fn(), vi.fn(), vi.fn()]
      for (const [i, cb] of callbacks.entries()) {
        await handlers['storage:set']!({ key: `k${i}`, value: i }, cb)
      }

      // The dropped 4th message answers with a failure instead of leaving the client hanging.
      expect(callbacks.map(cb => cb.mock.calls.length)).toEqual([1, 1, 1, 1])
      expect(callbacks[3]).toHaveBeenCalledWith({ success: false, error: 'Rate limit exceeded' })
      expect(await client.hasItem('k3')).toBe(false)
    })
  })

  describe('connectionId reclaim requires the issued secret', () => {
    function connectWith(id: string, auth: Record<string, unknown>) {
      const s = { ...socket, id, handshake: { auth }, emit: vi.fn(), on: vi.fn(), rooms: new Set([id]) }
      connectionHandler(s)
      return s
    }

    it('issues a secret on first connect and never emits it to anyone else', async () => {
      const s = connectWith('socket-1', { connectionId: 'conn-1' })
      await vi.waitFor(() => expect(s.emit).toHaveBeenCalledWith('connection:identity', { connectionId: 'conn-1', secret: expect.any(String) }))
      expect(s.emit.mock.calls[0]![1].secret.length).toBeGreaterThan(20)
    })
  })

  describe('identification', () => {
    function connectWith(id: string, auth: Record<string, unknown>, data: Record<string, unknown> = {}) {
      const h: Record<string, Handler> = {}
      const s = { ...socket, id, handshake: { auth }, data, emit: vi.fn(), disconnect: vi.fn(), rooms: new Set([id]), on: vi.fn((e: string, fn: Handler) => {
        h[e] = fn
      }) }
      connectionHandler(s)
      return { s, h }
    }

    it('does not process a message until identify has resolved', async () => {
      let release!: () => void
      hooks['nuxt-realtime:identify'] = [() => new Promise<void>((resolve) => {
        release = resolve
      })]
      const { h } = connectWith('socket-2', { connectionId: 'conn-2' })

      const callback = vi.fn()
      const pending = h['storage:set']!({ key: 'early', value: 1 }, callback)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(callback).not.toHaveBeenCalled()
      expect(await client.hasItem('early')).toBe(false)

      release()
      await pending
      expect(callback).toHaveBeenCalledWith({ success: true, status: 'ok' })
    })

    it('identify reject() disconnects and drops every later message', async () => {
      hooks['nuxt-realtime:identify'] = [(ctx: { reject: () => void }) => ctx.reject()]
      const { s, h } = connectWith('socket-3', { connectionId: 'conn-3' })

      const callback = vi.fn()
      await h['storage:set']!({ key: 'late', value: 1 }, callback)

      expect(s.disconnect).toHaveBeenCalledWith(true)
      expect(callback).toHaveBeenCalledWith({ success: false, error: 'Connection rejected' })
      expect(await client.hasItem('late')).toBe(false)
    })

    it('exposes socket.data.user to identify', async () => {
      const seen = vi.fn()
      hooks['nuxt-realtime:identify'] = [(ctx: { user: unknown }) => seen(ctx.user)]
      connectWith('socket-4', { connectionId: 'conn-4' }, { user: { id: 'u1' } })
      await vi.waitFor(() => expect(seen).toHaveBeenCalledWith({ id: 'u1' }))
    })

    it('runs identify without a connectionId, so reject() cannot be skipped', async () => {
      const seen = vi.fn()
      hooks['nuxt-realtime:identify'] = [(ctx: { connectionId: string, reject: () => void }) => {
        seen(ctx.connectionId)
        ctx.reject()
      }]
      const { s, h } = connectWith('socket-5', {})

      const callback = vi.fn()
      await h['storage:set']!({ key: 'sneaky', value: 1 }, callback)

      expect(seen).toHaveBeenCalledWith('socket-5')
      expect(s.disconnect).toHaveBeenCalledWith(true)
      expect(callback).toHaveBeenCalledWith({ success: false, error: 'Connection rejected' })
    })
  })

  describe('cross-origin guard', () => {
    const allow = (headers: Record<string, string>) =>
      new Promise<boolean>(resolve => engineOptions.allowRequest(Object.assign(new IncomingMessage(new Socket()), { headers }), (_err, ok) => resolve(ok)))

    it('accepts same-origin and non-browser requests, rejects cross-origin by default', async () => {
      expect(await allow({ host: 'app.test', origin: 'https://app.test' })).toBe(true)
      expect(await allow({ host: 'app.test' })).toBe(true)
      expect(await allow({ host: 'app.test', origin: 'https://evil.test' })).toBe(false)
    })

    it('honors cors.origin when configured', async () => {
      serverOptions = { cors: { origin: ['https://app.test'] } }
      await boot()

      expect(await allow({ host: 'rt.test', origin: 'https://app.test' })).toBe(true)
      expect(await allow({ host: 'rt.test', origin: 'https://evil.test' })).toBe(false)
    })

    it('rejects a cross-origin WebSocket upgrade with a 403 before the 101', async () => {
      const response = await routeHandler.websocket.upgrade({ _req: { headers: { host: 'app.test', origin: 'https://evil.test' } } })

      expect(response?.status).toBe(403)
    })
  })
})
