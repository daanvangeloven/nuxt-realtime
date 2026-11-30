import { describe, it, expect, vi, afterEach } from 'vitest'
import { bootPlugin, collect, flush, type BootOptions, type Booted, type RealtimeClient } from '../../../../test/plugin-harness'

const EVENTS = [
  'storage:get', 'storage:set', 'storage:subscribe', 'storage:unsubscribe', 'storage:heartbeat',
  'lock:claim', 'lock:release', 'lock:subscribe', 'lock:unsubscribe', 'lock:subscribeRoom',
  'lock:unsubscribeRoom', 'lock:forceRelease', 'presence:join', 'presence:leave',
  'presence:subscribeRoom', 'room:join', 'room:leave', 'event:subscribe', 'event:unsubscribe',
  'event:publish',
]

// Every internal key prefix, explicit so a new prefix that forgets the `_` convention fails here.
const RESERVED_PREFIXES = [
  '_lock:', '_lockinfo:', '_lockowner:', '_ownerlocks:', '_lockroom:', '_roomkeys:', '_presence:',
  '_connrooms:', '_roommember:', '_memberrooms:', '_roomcreated:', '_roomclosing:', '_conn:',
  '_reclaiming:', '_lease:',
]
const RESERVED_KEYS = [
  ...RESERVED_PREFIXES.map(p => `${p}some-target`),
  '/_lock:victim', '//_lock:victim', ':_conn:victim', '\\_lease:victim', '/_internal:_lock:victim', '?x', '/',
]

let b: Booted
afterEach(() => b?.close())

const allow = (ctx: { allow?: boolean }) => {
  ctx.allow = true
}
const deny = (reason?: string) => (ctx: { deny: (r?: string) => void }) => ctx.deny(reason)

async function boot(opts: BootOptions = {}) {
  b = await bootPlugin(opts)
  return b
}
const asUser = { 'nuxt-realtime:authenticate': [(ctx: { user: unknown }) => {
  ctx.user = { id: 'u1' }
}] }
const authRequired = (extra: BootOptions['hooks'] = {}): BootOptions => ({ config: { auth: 'required' }, hooks: { ...asUser, ...extra } })

describe('malformed requests never reject', () => {
  it('every event survives null/primitive payloads and a non-function ack', async () => {
    await boot({ config: { limits: { maxEventsPerSecond: 1_000_000 } } })
    const s = await b.connect()
    for (const event of EVENTS) {
      for (const payload of [null, undefined, 42, 'x', true, [], {}]) {
        s.emit(event, payload, 'not-a-function')
        s.emit(event, payload)
      }
    }
    await flush(s)
    expect(s.connected).toBe(true)
    expect(b.logger.error).not.toHaveBeenCalled()
  })

  it('a malformed payload still gets a failure ack', async () => {
    await boot()
    const s = await b.connect()
    expect(await s.emitWithAck('lock:claim', null)).toEqual({ success: false, owned: false, error: 'Malformed request' })
  })
})

describe('reserved keys are judged after unstorage normalization', () => {
  it.each([...RESERVED_KEYS, '', null, undefined, 42, {}])('storage:set rejects %p and writes nothing', async (key) => {
    await boot()
    const s = await b.connect()
    expect(await s.emitWithAck('storage:set', { key, value: 'pwned' })).toEqual(expect.objectContaining({ success: false }))
    expect(await b.storage.getKeys()).toEqual([])
    expect(await b.internal.getKeys()).toEqual([])
  })

  it.each(['/_lock:victim', ':_conn:victim', '/_internal:_lock:victim', '_lease:x'])('storage:get and subscribe reject %p', async (key) => {
    await boot()
    await b.internal.setItem('_lock:victim', { owner: 'someone' })
    const s = await b.connect()
    expect(await s.emitWithAck('storage:get', key)).toBeNull()
    expect(await s.emitWithAck('storage:subscribe', key)).toEqual(expect.objectContaining({ success: false }))
  })

  it.each(['counter', 'user_prefs', 'chat:room:1', 'room:abc:doc', '/chat/room'])('ordinary key %p round-trips and notifies subscribers', async (key) => {
    await boot()
    const [writer, reader] = [await b.connect(), await b.connect()]
    const updates = collect<{ value: unknown }>(reader, 'storage:updated')
    expect(await reader.emitWithAck('storage:subscribe', key)).toEqual({ success: true })

    expect(await writer.emitWithAck('storage:set', { key, value: 'hi' })).toEqual({ success: true, status: 'ok' })
    expect(await writer.emitWithAck('storage:get', key)).toBe('hi')
    await flush(reader)
    expect(updates).toContainEqual(expect.objectContaining({ value: 'hi' }))
  })

  it('storage:unsubscribe stops updates, and an unsubscribe of a reserved key is ignored', async () => {
    await boot()
    const [writer, reader] = [await b.connect(), await b.connect()]
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'k')
    reader.emit('storage:unsubscribe', '_lock:x')
    reader.emit('storage:unsubscribe', 'k')
    await flush(reader)

    await writer.emitWithAck('storage:set', { key: 'k', value: 1 })
    await flush(reader)
    expect(updates).toEqual([])
  })

  it('storage:set of _roommember:{room}:{connectionId} never grants room membership', async () => {
    const roomCreated = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:roomCreated': [roomCreated] } })
    const attacker = await b.connect()
    expect(await attacker.emitWithAck('storage:set', { key: '_roommember:private-room:victim-conn', value: true })).toEqual(expect.objectContaining({ success: false }))

    const victim = await b.connect({ connectionId: 'victim-conn' })
    await victim.emitWithAck('room:join', 'private-room')
    // Only a genuine first member fires roomCreated: a forged membership would have swallowed it.
    expect(roomCreated).toHaveBeenCalledWith({ roomId: 'private-room' })
  })
})

describe('subscribe/publish authorization hooks', () => {
  async function pair() {
    const [pub, sub] = [await b.connect(), await b.connect()]
    return { pub, sub, got: collect<{ channel: string }>(sub, 'event:received') }
  }

  it('allows by default', async () => {
    await boot()
    const { pub, sub, got } = await pair()
    expect(await sub.emitWithAck('event:subscribe', 'admin:feed')).toEqual({ success: true })
    await pub.emitWithAck('event:publish', { channel: 'admin:feed', data: 1 })
    await flush(sub)
    expect(got).toEqual([{ channel: 'admin:feed', data: 1 }])
  })

  it('canSubscribe can deny an event channel, including the wildcard', async () => {
    await boot({ hooks: { 'nuxt-realtime:canSubscribe': [(ctx: { kind: string, name: string, allow: boolean }) => {
      ctx.allow = !(ctx.kind === 'event' && ctx.name.startsWith('admin:')) && ctx.name !== '*'
    }] } })
    const { pub, sub, got } = await pair()
    expect(await sub.emitWithAck('event:subscribe', 'admin:feed')).toEqual(expect.objectContaining({ success: false }))
    expect(await sub.emitWithAck('event:subscribe', '*')).toEqual(expect.objectContaining({ success: false }))
    expect(await sub.emitWithAck('event:subscribe', 'public:feed')).toEqual({ success: true })

    await pub.emitWithAck('event:publish', { channel: 'admin:feed', data: 1 })
    await pub.emitWithAck('event:publish', { channel: 'public:feed', data: 2 })
    await flush(sub)
    expect(got).toEqual([{ channel: 'public:feed', data: 2 }])
  })

  it('canSubscribe gates lock:subscribe and hides the owner', async () => {
    await boot({ hooks: { 'nuxt-realtime:canSubscribe': [(ctx: { allow: boolean }) => {
      ctx.allow = false
    }] } })
    const s = await b.connect()
    await b.internal.setItem('_lock:doc', { owner: 'someone' })
    expect(await s.emitWithAck('lock:subscribe', 'doc')).toEqual({ key: 'doc', owner: null, ownerInfo: null })
  })

  it('fails closed when a canSubscribe or canPublish hook throws', async () => {
    const boom = () => {
      throw new Error('boom')
    }
    await boot({ hooks: { 'nuxt-realtime:canSubscribe': [boom], 'nuxt-realtime:canPublish': [boom] } })
    const { pub, sub, got } = await pair()
    expect(await sub.emitWithAck('event:subscribe', 'x')).toEqual(expect.objectContaining({ success: false }))
    expect(await pub.emitWithAck('event:publish', { channel: 'x', data: 1 })).toEqual(expect.objectContaining({ success: false }))
    await flush(sub)
    expect(got).toEqual([])
  })

  it('canPublish can deny a publish, with the default reason', async () => {
    await boot({ hooks: { 'nuxt-realtime:canPublish': [(ctx: { channel: string, allow: boolean }) => {
      ctx.allow = ctx.channel !== 'locked'
    }] } })
    const { pub, sub, got } = await pair()
    await sub.emitWithAck('event:subscribe', '*')
    expect(await pub.emitWithAck('event:publish', { channel: 'locked', data: 1 })).toEqual({ success: false, error: 'Not allowed to publish to this channel' })
    expect(await pub.emitWithAck('event:publish', { channel: 'open', data: 1 })).toEqual({ success: true })
    await flush(sub)
    expect(got).toEqual([{ channel: 'open', data: 1 }])
  })

  it('canPublish deny reports the reason and broadcasts nothing', async () => {
    await boot({ hooks: { 'nuxt-realtime:canPublish': [deny('muted')] } })
    const { pub, sub, got } = await pair()
    await sub.emitWithAck('event:subscribe', 'c')
    expect(await pub.emitWithAck('event:publish', { channel: 'c', data: 1 })).toEqual({ success: false, error: 'muted' })
    await flush(sub)
    expect(got).toEqual([])
  })

  it.each([42, '', 'x'.repeat(257), null])('rejects an invalid event channel %p', async (channel) => {
    await boot()
    const s = await b.connect()
    expect(await s.emitWithAck('event:subscribe', channel)).toEqual(expect.objectContaining({ success: false }))
    expect(await s.emitWithAck('event:publish', { channel, data: 1 })).toEqual(expect.objectContaining({ success: false }))
  })
})

describe('gate composition', () => {
  const run = (s: RealtimeClient) => s.emitWithAck('storage:set', { key: 'k', value: 1 })

  it.each([[allow, deny('nope')], [deny('nope'), allow]])('one allow and one deny deny, in either registration order', async (a, c) => {
    await boot({ hooks: { 'nuxt-realtime:canWrite': [a, c] } })
    const s = await b.connect()
    expect(await run(s)).toEqual({ success: false, error: expect.any(String) })
    expect(await s.emitWithAck('storage:get', 'k')).toBeNull()
  })

  it('a legacy ctx.allow = false hook cannot be undone by a later ctx.allow = true', async () => {
    await boot({ hooks: { 'nuxt-realtime:canWrite': [(ctx: { allow?: boolean }) => {
      ctx.allow = false
    }, allow] } })
    expect((await run(await b.connect())).success).toBe(false)
  })

  it('gives each hook its own ctx that starts undefined, and propagates the deny reason', async () => {
    const seen: unknown[] = []
    await boot({ hooks: { 'nuxt-realtime:canWrite': [(ctx: { allow?: boolean }) => {
      seen.push(ctx.allow)
      ctx.allow = true
    }, (ctx: { allow?: boolean, deny: (r: string) => void }) => {
      seen.push(ctx.allow)
      ctx.deny('read-only key')
    }] } })
    expect(await run(await b.connect())).toEqual({ success: false, error: 'read-only key' })
    expect(seen).toEqual([undefined, undefined])
  })

  it('abstaining hooks fall back to the default', async () => {
    await boot({ hooks: { 'nuxt-realtime:canWrite': [() => {}] } })
    expect((await run(await b.connect())).success).toBe(true)
  })

  it('a throwing hook denies', async () => {
    await boot({ hooks: { 'nuxt-realtime:canWrite': [allow, () => {
      throw new Error('boom')
    }] } })
    expect(await run(await b.connect())).toEqual({ success: false, error: 'Hook error' })
  })

  it('a hook sees the verified user, the normalized key and its socket', async () => {
    const seen = vi.fn()
    await boot({ hooks: { ...asUser, 'nuxt-realtime:canWrite': [(ctx: { user: unknown, socket: { id: string }, key: string }) => seen(ctx.user, ctx.socket.id, ctx.key)] } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: '/chat/room', value: 1 })
    expect(seen).toHaveBeenCalledWith({ id: 'u1' }, s.id, 'chat:room')
  })

  it('canForceRelease is denied unless a hook allows', async () => {
    await boot()
    const [owner, other] = [await b.connect(), await b.connect()]
    await owner.emitWithAck('lock:claim', { key: 'doc' })
    expect(await other.emitWithAck('lock:forceRelease', { key: 'doc' })).toEqual({ success: false, error: 'Force-release is disabled' })
    expect(await other.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: false })
  })

  describe('auth required', () => {
    it('denies every gate when no hook is registered', async () => {
      await boot(authRequired())
      const [s, observer] = [await b.connect(), await b.connect()]
      expect((await s.emitWithAck('storage:set', { key: 'k', value: 1 })).success).toBe(false)
      expect((await s.emitWithAck('event:publish', { channel: 'c', data: 1 })).success).toBe(false)
      expect((await s.emitWithAck('event:subscribe', 'c')).success).toBe(false)
      expect((await s.emitWithAck('room:join', 'r')).success).toBe(false)
      expect(await observer.emitWithAck('storage:get', 'k')).toBeNull()
      expect(await b.storage.getKeys()).toEqual([])
    })

    it('a single allow vote opens the gate', async () => {
      await boot(authRequired({ 'nuxt-realtime:canWrite': [allow] }))
      expect((await run(await b.connect())).success).toBe(true)
    })

    it.each([
      ['canJoinRoom', 'room:join', 'r'],
      ['canSubscribe', 'event:subscribe', 'c'],
      ['canPublish', 'event:publish', { channel: 'c', data: 1 }],
      ['canWrite', 'storage:set', { key: 'k', value: 1 }],
    ])('%s stays closed when the hook only abstains', async (gateName, event, payload) => {
      await boot(authRequired({ [`nuxt-realtime:${gateName}`]: [() => {}] }))
      const s = await b.connect()
      expect((await s.emitWithAck(event, payload)).success).toBe(false)
    })

    it('a connection without a verified user is refused', async () => {
      await boot({ config: { auth: 'required' } })
      await expect(b.connect()).rejects.toThrow()
    })

    it('a middleware that clears the verified user gets the socket disconnected', async () => {
      await boot(authRequired({ 'nuxt-realtime:io': [(io: { use: (fn: (s: { data: Record<string, unknown> }, next: () => void) => void) => void }) => {
        io.use((s, next) => {
          s.data.user = undefined
          next()
        })
      }] }))
      const s = await b.connect()
      await vi.waitFor(() => expect(s.connected).toBe(false))
    })
  })
})

describe('new gates', () => {
  it('canWrite deny stores and broadcasts nothing', async () => {
    await boot({ hooks: { 'nuxt-realtime:canWrite': [deny()] } })
    const [s, reader] = [await b.connect(), await b.connect()]
    const updates = collect(reader, 'storage:updated')
    await reader.emitWithAck('storage:subscribe', 'k')
    expect(await s.emitWithAck('storage:set', { key: 'k', value: 1 })).toEqual({ success: false, error: 'Not allowed to write this key' })
    await flush(reader)
    expect(updates).toEqual([])
    expect(await s.emitWithAck('storage:get', 'k')).toBeNull()
  })

  it('canSubscribe kind state gates storage:get and storage:subscribe', async () => {
    await boot({ hooks: { 'nuxt-realtime:canSubscribe': [(ctx: { kind: string, deny: () => void }) => ctx.kind === 'state' && ctx.deny()] } })
    await b.storage.setItem('secret', 'x')
    const s = await b.connect()
    expect(await s.emitWithAck('storage:get', 'secret')).toBeNull()
    expect(await s.emitWithAck('storage:subscribe', 'secret')).toEqual({ success: false, error: 'Not allowed to subscribe to this key' })
  })

  it('a plain lock:claim runs canSubscribe kind lock, with or without a room', async () => {
    await boot({ hooks: { 'nuxt-realtime:canSubscribe': [(ctx: { kind: string, name: string, deny: (r: string) => void }) => ctx.kind === 'lock' && ctx.deny(`no ${ctx.name}`)] } })
    const [s, other] = [await b.connect(), await b.connect()]
    expect(await s.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: false, owned: false, error: 'no doc' })
    expect(await s.emitWithAck('lock:claim', { key: 'doc', room: 'lobby' })).toEqual(expect.objectContaining({ success: false, owned: false }))
    b.hooks['nuxt-realtime:canSubscribe'] = []
    expect(await other.emitWithAck('lock:claim', { key: 'doc' })).toEqual({ success: true, owned: true })
  })
})

describe('room join re-evaluation', () => {
  it('runs canJoinRoom on every explicit join and a later deny blocks it', async () => {
    let allowNow = true
    const seen = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:canJoinRoom': [(ctx: { roomId: string, allow: boolean }) => {
      seen(ctx.roomId)
      ctx.allow = allowNow
    }] } })
    const s = await b.connect({ connectionId: 'c1' })
    expect(await s.emitWithAck('room:join', 'r1')).toEqual({ success: true })

    // A reconnect re-emits the join after the permission was revoked.
    allowNow = false
    expect(await s.emitWithAck('room:join', 'r1')).toEqual({ success: false, error: 'Not allowed to join this room' })
    expect(seen).toHaveBeenCalledTimes(2)
  })

  it('lock:claim with a room reuses an earlier allow instead of asking again', async () => {
    const seen = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:canJoinRoom': [(ctx: { allow: boolean }) => {
      seen()
      ctx.allow = true
    }] } })
    const s = await b.connect()
    await s.emitWithAck('room:join', 'r1')
    expect(await s.emitWithAck('lock:claim', { key: 'doc', room: 'r1' })).toEqual({ success: true, owned: true })
    expect(seen).toHaveBeenCalledTimes(1)
  })
})

describe('presence/lock projection', () => {
  const spoof = { user: { id: 'evil' }, connectionId: 'evil-id', owner: 'evil-owner', ownerInfo: 'evil', secret: 's' }

  async function watcher(room: string, key?: string) {
    const w = await b.connect()
    const presence = collect<{ connectionId: string, info: unknown }>(w, 'presence:changed')
    const locks = collect<{ owner: string | null, ownerInfo?: unknown }>(w, 'lock:changed')
    await w.emitWithAck('presence:subscribeRoom', room)
    if (key) await w.emitWithAck('lock:subscribe', key)
    return { w, presence, locks }
  }

  it('with auth off and no hook, client info is stored and broadcast as before', async () => {
    await boot()
    const { w, presence, locks } = await watcher('r', 'k')
    const s = await b.connect()
    await s.emitWithAck('presence:join', { room: 'r', info: { n: 1 } })
    await s.emitWithAck('lock:claim', { key: 'k', ownerInfo: { n: 2 } })
    await flush(w)
    expect(presence).toEqual([{ room: 'r', connectionId: s.id, info: { n: 1 } }])
    expect(locks).toEqual([{ key: 'k', owner: s.id, ownerInfo: { n: 2 } }])
    expect(await w.emitWithAck('lock:subscribe', 'k')).toEqual({ key: 'k', owner: s.id, ownerInfo: { n: 2 } })
  })

  it('auth off: a hook can rewrite info, and snapshots match the broadcast', async () => {
    await boot({ hooks: { 'nuxt-realtime:publicInfo': [(ctx: { clientInfo: { n: number }, info: unknown }) => {
      ctx.info = { n: ctx.clientInfo.n, extra: true }
    }] } })
    const { w, presence } = await watcher('r')
    const s = await b.connect()
    await s.emitWithAck('presence:join', { room: 'r', info: { n: 1, junk: 'x' } })
    await flush(w)
    expect(presence[0]!.info).toEqual({ n: 1, extra: true })
    expect(await w.emitWithAck('presence:subscribeRoom', 'r')).toEqual({ [s.id!]: { n: 1, extra: true } })
  })

  describe('auth required', () => {
    const open = { 'nuxt-realtime:canJoinRoom': [allow], 'nuxt-realtime:canSubscribe': [allow], 'nuxt-realtime:canPublish': [allow], 'nuxt-realtime:canWrite': [allow] }

    it('defaults info to null and never exposes client data', async () => {
      await boot(authRequired(open))
      const { w, presence, locks } = await watcher('r', 'k')
      const s = await b.connect()
      await s.emitWithAck('presence:join', { room: 'r', info: spoof })
      await s.emitWithAck('lock:claim', { key: 'k', ownerInfo: spoof })
      await flush(w)
      expect(presence).toEqual([{ room: 'r', connectionId: s.id, info: null }])
      expect(locks).toEqual([{ key: 'k', owner: s.id, ownerInfo: null }])
      expect(await w.emitWithAck('lock:subscribe', 'k')).toEqual({ key: 'k', owner: s.id, ownerInfo: null })
      expect(await w.emitWithAck('presence:subscribeRoom', 'r')).toEqual({ [s.id!]: null })
    })

    it('only hook fields reach storage, with untrusted input as clientInfo', async () => {
      const seen: unknown[] = []
      await boot(authRequired({ ...open, 'nuxt-realtime:publicInfo': [(ctx: { kind: string, clientInfo: unknown, user: { id: string }, info: unknown }) => {
        seen.push(ctx.clientInfo)
        ctx.info = { kind: ctx.kind, id: ctx.user.id }
      }] }))
      const s = await b.connect()
      await s.emitWithAck('lock:claim', { key: 'k', ownerInfo: spoof, room: 'r' })
      expect(seen).toEqual([spoof])
      const snap = await s.emitWithAck('lock:subscribeRoom', 'r')
      expect(snap.k.ownerInfo).toEqual({ kind: 'lock', id: 'u1' })
    })

    it('a throwing hook yields null', async () => {
      await boot(authRequired({ ...open, 'nuxt-realtime:publicInfo': [() => {
        throw new Error('boom')
      }] }))
      const { w, presence } = await watcher('r')
      const s = await b.connect()
      await s.emitWithAck('presence:join', { room: 'r', info: spoof })
      await flush(w)
      expect(presence).toEqual([{ room: 'r', connectionId: s.id, info: null }])
    })

    it('spoofed identity fields in any payload never change owner or member id', async () => {
      await boot(authRequired(open))
      const { w, presence, locks } = await watcher('r', 'l')
      const s = await b.connect()
      await s.emitWithAck('storage:set', { ...spoof, key: 'k', value: spoof })
      await s.emitWithAck('event:publish', { ...spoof, channel: 'c', data: spoof })
      await s.emitWithAck('lock:claim', { ...spoof, key: 'l', ownerInfo: spoof })
      await s.emitWithAck('lock:release', { ...spoof, key: 'l', meta: spoof })
      await s.emitWithAck('presence:join', { ...spoof, room: 'r', info: spoof })
      await flush(w)

      expect(presence.map(p => p.connectionId)).toEqual([s.id])
      expect(locks.map(l => l.owner)).toEqual([s.id, null])
      expect(await w.emitWithAck('presence:subscribeRoom', 'r')).toEqual({ [s.id!]: null })
      expect(JSON.stringify(presence)).not.toContain('evil')
    })
  })
})

describe('extension seams', () => {
  it('afterWrite and afterPublish fire for successful client calls with the actor', async () => {
    const afterWrite = vi.fn()
    const afterPublish = vi.fn()
    await boot({ hooks: { 'nuxt-realtime:afterWrite': [afterWrite], 'nuxt-realtime:afterPublish': [afterPublish] } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: '/a/b', value: 1 })
    await s.emitWithAck('event:publish', { channel: 'c', data: 2 })

    await vi.waitFor(() => {
      expect(afterWrite).toHaveBeenCalledWith(expect.objectContaining({ key: 'a:b', value: 1, connectionId: s.id, source: 'client' }))
      expect(afterPublish).toHaveBeenCalledWith(expect.objectContaining({ channel: 'c', data: 2, connectionId: s.id, source: 'client' }))
    })
  })

  it('after hooks do not fire for denied calls and never fail or delay the ack', async () => {
    const after = vi.fn()
    await boot({ hooks: {
      'nuxt-realtime:afterWrite': [after],
      'nuxt-realtime:afterPublish': [after],
      'nuxt-realtime:canWrite': [deny()],
      'nuxt-realtime:canPublish': [deny()],
    } })
    const s = await b.connect()
    await s.emitWithAck('storage:set', { key: 'k', value: 1 })
    await s.emitWithAck('event:publish', { channel: 'c', data: 1 })
    await flush(s)
    expect(after).not.toHaveBeenCalled()

    b.hooks['nuxt-realtime:canWrite'] = []
    b.hooks['nuxt-realtime:afterWrite'] = [() => new Promise(() => {})]
    expect(await s.emitWithAck('storage:set', { key: 'k', value: 1 })).toEqual({ success: true, status: 'ok' })
  })

  it('guard shares the built-in rate limiter', async () => {
    await boot({ config: { limits: { maxEventsPerSecond: 2 } } })
    const { guard } = await import('../utils/context')
    const s = await b.connect()
    const server = b.io.sockets.sockets.get(s.id!)!
    expect((await guard(server, { kind: 'publish', name: 'c' })).allowed).toBe(true)
    await s.emitWithAck('event:publish', { channel: 'c', data: 1 })
    expect(await guard(server, { kind: 'publish', name: 'c' })).toEqual({ allowed: false, reason: 'Rate limit exceeded' })
  })

  it('guard denies a socket whose identification was rejected', async () => {
    await boot({ hooks: { 'nuxt-realtime:identify': [(ctx: { reject: () => void }) => ctx.reject()] } })
    const { guard } = await import('../utils/context')
    const rejected = await b.connect({ connectionId: 'c1' })
    const server = b.io.sockets.sockets.get(rejected.id!)
    // A rejected socket is disconnected, so it is either already gone or denied.
    expect(server ? (await guard(server, { kind: 'publish', name: 'c' })).allowed : false).toBe(false)
  })
})

describe('limits', () => {
  const big = 'x'.repeat(300_000)

  it('rejects oversized storage values, lock ownerInfo, presence info and event data', async () => {
    await boot()
    const s = await b.connect()
    expect(await s.emitWithAck('storage:set', { key: 'k', value: big })).toEqual({ success: false, error: 'Value too large' })
    expect(await s.emitWithAck('storage:get', 'k')).toBeNull()
    expect(await s.emitWithAck('lock:claim', { key: 'k', ownerInfo: big })).toEqual(expect.objectContaining({ success: false }))
    expect(await s.emitWithAck('presence:join', { room: 'r', info: big })).toEqual(expect.objectContaining({ success: false }))
    expect(await s.emitWithAck('event:publish', { channel: 'c', data: big })).toEqual(expect.objectContaining({ success: false }))
  })

  it('caps distinct keys written and keys subscribed per socket', async () => {
    await boot({ config: { limits: { maxKeysPerSocket: 3 } } })
    const s = await b.connect()
    const results = []
    for (const key of ['a', 'b', 'c', 'd', 'a']) results.push((await s.emitWithAck('storage:set', { key, value: 1 })).success)
    expect(results).toEqual([true, true, true, false, true])

    // The socket's own id room counts toward the cap.
    const subs = []
    for (const e of ['e1', 'e2', 'e3']) subs.push((await s.emitWithAck('event:subscribe', e)).success)
    expect(subs).toEqual([true, true, false])
  })

  it('rate limits a socket and answers the dropped events in their own failure shape', async () => {
    await boot({ config: { limits: { maxEventsPerSecond: 3 } }, fakeTimers: true })
    const s = await b.connect()
    const results = []
    for (let i = 0; i < 4; i++) results.push(await s.emitWithAck('storage:set', { key: `k${i}`, value: i }))
    expect(results[3]).toEqual({ success: false, error: 'Rate limit exceeded' })
    expect(await s.emitWithAck('storage:get', 'k3')).toBeNull()
    expect(await s.emitWithAck('presence:subscribeRoom', 'r')).toEqual({})
    expect(await s.emitWithAck('lock:claim', { key: 'k' })).toEqual({ success: false, owned: false, error: 'Rate limit exceeded' })

    // The window resets.
    await vi.advanceTimersByTimeAsync(1100)
    expect((await s.emitWithAck('storage:set', { key: 'k9', value: 1 })).success).toBe(true)
  })
})

describe('identification', () => {
  it('issues a secret on first connect', async () => {
    await boot()
    const s = await b.connect({ connectionId: 'conn-1' })
    const identity = await s.identity
    expect(identity.connectionId).toBe('conn-1')
    expect(identity.secret.length).toBeGreaterThan(20)
  })

  it('does not process a message until identify has resolved', async () => {
    let release!: () => void
    await boot({ hooks: { 'nuxt-realtime:identify': [() => new Promise<void>((resolve) => {
      release = resolve
    })] } })
    const [other, s] = [await b.connect(), await b.connect({ connectionId: 'conn-2' })]
    const pending = s.emitWithAck('storage:set', { key: 'early', value: 1 })
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await flush(other)
    expect(settled).toBe(false)
    expect(await other.emitWithAck('storage:get', 'early')).toBeNull()

    release()
    expect(await pending).toEqual({ success: true, status: 'ok' })
  })

  it('identify reject() disconnects and drops every later message', async () => {
    await boot({ hooks: { 'nuxt-realtime:identify': [(ctx: { reject: () => void }) => ctx.reject()] } })
    const [other, s] = [await b.connect(), await b.connect({ connectionId: 'conn-3' })]
    s.emit('storage:set', { key: 'late', value: 1 })
    await vi.waitFor(() => expect(s.connected).toBe(false))
    expect(await other.emitWithAck('storage:get', 'late')).toBeNull()
  })

  it('exposes the verified user to identify', async () => {
    const seen = vi.fn()
    await boot({ hooks: { ...asUser, 'nuxt-realtime:identify': [(ctx: { user: unknown }) => seen(ctx.user)] } })
    await b.connect({ connectionId: 'conn-4' })
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith({ id: 'u1' }))
  })
})

describe('cross-origin guard', () => {
  const origin = (o: string) => ({ headers: { origin: o } })

  it('accepts same-origin and non-browser requests, rejects cross-origin by default', async () => {
    await boot()
    await expect(b.connect(undefined, origin(b.url))).resolves.toBeDefined()
    await expect(b.connect()).resolves.toBeDefined()
    await expect(b.connect(undefined, origin('https://evil.test'))).rejects.toThrow()
  })

  it('honors cors.origin when configured', async () => {
    await boot({ config: { socketio: { serverOptions: { cors: { origin: ['https://app.test'] } } } } })
    await expect(b.connect(undefined, origin('https://app.test'))).resolves.toBeDefined()
    await expect(b.connect(undefined, origin('https://evil.test'))).rejects.toThrow()
  })
})
