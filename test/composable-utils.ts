import { vi } from 'vitest'
import { io as ioClient, type Socket } from 'socket.io-client'
import { bootPlugin, type BootOptions, type Booted } from './plugin-harness'

/**
 * Boots the real server plugin and hands out reconnecting clients like plugin.client.ts creates
 * (including the connectionId/secret handshake), so composables run against the real protocol.
 */
export function realtimeEnv() {
  let booted: Booted | undefined
  const sockets = new Set<Socket>()
  return {
    async boot(opts: BootOptions = {}) {
      return (booted = await bootPlugin(opts))
    },
    async client(auth?: Record<string, unknown>) {
      let secret: string | undefined
      const socket = ioClient(booted!.url, {
        transports: ['polling'],
        forceNew: true,
        reconnectionDelay: 10,
        reconnectionDelayMax: 20,
        auth: cb => cb(secret ? { ...auth, connectionSecret: secret } : (auth ?? {})),
      })
      socket.on('connection:identity', (identity: { secret: string }) => {
        secret = identity.secret
      })
      sockets.add(socket)
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve())
        socket.once('connect_error', reject)
      })
      return socket
    },
    async close() {
      sockets.forEach(s => s.close())
      sockets.clear()
      await booted?.close()
      booted = undefined
    },
  }
}

/** Kills the transport and resolves once socket.io has reconnected on its own. */
export async function reconnect(socket: Socket): Promise<void> {
  const back = new Promise<void>(resolve => socket.once('disconnect', () => socket.once('connect', () => resolve())))
  socket.io.engine.close()
  await back
}

/**
 * Lets vi.advanceTimersByTimeAsync fire this socket's ack timeouts (socket.io captures the native
 * setTimeout at construction, so faking the global alone has no effect). Other timers stay real.
 */
export function fakeAckTimeouts(socket: Socket): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  Object.assign(socket.io, {
    setTimeoutFn: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
    clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
  })
}
