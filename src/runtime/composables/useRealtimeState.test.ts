import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import type { Socket } from 'socket.io-client'
import { flush, type Booted } from '../../../test/plugin-harness'
import { realtimeEnv, reconnect } from '../../../test/composable-utils'
import { useRealtimeState, type useRealtimeStateOptions } from './useRealtimeState'

let clientSocket: Socket
vi.mock('#app', () => ({
  useNuxtApp: () => ({
    $realtimeSocket: clientSocket,
  }),
  useRuntimeConfig: () => ({
    public: { nuxtRealtime: { logging: { level: 'silent' } } },
  }),
}))

const denyWrites = [(ctx: { deny: (why: string) => void }) => ctx.deny('read-only')]

describe('useRealtimeState', () => {
  const env = realtimeEnv()
  let b: Booted
  let scope: EffectScope

  const setup = async (opts: Parameters<typeof env.boot>[0] = {}) => {
    b = await env.boot(opts)
    clientSocket = await env.client()
  }
  const mount = <T>(fn: () => T) => scope.run(fn)!
  const state = <T>(key: string, defaultValue: T, options?: useRealtimeStateOptions) => mount(() => useRealtimeState<T>(key, defaultValue, options))
  /** A ready state: initial fetch done and the server has this connection subscribed to the key. */
  const ready = async <T>(key: string, defaultValue: T, options?: useRealtimeStateOptions) => {
    const s = state(key, defaultValue, options)
    await vi.waitFor(() => expect(b.io.sockets.adapter.rooms.get(`key:${key}`)?.has(clientSocket.id!)).toBe(true))
    expect(s.loading.value).toBe(false)
    return s
  }

  beforeEach(() => {
    scope = effectScope()
  })

  afterEach(async () => {
    scope.stop()
    await env.close()
  })

  describe('immediate sync', () => {
    it('fetches the initial value, keeping the default when the server has none', async () => {
      await setup()
      const data = state('test-key', 'default-value')

      expect(data.loading.value).toBe(true)
      await vi.waitFor(() => expect(data.loading.value).toBe(false))

      expect(data.value).toBe('default-value')
    })

    it('server value overrides the default', async () => {
      await setup()
      await b.storage.setItem('override-key', 'server-value')
      const data = state('override-key', 'default-value')

      expect(data.value).toBe('default-value')
      await vi.waitFor(() => expect(data.value).toBe('server-value'))
      expect(data.loading.value).toBe(false)
    })

    it('fetches an existing value without a default', async () => {
      await setup()
      await b.storage.setItem('existing-key', 'server-value')
      const data = mount(() => useRealtimeState<string>('existing-key'))

      await vi.waitFor(() => expect(data.value).toBe('server-value'))
    })

    it('writes to the server and updates optimistically', async () => {
      await setup()
      const data = await ready('test-key-2', 'initial')

      data.value = 'updated'

      expect(data.value).toBe('updated')
      await vi.waitFor(async () => expect(await b.storage.getItem('test-key-2')).toBe('updated'))
    })

    it('receives updates from other clients', async () => {
      await setup()
      const data = await ready<string>('shared-key', 'initial')
      const other = await b.connect()

      await other.emitWithAck('storage:set', { key: 'shared-key', value: 'from-another-client' })

      await vi.waitFor(() => expect(data.value).toBe('from-another-client'))
    })

    it('rolls back to the last confirmed value when the server denies the write', async () => {
      await setup({ hooks: { 'nuxt-realtime:canWrite': denyWrites } })
      const data = await ready('denied-key', 'initial')

      data.value = 'rejected'

      expect(data.value).toBe('rejected')
      await vi.waitFor(() => expect(data.value).toBe('initial'))
      expect(await b.storage.getItem('denied-key')).toBeNull()
    })

    it('rolls back when the server never acks the write', async () => {
      await setup()
      const data = await ready('timeout-key', 'initial', { updateTimeout: 50 })
      b.hooks['nuxt-realtime:canWrite'] = [() => new Promise(() => {})]

      data.value = 'lost'

      await vi.waitFor(() => expect(data.value).toBe('initial'))
    })

    it('rolls back to the last value the server confirmed, not the default', async () => {
      await setup()
      const data = await ready('rollback-confirmed', 'default')
      data.value = 'confirmed'
      await vi.waitFor(async () => expect(await b.storage.getItem('rollback-confirmed')).toBe('confirmed'))
      b.hooks['nuxt-realtime:canWrite'] = denyWrites

      data.value = 'rejected'

      await vi.waitFor(() => expect(data.value).toBe('confirmed'))
    })

    it('with optimisticUpdates:false only shows the value once the server confirmed it', async () => {
      await setup()
      const data = await ready('pessimistic', 'initial', { optimisticUpdates: false })

      data.value = 'confirmed'

      expect(data.value).toBe('initial')
      await vi.waitFor(() => expect(data.value).toBe('confirmed'))
    })

    it('with optimisticUpdates:false a denied write leaves the value untouched', async () => {
      await setup({ hooks: { 'nuxt-realtime:canWrite': denyWrites } })
      const data = await ready('pessimistic-denied', 'initial', { optimisticUpdates: false })

      data.value = 'rejected'
      await flush(clientSocket)

      expect(data.value).toBe('initial')
    })

    it('refresh() refetches the value from the server', async () => {
      await setup()
      const data = await ready('refresh-key', 'initial')
      await b.storage.setItem('refresh-key', 'changed-behind-its-back')

      data.refresh()

      expect(data.loading.value).toBe(true)
      await vi.waitFor(() => expect(data.value).toBe('changed-behind-its-back'))
      expect(data.loading.value).toBe(false)
    })
  })

  describe('connection', () => {
    it('queues a write made while disconnected and flushes it on reconnect', async () => {
      await setup()
      const data = await ready('offline-key', 'initial')
      clientSocket.disconnect()

      data.value = 'written offline'
      expect(await b.storage.getItem('offline-key')).toBeNull()
      clientSocket.connect()

      await vi.waitFor(async () => expect(await b.storage.getItem('offline-key')).toBe('written offline'))
    })

    it('resubscribes after a reconnect and keeps receiving updates', async () => {
      await setup()
      const data = await ready<string>('reconnect-key', 'initial')
      const other = await b.connect()

      await reconnect(clientSocket)
      await other.emitWithAck('storage:set', { key: 'reconnect-key', value: 'after reconnect' })

      await vi.waitFor(() => expect(data.value).toBe('after reconnect'))
    })

    it('fetches the value again on reconnect', async () => {
      await setup()
      const data = await ready<string>('refetch-key', 'initial')
      await b.storage.setItem('refetch-key', 'changed while away')

      await reconnect(clientSocket)

      await vi.waitFor(() => expect(data.value).toBe('changed while away'))
    })
  })

  describe('dispose', () => {
    it('unsubscribes and ignores later updates', async () => {
      await setup()
      const data = await ready<string>('dispose-key', 'initial')
      const other = await b.connect()

      scope.stop()
      await vi.waitFor(() => expect(b.io.sockets.adapter.rooms.get('key:dispose-key')?.has(clientSocket.id!)).toBeFalsy())
      await other.emitWithAck('storage:set', { key: 'dispose-key', value: 'late' })
      await flush(clientSocket)

      expect(data.value).toBe('initial')
    })

    it('does not subscribe when disposed before the initial fetch answered', async () => {
      await setup()
      const data = state<string>('early-dispose', 'initial')

      scope.stop()
      await vi.waitFor(() => expect(data.loading.value).toBe(false))
      await flush(clientSocket)
      const other = await b.connect()
      await other.emitWithAck('storage:set', { key: 'early-dispose', value: 'late' })
      await flush(clientSocket)

      expect(b.io.sockets.adapter.rooms.get('key:early-dispose')?.has(clientSocket.id!)).toBeFalsy()
      expect(data.value).toBe('initial')
    })

    it('drops a pending debounced write', async () => {
      await setup()
      const data = await ready('dropped-debounce', 'initial', { sync: 'debounced', debounceMs: 50 })

      data.value = 'never sent'
      scope.stop()
      // Proving a write never happens takes waiting out the debounce.
      await new Promise(resolve => setTimeout(resolve, 150))
      await flush(clientSocket)

      expect(await b.storage.getItem('dropped-debounce')).toBeNull()
    })
  })

  describe('debounced sync', () => {
    it('buffers rapid changes and only sends the last value', async () => {
      const writes: unknown[] = []
      await setup({ hooks: { 'nuxt-realtime:canWrite': [(ctx: { value: unknown }) => void writes.push(ctx.value)] } })
      const data = await ready('debounce-key', 'initial', { sync: 'debounced', debounceMs: 50 })

      data.value = 'a'
      data.value = 'b'
      data.value = 'c'

      expect(data.value).toBe('c')
      expect(writes).toEqual([])
      await vi.waitFor(() => expect(writes).toEqual(['c']))
      await flush(clientSocket)
      expect(writes).toEqual(['c'])
    })

    it('restarts the debounce window on each new value', async () => {
      const writes: Array<{ value: unknown, at: number }> = []
      await setup({ hooks: { 'nuxt-realtime:canWrite': [(ctx: { value: unknown }) => void writes.push({ value: ctx.value, at: Date.now() })] } })
      const data = await ready('debounce-reset-key', 'initial', { sync: 'debounced', debounceMs: 150 })

      data.value = 'first'
      await new Promise(resolve => setTimeout(resolve, 100))
      const secondSetAt = Date.now()
      data.value = 'second'

      await vi.waitFor(() => expect(writes.map(w => w.value)).toEqual(['second']))
      expect(writes[0]!.at - secondSetAt).toBeGreaterThanOrEqual(140)
    })

    it('rolls back to the pre-debounce value when the write is denied', async () => {
      await setup({ hooks: { 'nuxt-realtime:canWrite': denyWrites } })
      const data = await ready('debounce-denied', 'initial', { sync: 'debounced', debounceMs: 10 })

      data.value = 'rejected'

      await vi.waitFor(() => expect(data.value).toBe('initial'))
    })
  })

  describe('manual sync', () => {
    it('does not sync to the server on value change', async () => {
      await setup()
      const data = await ready('manual-key', 'initial', { sync: 'manual' })

      data.value = 'changed'
      await flush(clientSocket)

      expect(data.value).toBe('changed')
      expect(await b.storage.getItem('manual-key')).toBeNull()
    })

    it('marks isDirty when value changes', async () => {
      await setup()
      const data = await ready('dirty-key', 'initial', { sync: 'manual' })
      expect(data.isDirty.value).toBe(false)

      data.value = 'changed'

      expect(data.isDirty.value).toBe(true)
    })

    it('syncs to the server and clears isDirty when sync() is called', async () => {
      await setup()
      const data = await ready('sync-call-key', 'initial', { sync: 'manual' })
      data.value = 'updated'
      expect(data.isDirty.value).toBe(true)

      data.sync()

      await vi.waitFor(() => expect(data.isDirty.value).toBe(false))
      expect(await b.storage.getItem('sync-call-key')).toBe('updated')
    })

    it('keeps the local value and isDirty when a manual sync is denied', async () => {
      await setup({ hooks: { 'nuxt-realtime:canWrite': denyWrites } })
      const data = await ready('manual-denied', 'initial', { sync: 'manual' })
      data.value = 'local'

      data.sync()
      await flush(clientSocket)

      expect(data.value).toBe('local')
      expect(data.isDirty.value).toBe(true)
    })

    it('clears isDirty when the server broadcasts an update', async () => {
      await setup()
      const data = await ready<string>('conflict-key', 'initial', { sync: 'manual' })
      data.value = 'local-change'
      expect(data.isDirty.value).toBe(true)
      const other = await b.connect()

      await other.emitWithAck('storage:set', { key: 'conflict-key', value: 'server-value' })

      await vi.waitFor(() => expect(data.value).toBe('server-value'))
      expect(data.isDirty.value).toBe(false)
    })

    it('isDirty starts as false', async () => {
      await setup()
      expect(state('fresh-key', 'initial', { sync: 'manual' }).isDirty.value).toBe(false)
    })
  })
})
