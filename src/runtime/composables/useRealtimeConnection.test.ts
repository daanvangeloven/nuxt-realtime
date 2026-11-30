import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope, ref, type EffectScope } from 'vue'
import { io as ioClient, type Socket } from 'socket.io-client'
import { realtimeEnv, reconnect } from '../../../test/composable-utils'
import { useRealtimeConnection, type UseRealtimeConnectionOptions } from './useRealtimeConnection'

let clientSocket: Socket
let connectionIdRef: { value: string | undefined }
vi.mock('#app', () => ({
  useNuxtApp: () => ({
    $realtimeSocket: clientSocket,
    $realtimeConnectionId: connectionIdRef,
  }),
}))

describe('useRealtimeConnection', () => {
  const env = realtimeEnv()
  let scope: EffectScope
  const mount = (options?: UseRealtimeConnectionOptions) => scope.run(() => useRealtimeConnection(options))!

  beforeEach(() => {
    scope = effectScope()
    connectionIdRef = ref<string | undefined>(undefined)
  })

  afterEach(async () => {
    scope.stop()
    clientSocket?.close()
    await env.close()
  })

  it('is connected right away when the socket already is', async () => {
    await env.boot()
    clientSocket = await env.client()

    const { connected, status, attempt } = mount()

    expect(connected.value).toBe(true)
    expect(status.value).toBe('connected')
    expect(attempt.value).toBeUndefined()
  })

  it('is connecting while the socket is still on its way, then connected', async () => {
    const b = await env.boot()
    clientSocket = ioClient(b.url, { transports: ['polling'] })
    const onConnected = vi.fn()

    const { connected, status } = mount({ onConnected })

    expect(status.value).toBe('connecting')
    expect(connected.value).toBe(false)
    await vi.waitFor(() => expect(status.value).toBe('connected'))
    expect(connected.value).toBe(true)
    expect(onConnected).toHaveBeenCalledOnce()
  })

  it('is disconnected after a manual disconnect and reports the reason', async () => {
    await env.boot()
    clientSocket = await env.client()
    const onDisconnected = vi.fn()
    const { connected, status, disconnect } = mount({ onDisconnected })

    disconnect()

    expect(status.value).toBe('disconnected')
    expect(connected.value).toBe(false)
    expect(onDisconnected).toHaveBeenCalledWith('io client disconnect')
  })

  it('is disconnected, not connecting, when the socket was manually disconnected before mounting', async () => {
    await env.boot()
    clientSocket = await env.client()
    clientSocket.disconnect()

    expect(mount().status.value).toBe('disconnected')
  })

  it('connect() brings a disconnected socket back', async () => {
    await env.boot()
    clientSocket = await env.client()
    const { status, connect, disconnect } = mount()
    disconnect()

    connect()

    await vi.waitFor(() => expect(status.value).toBe('connected'))
  })

  it('goes reconnecting with the attempt number and returns to connected after a dropped connection', async () => {
    await env.boot()
    clientSocket = await env.client()
    const onDisconnected = vi.fn()
    const onReconnecting = vi.fn()
    const onReconnected = vi.fn()
    const { status, attempt, connected } = mount({ onDisconnected, onReconnecting, onReconnected })

    await reconnect(clientSocket)

    expect(onDisconnected).toHaveBeenCalledWith('forced close')
    expect(onReconnecting).toHaveBeenCalledWith(1)
    await vi.waitFor(() => expect(onReconnected).toHaveBeenCalledWith(1))
    expect(status.value).toBe('connected')
    expect(connected.value).toBe(true)
    expect(attempt.value).toBeUndefined()
  })

  it('reports errors and gives up through the callbacks when the server is unreachable', async () => {
    clientSocket = ioClient('http://127.0.0.1:1', { transports: ['polling'], reconnectionAttempts: 2, reconnectionDelay: 10, reconnectionDelayMax: 20 })
    const onError = vi.fn()
    const onReconnecting = vi.fn()
    const onReconnectFailed = vi.fn()

    const { status, attempt, connected } = mount({ onError, onReconnecting, onReconnectFailed })

    await vi.waitFor(() => expect(onReconnectFailed).toHaveBeenCalledOnce())
    expect(onError).toHaveBeenCalled()
    expect(onReconnecting.mock.calls).toEqual([[1], [2]])
    expect(status.value).toBe('reconnecting')
    expect(attempt.value).toBe(2)
    expect(connected.value).toBe(false)
  })

  it('exposes the connectionId the plugin resolved, following later changes', () => {
    clientSocket = ioClient('http://127.0.0.1:1', { autoConnect: false })
    connectionIdRef.value = 'conn-123'

    const { connectionId } = mount()
    expect(connectionId.value).toBe('conn-123')

    connectionIdRef.value = 'conn-456'
    expect(connectionId.value).toBe('conn-456')
  })

  it('removes its listeners when the scope is disposed', async () => {
    await env.boot()
    clientSocket = await env.client()
    const options = { onConnected: vi.fn(), onDisconnected: vi.fn(), onReconnecting: vi.fn(), onReconnected: vi.fn(), onError: vi.fn() }
    const { status } = mount(options)

    scope.stop()
    await reconnect(clientSocket)

    expect(status.value).toBe('connected')
    for (const callback of Object.values(options)) expect(callback).not.toHaveBeenCalled()
  })
})
