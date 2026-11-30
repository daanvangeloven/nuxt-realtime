import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import type { Socket } from 'socket.io-client'
import { flush, type Booted } from '../../../test/plugin-harness'
import { realtimeEnv, reconnect } from '../../../test/composable-utils'
import { useRealtimeEvents, type EventMiddleware, type UseRealtimeEventsOptions } from './useRealtimeEvents'
import { useRealtimeLogger } from './useRealtimeLogger'

let clientSocket: Socket
vi.mock('#app', () => ({
  useNuxtApp: () => ({
    $realtimeSocket: clientSocket,
  }),
  useRuntimeConfig: () => ({
    public: { nuxtRealtime: { logging: { level: 'silent' } } },
  }),
}))

describe('useRealtimeEvents', () => {
  const env = realtimeEnv()
  let b: Booted
  let scope: EffectScope

  const setup = async (opts: Parameters<typeof env.boot>[0] = {}) => {
    b = await env.boot(opts)
    clientSocket = await env.client()
  }
  const mount = <T>(fn: () => T) => scope.run(fn)!
  const events = <T = Record<string, unknown>>(options?: UseRealtimeEventsOptions) => mount(() => useRealtimeEvents<T>(options))
  /** Waits until the server has put this connection in the channel's room. */
  const subscribed = (channel: string) => vi.waitFor(() => expect(b.io.sockets.adapter.rooms.get(`event:${channel}`)?.has(clientSocket.id!)).toBe(true))

  beforeEach(() => {
    scope = effectScope()
  })

  afterEach(async () => {
    scope.stop()
    vi.restoreAllMocks()
    await env.close()
  })

  it('subscribes to a channel and receives events from another client', async () => {
    await setup()
    const received: unknown[] = []
    events().subscribe('notifications', data => received.push(data))
    await subscribed('notifications')

    const other = await b.connect()
    await other.emitWithAck('event:publish', { channel: 'notifications', data: { type: 'info', message: 'Hello!' } })

    await vi.waitFor(() => expect(received).toEqual([{ type: 'info', message: 'Hello!' }]))
  })

  it('publish resolves on server acknowledgment', async () => {
    await setup()
    const e = events()
    e.subscribe('test-channel', () => {})
    await subscribed('test-channel')

    await expect(e.publish('test-channel', { test: 'data' })).resolves.toBeUndefined()
  })

  it('publish rejects with the server\'s reason when the publish is denied', async () => {
    await setup({ hooks: { 'nuxt-realtime:canPublish': [(ctx: { deny: (why: string) => void }) => ctx.deny('read-only channel')] } })

    await expect(events().publish('locked', { a: 1 })).rejects.toThrow('read-only channel')
  })

  it('publish rejects when the server never acks within publishTimeout', async () => {
    await setup()
    const e = events({ publishTimeout: 50 })
    b.hooks['nuxt-realtime:canPublish'] = [() => new Promise(() => {})]

    await expect(e.publish('slow', { a: 1 })).rejects.toThrow(/Publish timeout/)
  })

  it('does not receive self-published events by default', async () => {
    await setup()
    const received: unknown[] = []
    const e = events()
    e.subscribe('self-test', data => received.push(data))
    await subscribed('self-test')

    await e.publish('self-test', { message: 'self message' })
    await flush(clientSocket)

    expect(received).toEqual([])
  })

  it('receives self-published events when includeSelf is true', async () => {
    await setup()
    const received: unknown[] = []
    const e = events()
    e.subscribe('self-test-include', data => received.push(data))
    await subscribed('self-test-include')

    await e.publish('self-test-include', { message: 'self message' }, { includeSelf: true })

    await vi.waitFor(() => expect(received).toEqual([{ message: 'self message' }]))
  })

  it('unsubscribe removes the subscription', async () => {
    await setup()
    const received: unknown[] = []
    const e = events()
    e.subscribe('unsub-test', data => received.push(data))
    await subscribed('unsub-test')

    e.unsubscribe('unsub-test')

    const other = await b.connect()
    await vi.waitFor(() => expect(b.io.sockets.adapter.rooms.get('event:unsub-test')?.has(clientSocket.id!)).toBeFalsy())
    await other.emitWithAck('event:publish', { channel: 'unsub-test', data: 'nope' })
    await flush(clientSocket)
    expect(received).toEqual([])
  })

  it('the function returned by subscribe unsubscribes', async () => {
    await setup()
    const received: unknown[] = []
    const unsub = events().subscribe('func-unsub-test', data => received.push(data))
    await subscribed('func-unsub-test')

    unsub()

    await vi.waitFor(() => expect(b.io.sockets.adapter.rooms.get('event:func-unsub-test')?.has(clientSocket.id!)).toBeFalsy())
    const other = await b.connect()
    await other.emitWithAck('event:publish', { channel: 'func-unsub-test', data: 'nope' })
    await flush(clientSocket)
    expect(received).toEqual([])
  })

  it('supports multiple subscribers on the same channel', async () => {
    await setup()
    const first: unknown[] = []
    const second: unknown[] = []
    const e = events()
    e.subscribe('multi-sub', data => first.push(data))
    e.subscribe('multi-sub', data => second.push(data))
    await subscribed('multi-sub')

    await e.publish('multi-sub', { message: 'to both' }, { includeSelf: true })

    await vi.waitFor(() => expect(first).toHaveLength(1))
    expect(second).toEqual([{ message: 'to both' }])
  })

  it('partial unsubscribe keeps other subscribers active', async () => {
    await setup()
    const first: unknown[] = []
    const second: unknown[] = []
    const e = events()
    const unsub1 = e.subscribe('partial-unsub', data => first.push(data))
    e.subscribe('partial-unsub', data => second.push(data))
    await subscribed('partial-unsub')

    unsub1()
    await e.publish('partial-unsub', { message: 'only second' }, { includeSelf: true })

    await vi.waitFor(() => expect(second).toHaveLength(1))
    expect(first).toEqual([])
  })

  it('receives events from multiple channels independently', async () => {
    await setup()
    const one: unknown[] = []
    const two: unknown[] = []
    const e = events()
    e.subscribe('channel-1', data => one.push(data))
    e.subscribe('channel-2', data => two.push(data))
    await subscribed('channel-1')
    await subscribed('channel-2')

    await e.publish('channel-1', { channel: 1 }, { includeSelf: true })
    await e.publish('channel-2', { channel: 2 }, { includeSelf: true })

    await vi.waitFor(() => expect(two).toEqual([{ channel: 2 }]))
    expect(one).toEqual([{ channel: 1 }])
  })

  // --- Wildcard matching ---

  it('namespace wildcard (chat:*) receives events from all chat: channels', async () => {
    await setup()
    const received: Array<{ data: unknown, channel: string }> = []
    const e = events()
    e.subscribe('chat:*', (data, actualChannel) => received.push({ data, channel: actualChannel! }))
    await subscribed('chat:*')

    await e.publish('chat:message', { text: 'hello' }, { includeSelf: true })
    await e.publish('chat:typing', { userId: '1' }, { includeSelf: true })

    await vi.waitFor(() => expect(received).toHaveLength(2))
    expect(received).toEqual([
      { data: { text: 'hello' }, channel: 'chat:message' },
      { data: { userId: '1' }, channel: 'chat:typing' },
    ])
  })

  it('namespace wildcard does not receive events from other namespaces', async () => {
    await setup()
    const chat: unknown[] = []
    const notif: unknown[] = []
    const e = events()
    e.subscribe('chat:*', data => chat.push(data))
    e.subscribe('notif:*', data => notif.push(data))
    await subscribed('chat:*')
    await subscribed('notif:*')

    await e.publish('chat:message', { text: 'hello' }, { includeSelf: true })

    await vi.waitFor(() => expect(chat).toHaveLength(1))
    await flush(clientSocket)
    expect(notif).toEqual([])
  })

  it('global wildcard (*) receives events from all channels', async () => {
    await setup()
    const received: string[] = []
    const e = events()
    e.subscribe('*', (_data, actualChannel) => received.push(actualChannel!))
    await subscribed('*')

    await e.publish('chat:message', { text: 'hello' }, { includeSelf: true })
    await e.publish('notifications', { msg: 'alert' }, { includeSelf: true })

    await vi.waitFor(() => expect(received).toEqual(['chat:message', 'notifications']))
  })

  it('exact subscriber and wildcard subscriber both receive the same event', async () => {
    await setup()
    const exact: unknown[] = []
    const wildcard: unknown[] = []
    const e = events()
    e.subscribe('chat:message', data => exact.push(data))
    e.subscribe('chat:*', data => wildcard.push(data))
    await subscribed('chat:message')
    await subscribed('chat:*')

    await e.publish('chat:message', { text: 'hi' }, { includeSelf: true })

    await vi.waitFor(() => expect(wildcard).toHaveLength(1))
    expect(exact).toHaveLength(1)
  })

  // --- Subscription lifecycle ---

  it('logs and keeps no server subscription when the server denies it', async () => {
    await setup({ hooks: { 'nuxt-realtime:canSubscribe': [(ctx: { deny: (why: string) => void }) => ctx.deny('private')] } })
    const error = vi.spyOn(useRealtimeLogger(), 'error')

    events().subscribe('secret', () => {})

    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('secret'), 'private'))
    expect(b.io.sockets.adapter.rooms.has('event:secret')).toBe(false)
  })

  it('resubscribes every channel after a reconnect', async () => {
    await setup()
    const received: string[] = []
    const e = events()
    e.subscribe('chat:message', (_d, channel) => received.push(channel!))
    e.subscribe('chat:*', (_d, channel) => received.push(`wild ${channel}`))
    await subscribed('chat:message')

    await reconnect(clientSocket)
    await subscribed('chat:message')
    await subscribed('chat:*')
    const other = await b.connect()
    await other.emitWithAck('event:publish', { channel: 'chat:message', data: 1 })

    await vi.waitFor(() => expect(received.sort()).toEqual(['chat:message', 'wild chat:message']))
  })

  it('unsubscribes everything and stops listening when the scope is disposed', async () => {
    await setup()
    const received: unknown[] = []
    events().subscribe('dispose-test', data => received.push(data))
    await subscribed('dispose-test')

    scope.stop()

    await vi.waitFor(() => expect(b.io.sockets.adapter.rooms.has('event:dispose-test')).toBe(false))
    const other = await b.connect()
    await other.emitWithAck('event:publish', { channel: 'dispose-test', data: 'nope' })
    await flush(clientSocket)
    expect(received).toEqual([])
    // A reconnect must not bring the disposed subscription back.
    await reconnect(clientSocket)
    await flush(clientSocket)
    expect(b.io.sockets.adapter.rooms.has('event:dispose-test')).toBe(false)
  })

  // --- Middleware ---

  it('middleware can block events from reaching subscribers', async () => {
    await setup()
    const blockAll: EventMiddleware = () => {}
    const received: unknown[] = []
    const e = events({ middleware: [blockAll] })
    e.subscribe('blocked-channel', data => received.push(data))
    await subscribed('blocked-channel')

    await e.publish('blocked-channel', { msg: 'should be blocked' }, { includeSelf: true })
    await flush(clientSocket)

    expect(received).toEqual([])
  })

  it('middleware can transform event data before subscribers receive it', async () => {
    await setup()
    const transform: EventMiddleware = (event, next) => {
      event.data = { ...(event.data as object), transformed: true }
      next()
    }
    const received: unknown[] = []
    const e = events({ middleware: [transform] })
    e.subscribe('transform-channel', data => received.push(data))
    await subscribed('transform-channel')

    await e.publish('transform-channel', { original: true }, { includeSelf: true })

    await vi.waitFor(() => expect(received).toEqual([{ original: true, transformed: true }]))
  })

  it('middleware runs in order and each must call next to continue', async () => {
    await setup()
    const order: number[] = []
    const first: EventMiddleware = (_event, next) => {
      order.push(1)
      next()
    }
    const second: EventMiddleware = (_event, next) => {
      order.push(2)
      next()
    }
    const received: unknown[] = []
    const e = events({ middleware: [first, second] })
    e.subscribe('ordered-channel', data => received.push(data))
    await subscribed('ordered-channel')

    await e.publish('ordered-channel', { msg: 'test' }, { includeSelf: true })

    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(order).toEqual([1, 2])
  })

  it('type-safe event map constrains publish and subscribe at runtime', async () => {
    interface AppEvents {
      'user:login': { userId: string }
      'user:logout': { userId: string }
    }
    await setup()
    const received: unknown[] = []
    const e = events<AppEvents>()
    e.subscribe('user:login', data => received.push(data))
    await subscribed('user:login')

    await e.publish('user:login', { userId: 'abc' }, { includeSelf: true })

    await vi.waitFor(() => expect(received).toEqual([{ userId: 'abc' }]))
  })
})
