import { useNuxtApp } from '#app'
import type { Socket } from 'socket.io-client'
import { onUnmounted, readonly, ref, type Ref } from 'vue'

export type ConnectionStatus = 'connected' | 'disconnected' | 'connecting' | 'reconnecting'

export interface UseRealtimeConnectionOptions {
  onConnected?: () => void
  onDisconnected?: (reason: string) => void
  onReconnecting?: (attempt: number) => void
  onReconnected?: (attempt: number) => void
  onReconnectFailed?: () => void
  onError?: (error: Error) => void
}

export interface UseRealtimeConnectionReturn {
  // Reactive state
  connected: Readonly<Ref<boolean>>
  status: Readonly<Ref<ConnectionStatus>>
  attempt: Readonly<Ref<number | undefined>>

  /**
   * Stable id sent to the server as the lock owner
   */
  connectionId: Readonly<Ref<string | undefined>>

  // Methods
  connect: () => void
  disconnect: () => void

  // Raw socket
  socket: Socket | null
}

export function useRealtimeConnection(options: UseRealtimeConnectionOptions = {}): UseRealtimeConnectionReturn {
  const socket = import.meta.client ? useNuxtApp().$realtimeSocket : null
  const connectionId = import.meta.client ? useNuxtApp().$realtimeConnectionId : ref<string | undefined>(undefined)

  // State
  const connected = ref<boolean>(socket?.connected ?? false)
  const status = ref<ConnectionStatus>(connected.value ? 'connected' : 'disconnected')
  const attempt = ref<number | undefined>(undefined)

  if (socket) {
    // `active` is false once the socket has been manually disconnected (or the
    // server sent a forced disconnect), meaning it won't try to reconnect.
    if (!socket.connected && socket.active) {
      status.value = 'connecting'
    }

    // Socket event handlers
    const onConnect = () => {
      connected.value = true
      status.value = 'connected'
      options.onConnected?.()
    }
    const onDisconnect = (reason: Socket.DisconnectReason) => {
      connected.value = false
      status.value = 'disconnected'
      options.onDisconnected?.(reason)
    }
    const onConnectError = (error: Error) => options.onError?.(error)

    // Manager event handlers
    const manager = socket.io
    const onReconnectFailed = () => options.onReconnectFailed?.()
    const onReconnectError = (error: Error) => options.onError?.(error)
    const onReconnect = (attemptNumber: number) => {
      attempt.value = undefined
      status.value = 'connected'
      options.onReconnected?.(attemptNumber)
    }
    const onReconnectAttempt = (attemptNumber: number) => {
      attempt.value = attemptNumber
      status.value = 'reconnecting'
      options.onReconnecting?.(attemptNumber)
    }

    // The plugin stopped retrying refused credentials. socket.disconnect() emits no `disconnect` when
    // the socket never connected, so the status would stay `reconnecting`.
    const offUnauthorized = useNuxtApp().hook('nuxt-realtime:unauthorized', () => {
      connected.value = false
      status.value = 'disconnected'
      attempt.value = undefined
    })

    // Register socket events
    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('connect_error', onConnectError)

    // Register manager events
    manager.on('reconnect_failed', onReconnectFailed)
    manager.on('reconnect_error', onReconnectError)
    manager.on('reconnect', onReconnect)
    manager.on('reconnect_attempt', onReconnectAttempt)

    onUnmounted(() => {
      offUnauthorized()
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('connect_error', onConnectError)

      manager.off('reconnect_failed', onReconnectFailed)
      manager.off('reconnect_error', onReconnectError)
      manager.off('reconnect', onReconnect)
      manager.off('reconnect_attempt', onReconnectAttempt)
    })
  }

  return {
    connected,
    status,
    attempt,
    connectionId: readonly(connectionId),

    connect: () => socket?.connect(),
    disconnect: () => socket?.disconnect(),

    socket,
  }
}
