import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import type { Socket } from 'socket.io-client'
import { collect, flush, type Booted } from '../../../test/plugin-harness'
import { fakeAckTimeouts, realtimeEnv, reconnect } from '../../../test/composable-utils'
import { useRealtimeLock } from './useRealtimeLock'

let clientSocket: Socket
let connectionIdRef: { value: string }
vi.mock('#app', () => ({
  useNuxtApp: () => ({
    $realtimeSocket: clientSocket,
    $realtimeConnectionId: connectionIdRef,
  }),
  useRuntimeConfig: () => ({
    public: { nuxtRealtime: { logging: { level: 'silent' } } },
  }),
}))

describe('useRealtimeLock', () => {
  const env = realtimeEnv()
  let b: Booted
  let scope: EffectScope

  const setup = async (opts: Parameters<typeof env.boot>[0] = {}) => {
    b = await env.boot(opts)
    clientSocket = await env.client({ connectionId: 'me' })
    connectionIdRef = { value: 'me' }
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

  it('starts unlocked and not owned', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-1'))
    await flush(clientSocket)

    expect(lock.locked.value).toBe(false)
    expect(lock.ownedByMe.value).toBe(false)
  })

  it('claim() succeeds when free and marks ownedByMe and locked', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-2'))

    expect(await lock.claim()).toBe(true)
    expect(lock.ownedByMe.value).toBe(true)
    expect(lock.locked.value).toBe(true)
  })

  it('claim() is idempotent for the same client', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-3'))
    await lock.claim()

    expect(await lock.claim()).toBe(true)
    expect(lock.ownedByMe.value).toBe(true)
  })

  it('release() clears ownedByMe and locked', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-4'))
    await lock.claim()
    await lock.release()

    expect(lock.ownedByMe.value).toBe(false)
    expect(lock.locked.value).toBe(false)
  })

  it('release() on a lock this client does not own leaves the holder and local state alone', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-4b' })
    const lock = mount(() => useRealtimeLock('doc-4b'))
    await vi.waitFor(() => expect(lock.locked.value).toBe(true))

    await expect(lock.release()).resolves.toBeUndefined()

    expect(lock.ownedByMe.value).toBe(false)
    expect(lock.locked.value).toBe(true)
  })

  it('reflects a lock already held by another client as locked but not owned', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-5' })

    const lock = mount(() => useRealtimeLock('doc-5'))

    await vi.waitFor(() => expect(lock.locked.value).toBe(true))
    expect(lock.ownedByMe.value).toBe(false)
  })

  it('claim() fails when the lock is held by another client', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-6' })

    const lock = mount(() => useRealtimeLock('doc-6'))
    const owned = await lock.claim()

    expect(owned).toBe(false)
    expect(lock.locked.value).toBe(true)
    expect(lock.ownedByMe.value).toBe(false)
  })

  it('claim() resolves false and changes nothing when the server denies the claim', async () => {
    await setup({ hooks: { 'nuxt-realtime:canJoinRoom': [(ctx: { deny: (why: string) => void }) => ctx.deny('no')] } })
    const lock = mount(() => useRealtimeLock('doc-denied', { room: 'closed' }))

    expect(await lock.claim()).toBe(false)
    expect(lock.ownedByMe.value).toBe(false)
    expect(lock.locked.value).toBe(false)
  })

  it('claim() resolves false when the server never acks', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-timeout'))
    await flush(clientSocket)
    b.hooks['nuxt-realtime:canSubscribe'] = [() => new Promise(() => {})]

    fakeAckTimeouts(clientSocket)
    const claim = lock.claim()
    await vi.advanceTimersByTimeAsync(5000)

    expect(await claim).toBe(false)
    expect(lock.ownedByMe.value).toBe(false)
  })

  it('reacts to another client releasing the lock', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-7' })
    const lock = mount(() => useRealtimeLock('doc-7'))
    await vi.waitFor(() => expect(lock.locked.value).toBe(true))

    await other.emitWithAck('lock:release', { key: 'doc-7' })

    await vi.waitFor(() => expect(lock.locked.value).toBe(false))
  })

  it('releases an owned lock when the scope is disposed', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-8'))
    await lock.claim()
    const other = await b.connect({ connectionId: 'other' })

    scope.stop()

    await vi.waitFor(async () => expect((await other.emitWithAck('lock:claim', { key: 'doc-8' })).owned).toBe(true))
  })

  it('leaves another client\'s lock alone when a non-owner scope is disposed', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-9' })
    const lock = mount(() => useRealtimeLock('doc-9'))
    await vi.waitFor(() => expect(lock.locked.value).toBe(true))

    scope.stop()
    await flush(clientSocket)

    const state = await b.connect().then(s => s.emitWithAck('lock:subscribe', 'doc-9'))
    expect(state.owner).toBe('other')
  })

  it('releases the lock when the scope is disposed while claim() is still in flight', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-inflight'))
    await flush(clientSocket)
    const other = await b.connect({ connectionId: 'other' })

    const claim = lock.claim()
    scope.stop()
    await claim

    await vi.waitFor(async () => expect((await other.emitWithAck('lock:claim', { key: 'doc-inflight' })).owned).toBe(true))
  })

  it('stops reacting to lock changes after the scope is disposed', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    const lock = mount(() => useRealtimeLock('doc-disposed'))
    await flush(clientSocket)
    scope.stop()

    await other.emitWithAck('lock:claim', { key: 'doc-disposed' })
    await flush(clientSocket)

    expect(lock.locked.value).toBe(false)
  })

  it('broadcasts ownerInfo passed to claim, and reflects it for other clients', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-10', { ownerInfo: 'Alice' }))
    await lock.claim()
    expect(lock.ownerInfo.value).toBe('Alice')

    const other = await b.connect()
    const state = await other.emitWithAck('lock:subscribe', 'doc-10')

    expect(state.ownerInfo).toBe('Alice')
  })

  it('supports an arbitrary JSON-serializable ownerInfo shape via the generic', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock<{ name: string, avatarUrl: string }>('doc-11', {
      ownerInfo: { name: 'Alice', avatarUrl: '/alice.png' },
    }))
    await lock.claim()

    expect(lock.ownerInfo.value).toEqual({ name: 'Alice', avatarUrl: '/alice.png' })
  })

  it('calls onReleased with changed:true when the release says the value changed', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-12' })
    const onReleased = vi.fn()
    mount(() => useRealtimeLock('doc-12', { onReleased }))
    await flush(clientSocket)

    await other.emitWithAck('lock:release', { key: 'doc-12', changed: true })

    await vi.waitFor(() => expect(onReleased).toHaveBeenCalledWith({ changed: true }))
  })

  it('calls onReleased with changed:false when the release does not follow a value change', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    await other.emitWithAck('lock:claim', { key: 'doc-13' })
    const onReleased = vi.fn()
    mount(() => useRealtimeLock('doc-13', { onReleased }))
    await flush(clientSocket)

    await other.emitWithAck('lock:release', { key: 'doc-13' })

    await vi.waitFor(() => expect(onReleased).toHaveBeenCalledWith({ changed: false }))
  })

  it('ownedByMe tracks the stable connectionId rather than socket.id', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-14'))

    expect(await lock.claim()).toBe(true)
    expect(lock.ownedByMe.value).toBe(true)
    expect(clientSocket.id).not.toBe('me')
  })

  it('release() passes meta through to other clients\' lock:changed', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-15'))
    await lock.claim()
    const other = await b.connect()
    const received = collect(other, 'lock:changed')
    await other.emitWithAck('lock:subscribe', 'doc-15')

    await lock.release({ meta: { savedAt: 123 } })

    await vi.waitFor(() => expect(received).toEqual([{ key: 'doc-15', owner: null, changed: false, meta: { savedAt: 123 } }]))
  })

  it('release() keeps local state when the release fails', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-release-fails'))
    await lock.claim()
    // The server errors while releasing (it reads the lock's room from storage first).
    vi.spyOn(b.internal, 'getItem').mockRejectedValueOnce(new Error('storage down'))

    await lock.release()

    expect(lock.ownedByMe.value).toBe(true)
    expect(lock.locked.value).toBe(true)
  })

  it('forceRelease() is denied by default and does not clear local state', async () => {
    await setup()
    const lock = mount(() => useRealtimeLock('doc-16'))
    await lock.claim()

    expect(await lock.forceRelease()).toBe(false)
    expect(lock.ownedByMe.value).toBe(true)
  })

  it('forceRelease() succeeds and clears local state when the server allows it', async () => {
    await setup({ hooks: { 'nuxt-realtime:canForceRelease': [(ctx: { allow: boolean }) => {
      ctx.allow = true
    }] } })
    const lock = mount(() => useRealtimeLock('doc-17'))
    await lock.claim()

    expect(await lock.forceRelease()).toBe(true)
    expect(lock.ownedByMe.value).toBe(false)
    expect(lock.locked.value).toBe(false)
  })

  it('resubscribes after a reconnect and keeps following lock changes', async () => {
    await setup()
    const other = await b.connect({ connectionId: 'other' })
    const lock = mount(() => useRealtimeLock('doc-reconnect'))
    await flush(clientSocket)

    await reconnect(clientSocket)
    await other.emitWithAck('lock:claim', { key: 'doc-reconnect', ownerInfo: 'Bob' })

    await vi.waitFor(() => expect(lock.locked.value).toBe(true))
    expect(lock.ownerInfo.value).toBe('Bob')
  })
})
