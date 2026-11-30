import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import type { Socket } from 'socket.io-client'
import { flush, type Booted } from '../../../test/plugin-harness'
import { fakeAckTimeouts, realtimeEnv, reconnect } from '../../../test/composable-utils'
import { useRealtimePresence } from './useRealtimePresence'
import type { PresenceSnapshot } from '../types'

let clientSocket: Socket
vi.mock('#app', () => ({
  useNuxtApp: () => ({
    $realtimeSocket: clientSocket,
  }),
}))

describe('useRealtimePresence', () => {
  const env = realtimeEnv()
  let b: Booted
  let scope: EffectScope

  const setup = async (opts: Parameters<typeof env.boot>[0] = {}) => {
    b = await env.boot(opts)
    clientSocket = await env.client()
  }
  const mount = <T>(fn: () => T) => scope.run(fn)!
  const snapshotOf = async (room: string) => (await (await b.connect()).emitWithAck('presence:subscribeRoom', room)) as PresenceSnapshot

  beforeEach(() => {
    scope = effectScope()
  })

  afterEach(async () => {
    scope.stop()
    vi.useRealTimers()
    await env.close()
  })

  it('starts empty when no one else is present', async () => {
    await setup()
    const { members } = mount(() => useRealtimePresence('project-42'))
    await flush(clientSocket)

    expect(members.value).toEqual({})
  })

  it('auto-joins when info is given and is visible to other clients', async () => {
    await setup()
    mount(() => useRealtimePresence('project-42', { info: { name: 'Alice' } }))

    await vi.waitFor(async () => expect(Object.values(await snapshotOf('project-42'))).toEqual([{ name: 'Alice' }]))
  })

  it('does not join when no info is given, only observes', async () => {
    await setup()
    mount(() => useRealtimePresence('project-42'))
    await flush(clientSocket)

    expect(await snapshotOf('project-42')).toEqual({})
  })

  it('reflects another client joining the room live', async () => {
    await setup()
    const { members } = mount(() => useRealtimePresence('project-42'))
    await flush(clientSocket)

    const other = await b.connect()
    await other.emitWithAck('presence:join', { room: 'project-42', info: 'Bob' })

    await vi.waitFor(() => expect(Object.values(members.value)).toEqual(['Bob']))
  })

  it('only reflects members of its own room', async () => {
    await setup()
    const { members } = mount(() => useRealtimePresence('project-42'))
    await flush(clientSocket)

    const other = await b.connect()
    await other.emitWithAck('presence:join', { room: 'other-room', info: 'Bob' })
    await flush(clientSocket)

    expect(members.value).toEqual({})
  })

  it('removes a member from members when they leave', async () => {
    await setup()
    const other = await b.connect()
    await other.emitWithAck('presence:join', { room: 'project-42', info: 'Bob' })
    const { members } = mount(() => useRealtimePresence('project-42'))
    await vi.waitFor(() => expect(Object.keys(members.value)).toHaveLength(1))

    await other.emitWithAck('presence:leave', { room: 'project-42' })

    await vi.waitFor(() => expect(members.value).toEqual({}))
  })

  it('shows a member who joins without info as present, not as having left', async () => {
    await setup()
    const observer = mount(() => useRealtimePresence('project-42'))
    await flush(clientSocket)

    const joinerSocket = await env.client()
    const observerSocket = clientSocket
    clientSocket = joinerSocket
    const joiner = mount(() => useRealtimePresence('project-42'))
    clientSocket = observerSocket

    expect(await joiner.join()).toBe(true)

    await vi.waitFor(() => expect(Object.keys(observer.members.value)).toEqual([joinerSocket.id]))
  })

  it('join()/leave() round-trip explicitly', async () => {
    await setup()
    const { join, leave } = mount(() => useRealtimePresence('project-42'))
    expect(await join()).toBe(true)
    expect(Object.keys(await snapshotOf('project-42'))).toHaveLength(1)

    await leave()

    expect(await snapshotOf('project-42')).toEqual({})
  })

  it('join() resolves false when the server denies the room', async () => {
    await setup({ hooks: { 'nuxt-realtime:canJoinRoom': [(ctx: { deny: (why: string) => void }) => ctx.deny('no')] } })
    const { join, members } = mount(() => useRealtimePresence('closed', { info: 'Alice' }))

    expect(await join()).toBe(false)
    await flush(clientSocket)
    expect(members.value).toEqual({})
    b.hooks['nuxt-realtime:canJoinRoom'] = []
    expect(await snapshotOf('closed')).toEqual({})
  })

  it('join() and leave() resolve when the server never acks', async () => {
    await setup()
    const { join, leave } = mount(() => useRealtimePresence('project-42'))
    await flush(clientSocket)
    b.hooks['nuxt-realtime:canJoinRoom'] = [() => new Promise(() => {})]
    fakeAckTimeouts(clientSocket)

    const joined = join()
    const left = leave()
    await vi.advanceTimersByTimeAsync(5000)

    expect(await joined).toBe(false)
    await expect(left).resolves.toBeUndefined()
  })

  it('rejoins and refreshes members after a reconnect', async () => {
    await setup()
    const other = await b.connect()
    const { members } = mount(() => useRealtimePresence('project-42', { info: 'Alice' }))
    await vi.waitFor(async () => expect(Object.keys(await snapshotOf('project-42'))).toHaveLength(1))

    await reconnect(clientSocket)
    await other.emitWithAck('presence:join', { room: 'project-42', info: 'Bob' })

    await vi.waitFor(() => expect(Object.values(members.value)).toEqual(['Bob']))
    expect(Object.values(await snapshotOf('project-42')).sort()).toEqual(['Alice', 'Bob'])
  })

  it('leaves the room and stops observing when the scope is disposed', async () => {
    await setup()
    const observer = await b.connect()
    const changes: unknown[] = []
    observer.on('presence:changed', c => changes.push(c))
    await observer.emitWithAck('presence:subscribeRoom', 'project-42')
    const { members } = mount(() => useRealtimePresence('project-42', { info: 'Alice' }))
    await vi.waitFor(() => expect(changes).toHaveLength(1))

    scope.stop()

    await vi.waitFor(() => expect(changes).toHaveLength(2))
    expect(await snapshotOf('project-42')).toEqual({})
    await observer.emitWithAck('presence:join', { room: 'project-42', info: 'Bob' })
    await flush(clientSocket)
    expect(members.value).toEqual({})
  })
})
