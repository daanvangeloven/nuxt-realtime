import type { Server, Socket } from 'socket.io'
import type { Storage, StorageValue } from 'unstorage'
import { decide, type DecideHooks, type Verdict } from './decide'
import { createRateLimiter, isReservedKey, isValidKey, isWithinSize, normalizeStorageKey, type RealtimeLimits } from './guards'
import { touchLease } from './lock'
import type { PubSubDriver } from './pubsub'

export const EVENT_CHANNEL = 'nuxt-realtime:events'
export const BROADCAST_CHANNEL = 'nuxt-realtime:broadcast'

// 'chat:room:message' -> ['event:chat:room:message', 'event:*', 'event:chat:*', 'event:chat:room:*']
export function wildcardRooms(channel: string): string[] {
  const rooms: string[] = [`event:${channel}`, 'event:*']
  const parts = channel.split(':')
  for (let i = 1; i < parts.length; i++) {
    rooms.push(`event:${parts.slice(0, i).join(':')}:*`)
  }
  return rooms
}

type RealtimeHooks = DecideHooks & { callHook: (name: string, ...args: unknown[]) => unknown }

/** What the server plugin shares with `guard()` and `useRealtimeServer()`. */
export interface RealtimeContext {
  io: Server
  hooks: RealtimeHooks
  limits: RealtimeLimits
  authRequired: boolean
  pubsub: PubSubDriver | null
  storage: Storage
  internal: Storage
  logger: { error: (...args: unknown[]) => void }
  instanceId: string
}

interface SocketState {
  withinRate: () => boolean
  ready: Promise<void>
  rejected: () => boolean
  identity: () => string
  writtenKeys: Set<string>
}

let current: RealtimeContext | undefined
const sockets = new WeakMap<Socket, SocketState>()

export function setRealtimeContext(context: RealtimeContext): void {
  current = context
}

function requireContext(): RealtimeContext {
  if (!current) {
    throw new Error('nuxt-realtime: the realtime server is not initialized yet. Call this from a request handler or a hook that runs after startup, not while Nitro plugins are still loading.')
  }
  return current
}

export function registerSocket(socket: Socket, state: Omit<SocketState, 'withinRate'>): SocketState {
  const full = { ...state, withinRate: createRateLimiter(requireContext().limits.maxEventsPerSecond) }
  sockets.set(socket, full)
  return full
}

/** Default: allow, or deny when auth is required. */
export function runGate(socket: Socket, name: string, ctx: object, defaultAllow?: boolean): Promise<Verdict> {
  const c = requireContext()
  return decide(c.hooks, name, { ...ctx, user: socket.data.user as unknown, socket }, defaultAllow ?? !c.authRequired, c.logger)
}

export type GateKind = 'write' | 'publish' | 'subscribe' | 'join'

// `state` and `lock` are built-in only, so guard() doesn't offer them.
const GATES: Record<GateKind | 'state' | 'lock', (name: string, data: unknown) => [string, object]> = {
  write: (name, data) => ['nuxt-realtime:canWrite', { key: name, value: data }],
  publish: (name, data) => ['nuxt-realtime:canPublish', { channel: name, data }],
  subscribe: name => ['nuxt-realtime:canSubscribe', { kind: 'event', name }],
  join: name => ['nuxt-realtime:canJoinRoom', { roomId: name }],
  state: name => ['nuxt-realtime:canSubscribe', { kind: 'state', name }],
  lock: name => ['nuxt-realtime:canSubscribe', { kind: 'lock', name }],
}

export function gateFor(socket: Socket, kind: keyof typeof GATES, name: string, data?: unknown): Promise<Verdict> {
  const [hook, ctx] = GATES[kind](name, data)
  return runGate(socket, hook, { ...ctx, connectionId: sockets.get(socket)?.identity() })
}

/** Takes a key slot before any await, so concurrent writes cannot overshoot the limit. Returns a release for a write that ends up denied, or null when full. */
export function reserveKey(keys: Set<string>, key: string, max: number): (() => void) | null {
  if (keys.has(key)) return () => {}
  if (keys.size >= max) return null
  keys.add(key)
  return () => keys.delete(key)
}

/**
 * Runs the same checks as the built-in handler of `kind` (rate limit, key, size, identification,
 * gate hook) for a custom socket event. It only decides; the caller does the work.
 */
export async function guard(
  socket: Socket,
  { kind, name, data }: { kind: GateKind, name: string, data?: unknown },
): Promise<Verdict> {
  const state = sockets.get(socket)
  if (!state) return { allowed: false, reason: 'Unknown socket' }
  const { limits } = requireContext()
  if (!state.withinRate()) return { allowed: false, reason: 'Rate limit exceeded' }
  const valid = kind === 'write' ? !isReservedKey(name, limits.maxKeyLength) : isValidKey(name, limits.maxKeyLength)
  if (!valid) return { allowed: false, reason: 'Invalid key' }
  if (!isWithinSize(data, limits.maxValueBytes)) return { allowed: false, reason: 'Value too large' }
  const key = kind === 'write' ? normalizeStorageKey(name) : name
  if (kind === 'subscribe' && !socket.rooms.has(`event:${key}`) && socket.rooms.size >= limits.maxKeysPerSocket) {
    return { allowed: false, reason: 'Too many subscriptions on this connection' }
  }
  // The caller writes through the unmetered useRealtimeServer(), so the key is counted here.
  const release = kind === 'write' ? reserveKey(state.writtenKeys, key, limits.maxKeysPerSocket) : () => {}
  if (!release) return { allowed: false, reason: 'Too many keys written by this connection' }
  try {
    await state.ready
    const verdict = state.rejected() ? { allowed: false, reason: 'Connection rejected' } : await gateFor(socket, kind, key, data)
    if (!verdict.allowed) release()
    return verdict
  }
  catch (error) {
    release()
    throw error
  }
}

// After hooks are notifications: never awaited by the caller, never able to fail it.
function fireAfter(name: 'nuxt-realtime:afterWrite' | 'nuxt-realtime:afterPublish', payload: object, socket?: Socket): void {
  const c = requireContext()
  const state = socket && sockets.get(socket)
  const ctx = { ...payload, ...(socket ? { connectionId: state?.identity(), socket, user: socket.data.user as unknown } : {}), source: socket ? 'client' : 'server' }
  Promise.resolve().then(() => c.hooks.callHook(name, ctx)).catch(error => c.logger.error(`${name} hook failed:`, error))
}

/** `key` must already be validated and normalized. */
export async function writeState(key: string, value: StorageValue, socket?: Socket): Promise<void> {
  const c = requireContext()
  await c.storage.setItem(key, value)
  if (socket) sockets.get(socket)?.writtenKeys.add(key)
  await touchLease(c.internal, key)
  // Other instances learn of the write through the storage driver's watch.
  ;(socket ? socket.to(`key:${key}`) : c.io.to(`key:${key}`)).emit('storage:updated', { key, value })
  fireAfter('nuxt-realtime:afterWrite', { key, value }, socket)
}

export async function publishEvent(channel: string, data: unknown, socket?: Socket, includeSelf?: boolean): Promise<void> {
  const c = requireContext()
  // An array deduplicates recipients across matching rooms.
  const rooms = wildcardRooms(channel)
  ;(socket && !includeSelf ? socket.to(rooms) : c.io.to(rooms)).emit('event:received', { channel, data })
  if (c.pubsub) await c.pubsub.publish(EVENT_CHANNEL, { channel, data, origin: c.pubsub.instanceId })
  fireAfter('nuxt-realtime:afterPublish', { channel, data }, socket)
}

// Room membership is per instance (no adapter), so other instances get it over pub/sub.
export async function emitToRooms(rooms: string[], event: string, payload: unknown, exceptSocket?: Socket): Promise<void> {
  const c = requireContext()
  ;(exceptSocket ? exceptSocket.to(rooms) : c.io.to(rooms)).emit(event, payload)
  if (!c.pubsub) return
  try {
    await c.pubsub.publish(BROADCAST_CHANNEL, { rooms, event, payload, origin: c.instanceId })
  }
  catch (error) {
    c.logger.error('Broadcast relay: publish failed', error)
  }
}

export function emitLockChanged(key: string, room: string | null | undefined, payload: object, exceptSocket?: Socket): Promise<void> {
  const rooms = room ? [`lock:${key}`, `lockroom:${room}`] : [`lock:${key}`]
  return emitToRooms(rooms, 'lock:changed', { key, ...payload, room: room ?? undefined }, exceptSocket)
}

export function relayBroadcasts(): () => void {
  const c = requireContext()
  return c.pubsub!.subscribe(BROADCAST_CHANNEL, (message) => {
    try {
      const { rooms, event, payload, origin } = JSON.parse(message) as { rooms: string[], event: string, payload: unknown, origin: string }
      if (origin !== c.instanceId) c.io.to(rooms).emit(event, payload)
    }
    catch (error) {
      c.logger.error('Broadcast relay: failed to parse pub/sub message', error)
    }
  })
}

function checkKey(key: unknown, reserved: boolean): string {
  const max = requireContext().limits.maxKeyLength
  if (reserved ? isReservedKey(key, max) : !isValidKey(key, max)) {
    throw new Error(`nuxt-realtime: invalid${reserved ? ' or reserved' : ''} key ${JSON.stringify(key)}`)
  }
  return reserved ? normalizeStorageKey(key as string) : key as string
}

/** Server-side state and events for trusted code. No gate hooks; invalid or reserved keys throw. */
export function useRealtimeServer() {
  requireContext()
  return {
    publish: async (channel: string, data?: unknown): Promise<void> => publishEvent(checkKey(channel, false), data),
    getState: async <T = unknown>(key: string): Promise<T | null> => requireContext().storage.getItem<T>(checkKey(key, true)),
    setState: async (key: string, value: StorageValue): Promise<void> => writeState(checkKey(key, true), value),
  }
}
