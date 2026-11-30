import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import type { Socket } from 'socket.io-client'
import { flush, type Booted } from '../../../test/plugin-harness'
import { realtimeEnv, reconnect } from '../../../test/composable-utils'
import { useRealtimeLockRoom } from './useRealtimeLockRoom'
import { useRealtimeLock } from './useRealtimeLock'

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

describe('useRealtimeLockRoom', () => {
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
    await env.close()
  })

  it('fetches the initial snapshot on subscribe', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'conn-1' })
    await other.emitWithAck('lock:claim', { key: 'doc-1', room: 'project-42', ownerInfo: 'Alice' })

    const { locks } = mount(() => useRealtimeLockRoom('project-42'))

    await vi.waitFor(() => expect(locks.value).toEqual({ 'doc-1': { owner: 'conn-1', ownerInfo: 'Alice' } }))
  })

  it('applies a live claim diff for the subscribed room', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'conn-2' })
    const { locks } = mount(() => useRealtimeLockRoom('project-42'))
    await flush(clientSocket)

    await other.emitWithAck('lock:claim', { key: 'doc-2', room: 'project-42', ownerInfo: 'Bob' })

    await vi.waitFor(() => expect(locks.value).toEqual({ 'doc-2': { owner: 'conn-2', ownerInfo: 'Bob' } }))
  })

  it('removes a key from the snapshot on a release diff', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'conn-1' })
    await other.emitWithAck('lock:claim', { key: 'doc-1', room: 'project-42' })
    const { locks } = mount(() => useRealtimeLockRoom('project-42'))
    await vi.waitFor(() => expect(Object.keys(locks.value)).toEqual(['doc-1']))

    await other.emitWithAck('lock:release', { key: 'doc-1' })

    await vi.waitFor(() => expect(locks.value).toEqual({}))
  })

  it('ignores a lock:changed that reaches the socket for a lock tagged with a different room', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'conn-9' })
    // The socket also watches this one key, so it does receive that lock's change, with room 'other-room'.
    const watched = mount(() => useRealtimeLock('doc-9'))
    const { locks } = mount(() => useRealtimeLockRoom('project-42'))
    await flush(clientSocket)

    await other.emitWithAck('lock:claim', { key: 'doc-9', room: 'other-room' })

    await vi.waitFor(() => expect(watched.locked.value).toBe(true))
    expect(locks.value).toEqual({})
  })

  it('stays empty when the server denies joining the room', async () => {
    await setup({ hooks: { 'nuxt-realtime:canJoinRoom': [(ctx: { roomId: string, deny: () => void }) => {
      if (ctx.roomId === 'secret') ctx.deny()
    }] } })
    const other = await b.connect({ connectionId: 'conn-1' })
    await other.emitWithAck('lock:claim', { key: 'doc-1', room: 'allowed' })
    const { locks } = mount(() => useRealtimeLockRoom('secret'))
    await flush(clientSocket)
    await other.emitWithAck('lock:claim', { key: 'doc-2', room: 'secret' })
    await flush(clientSocket)

    expect(locks.value).toEqual({})
  })

  it('resubscribes after a reconnect and keeps following the room', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'conn-1' })
    const { locks } = mount(() => useRealtimeLockRoom('project-42'))
    await flush(clientSocket)

    await reconnect(clientSocket)
    await other.emitWithAck('lock:claim', { key: 'doc-1', room: 'project-42' })

    await vi.waitFor(() => expect(Object.keys(locks.value)).toEqual(['doc-1']))
  })

  it('stops following the room after the scope is disposed', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'conn-1' })
    const { locks } = mount(() => useRealtimeLockRoom('project-42'))
    await flush(clientSocket)

    scope.stop()
    await flush(clientSocket)
    await other.emitWithAck('lock:claim', { key: 'doc-1', room: 'project-42' })
    await flush(clientSocket)

    expect(locks.value).toEqual({})
  })
})
