import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import type { Socket } from 'socket.io-client'
import { flush, type Booted } from '../../../test/plugin-harness'
import { fakeAckTimeouts, realtimeEnv } from '../../../test/composable-utils'
import { useRealtimeRoom } from './useRealtimeRoom'

let clientSocket: Socket
vi.mock('#app', () => ({
  useNuxtApp: () => ({
    $realtimeSocket: clientSocket,
    $realtimeConnectionId: { value: undefined },
  }),
  useRuntimeConfig: () => ({
    public: { nuxtRealtime: { logging: { level: 'silent' } } },
  }),
}))

const denyAll = [(ctx: { deny: (why: string) => void }) => ctx.deny('no')]

describe('useRealtimeRoom', () => {
  const env = realtimeEnv()
  let b: Booted
  let scope: EffectScope

  const setup = async (opts: Parameters<typeof env.boot>[0] = {}) => {
    b = await env.boot(opts)
    clientSocket = await env.client()
  }
  const mount = <T>(fn: () => T) => scope.run(fn)!

  beforeEach(() => {
    scope = effectScope()
  })

  afterEach(async () => {
    scope.stop()
    vi.useRealTimers()
    await env.close()
  })

  it('auto-joins the room on setup and reflects it in `joined`', async () => {
    const roomCreated = vi.fn()
    await setup({ hooks: { 'nuxt-realtime:roomCreated': [roomCreated] } })
    const { joined } = mount(() => useRealtimeRoom('project-42'))

    await vi.waitFor(() => expect(joined.value).toBe(true))
    expect(roomCreated).toHaveBeenCalledWith({ roomId: 'project-42' })
  })

  it('stays out of the room and resolves join() false when the server denies it', async () => {
    await setup({ hooks: { 'nuxt-realtime:canJoinRoom': denyAll } })
    const roomCreated = vi.fn()
    b.hooks['nuxt-realtime:roomCreated'] = [roomCreated]
    const { joined, join } = mount(() => useRealtimeRoom('closed'))

    expect(await join()).toBe(false)
    expect(joined.value).toBe(false)
    expect(roomCreated).not.toHaveBeenCalled()
  })

  it('leave() clears `joined` and the room reports empty', async () => {
    const roomEmpty = vi.fn()
    await setup({ hooks: { 'nuxt-realtime:roomEmpty': [roomEmpty] } })
    const { joined, leave } = mount(() => useRealtimeRoom('project-42'))
    await vi.waitFor(() => expect(joined.value).toBe(true))

    await leave()

    expect(joined.value).toBe(false)
    expect(roomEmpty).toHaveBeenCalledWith({ roomId: 'project-42' })
  })

  it('sets `joined` to false when the connection drops', async () => {
    await setup()
    const { joined } = mount(() => useRealtimeRoom('project-42'))
    await vi.waitFor(() => expect(joined.value).toBe(true))

    clientSocket.disconnect()

    expect(joined.value).toBe(false)
  })

  it('rejoins after a reconnect', async () => {
    await setup()
    const { joined } = mount(() => useRealtimeRoom('project-42'))
    await vi.waitFor(() => expect(joined.value).toBe(true))

    clientSocket.io.engine.close()
    await vi.waitFor(() => expect(joined.value).toBe(false))
    await vi.waitFor(() => expect(joined.value).toBe(true))
  })

  it('join() and leave() resolve when the server never acks', async () => {
    await setup()
    const { join, leave } = mount(() => useRealtimeRoom('project-42'))
    await flush(clientSocket)
    b.hooks['nuxt-realtime:canJoinRoom'] = [() => new Promise(() => {})]
    fakeAckTimeouts(clientSocket)

    const joined = join()
    const left = leave()
    await vi.advanceTimersByTimeAsync(5000)

    expect(await joined).toBe(false)
    await expect(left).resolves.toBeUndefined()
  })

  it('leaves the room when the scope is disposed', async () => {
    const roomEmpty = vi.fn()
    await setup({ hooks: { 'nuxt-realtime:roomEmpty': [roomEmpty] } })
    const { joined } = mount(() => useRealtimeRoom('project-42'))
    await vi.waitFor(() => expect(joined.value).toBe(true))

    scope.stop()

    await vi.waitFor(() => expect(roomEmpty).toHaveBeenCalledWith({ roomId: 'project-42' }))
  })

  it('stops tracking connection changes after the scope is disposed', async () => {
    await setup()
    const { joined } = mount(() => useRealtimeRoom('project-42'))
    await vi.waitFor(() => expect(joined.value).toBe(true))
    scope.stop()

    clientSocket.disconnect()

    expect(joined.value).toBe(true)
  })

  it('presence() scopes to this room without needing to pass the room again', async () => {
    await setup()
    const other = await b.connect()
    await other.emitWithAck('presence:join', { room: 'project-42', info: 'Alice' })
    const room = mount(() => useRealtimeRoom('project-42'))

    const { members } = mount(() => room.presence())

    await vi.waitFor(() => expect(Object.values(members.value)).toEqual(['Alice']))
  })

  it('lock() tags the room but locks by key alone: the same key in another room is the same lock', async () => {
    await setup()
    const other = await b.connect()
    const roomA = mount(() => useRealtimeRoom('project-a'))
    const lockA = mount(() => roomA.lock('doc-1'))

    expect(await lockA.claim()).toBe(true)
    const viaRoomB = await other.emitWithAck('lock:claim', { key: 'doc-1', room: 'project-b' })

    expect(viaRoomB.owned).toBe(false)
    const { locks } = mount(() => roomA.locks())
    await vi.waitFor(() => expect(locks.value['doc-1']?.owner).toBe(clientSocket.id))
  })

  it('locks() gives a bulk read-only snapshot of every lock tagged with this room', async () => {
    await setup()
    const room = mount(() => useRealtimeRoom('project-42'))
    await mount(() => room.lock('doc-1', { ownerInfo: 'Alice' })).claim()
    await mount(() => room.lock('doc-2', { ownerInfo: 'Bob' })).claim()

    const { locks } = mount(() => room.locks())

    await vi.waitFor(() => expect(locks.value).toEqual({
      'doc-1': { owner: clientSocket.id, ownerInfo: 'Alice' },
      'doc-2': { owner: clientSocket.id, ownerInfo: 'Bob' },
    }))
  })

  it('state() namespaces the key under the room id', async () => {
    await setup()
    const room = mount(() => useRealtimeRoom('project-42'))
    const count = mount(() => room.state('count', 0))
    await vi.waitFor(() => expect(count.loading.value).toBe(false))

    count.value = 5

    const other = await b.connect()
    await vi.waitFor(async () => expect(await other.emitWithAck('storage:get', 'room:project-42:count')).toBe(5))
  })

  it('events() namespaces the channel under the room id', async () => {
    await setup()
    const other = await b.connect()
    await other.emitWithAck('event:subscribe', 'project-42:chat')
    const received: unknown[] = []
    other.on('event:received', data => received.push(data))
    const room = mount(() => useRealtimeRoom('project-42'))

    await mount(() => room.events()).publish('chat', { text: 'hi' })

    await vi.waitFor(() => expect(received).toEqual([{ channel: 'project-42:chat', data: { text: 'hi' } }]))
  })
})
