import { describe, it, expect, vi } from 'vitest'
import { effectScope } from 'vue'
import { useRealtimeConnection } from './useRealtimeConnection'
import { useRealtimeEvents } from './useRealtimeEvents'
import { useRealtimeLock } from './useRealtimeLock'
import { useRealtimeLockRoom } from './useRealtimeLockRoom'
import { useRealtimePresence } from './useRealtimePresence'
import { useRealtimeRoom } from './useRealtimeRoom'
import { useRealtimeState } from './useRealtimeState'

// On the server there is no socket and no Nuxt app plugin to read it from.
const useNuxtApp = vi.fn()
vi.mock('#app', () => ({
  useNuxtApp: () => useNuxtApp(),
  useRuntimeConfig: () => ({ public: { nuxtRealtime: { logging: { level: 'silent' } } } }),
}))

const inert = <T>(fn: () => T) => {
  const scope = effectScope()
  const result = scope.run(fn)!
  return { result, stop: () => scope.stop() }
}

describe('composables during SSR (no socket)', () => {
  it('never touch the Nuxt app', () => {
    const { stop } = inert(() => useRealtimeLock('k'))
    stop()
    expect(useNuxtApp).not.toHaveBeenCalled()
  })

  it('useRealtimeLock returns an unlocked, unowned lock whose actions do nothing', async () => {
    const { result, stop } = inert(() => useRealtimeLock('k'))

    expect([result.locked.value, result.ownedByMe.value, result.ownerInfo.value]).toEqual([false, false, null])
    expect(await result.claim()).toBe(false)
    expect(await result.forceRelease()).toBe(false)
    await expect(result.release()).resolves.toBeUndefined()
    expect(stop).not.toThrow()
  })

  it('useRealtimeLockRoom returns no locks', () => {
    const { result, stop } = inert(() => useRealtimeLockRoom('room'))

    expect(result.locks.value).toEqual({})
    expect(stop).not.toThrow()
  })

  it('useRealtimePresence returns no members and join/leave do nothing', async () => {
    const { result, stop } = inert(() => useRealtimePresence('room', { info: 'me' }))

    expect(result.members.value).toEqual({})
    expect(await result.join()).toBe(false)
    await expect(result.leave()).resolves.toBeUndefined()
    expect(stop).not.toThrow()
  })

  it('useRealtimeRoom is not joined and its scoped composables are inert too', async () => {
    const { result, stop } = inert(() => useRealtimeRoom('room'))

    expect(result.joined.value).toBe(false)
    expect(await result.join()).toBe(false)
    expect(result.presence().members.value).toEqual({})
    expect(result.locks().locks.value).toEqual({})
    expect(await result.lock('k').claim()).toBe(false)
    expect(result.state('count', 1).value).toBe(1)
    expect(result.events().subscribe('chat', () => {})).toBeTypeOf('function')
    await expect(result.events().publish('chat', 1)).resolves.toBeUndefined()
    expect(stop).not.toThrow()
  })

  it('useRealtimeState keeps its default, is not loading, and ignores writes', () => {
    const { result, stop } = inert(() => useRealtimeState('key', 'default'))

    expect(result.value).toBe('default')
    expect(result.loading.value).toBe(false)
    result.value = 'changed'
    result.sync()
    result.refresh()
    expect(result.value).toBe('default')
    expect(result.isDirty.value).toBe(false)
    expect(stop).not.toThrow()
  })

  it('useRealtimeEvents returns a no-op subscribe and a publish that resolves', async () => {
    const { result, stop } = inert(() => useRealtimeEvents())
    const callback = vi.fn()

    result.subscribe('chat', callback)()
    result.unsubscribe('chat')
    await expect(result.publish('chat', { a: 1 })).resolves.toBeUndefined()
    expect(callback).not.toHaveBeenCalled()
    expect(stop).not.toThrow()
  })

  it('useRealtimeConnection reports disconnected with no socket or id', () => {
    const { result, stop } = inert(() => useRealtimeConnection())

    expect(result.connected.value).toBe(false)
    expect(result.status.value).toBe('disconnected')
    expect(result.connectionId.value).toBeUndefined()
    expect(result.socket).toBeNull()
    expect(() => {
      result.connect()
      result.disconnect()
      stop()
    }).not.toThrow()
  })
})
