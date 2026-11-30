import type { Server, Socket } from 'socket.io'
import type { Storage, StorageValue } from 'unstorage'
import { decide, type DecideHooks, type Verdict } from './decide'
import { createRateLimiter, isReservedKey, isValidKey, isWithinSize, normalizeStorageKey, type RealtimeLimits } from './guards'
import { touchLease } from './lock'
import type { PubSubDriver } from './pubsub'

export const EVENT_CHANNEL = 'nuxt-realtime:events'
export const BROADCAST_CHANNEL = 'nuxt-realtime:broadcast'

/**
 * Returns all Socket.IO room names that should receive an event published to `channel`.
 * Includes the exact channel room, all namespace-prefix wildcard rooms, and the global wildcard room.
 *
 * e.g. 'chat:room:message' → ['event:chat:room:message', 'event:chat:room:*', 'event:chat:*', 'event:*']
 */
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
  /** Client-facing mount. */
  storage: Storage
  /** Module state mount, never addressable from a socket event. */
  internal: Storage
  logger: { error: (...args: unknown[]) => void }
  /** This server's id in cross-instance messages and liveness records. */
  instanceId: string
}

/** Per-socket state the built-in handlers and `guard()` must share (same limiter, same identity). */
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

/**
 * Runs the vote-based gate `name` for `socket` (see decide.ts). Hooks see the verified
 * `user` and the `socket`. Default: allow, or deny when auth is required.
 */
export function runGate(socket: Socket, name: string, ctx: object, defaultAllow?: boolean): Promise<Verdict> {
  const c = requireContext()
  return decide(c.hooks, name, { ...ctx, user: socket.data.user as unknown, socket }, defaultAllow ?? !c.authRequired, c.logger)
}

export type GateKind = 'write' | 'publish' | 'subscribe' | 'join'

// The hook and ctx shape for each kind, shared by the built-in handlers and guard().
const GATES: Record<GateKind, (name: string, data: unknown) => [string, object]> = {
  write: (name, data) => ['nuxt-realtime:canWrite', { key: name, value: data }],
  publish: (name, data) => ['nuxt-realtime:canPublish', { channel: name, data }],
  subscribe: name => ['nuxt-realtime:canSubscribe', { kind: 'event', name }],
  join: name => ['nuxt-realtime:canJoinRoom', { roomId: name }],
}

export function gateFor(socket: Socket, kind: GateKind, name: string, data?: unknown): Promise<Verdict> {
  const [hook, ctx] = GATES[kind](name, data)
  return runGate(socket, hook, { ...ctx, connectionId: sockets.get(socket)?.identity() })
}

/**
 * Applies to a custom socket event exactly what the built-in handler of the same `kind` applies:
 * the socket's rate limit, key validity (`write` keys are normalized and may not be reserved),
 * the value size limit, identification, then the matching gate hook (`canWrite`, `canPublish`,
 * `canSubscribe` with `kind: 'event'`, `canJoinRoom`) with the same context. It only decides;
 * the caller does the work. `name` is the state key, event channel or room id; `data` the
 * value (write) or payload (publish).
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
  if (kind === 'write' && !state.writtenKeys.has(key) && state.writtenKeys.size >= limits.maxKeysPerSocket) {
    return { allowed: false, reason: 'Too many keys written by this connection' }
  }
  await state.ready
  if (state.rejected()) return { allowed: false, reason: 'Connection rejected' }
  return gateFor(socket, kind, key, data)
}

// After hooks are notifications: never awaited by the caller, never able to fail it.
function fireAfter(name: 'nuxt-realtime:afterWrite' | 'nuxt-realtime:afterPublish', payload: object, socket?: Socket): void {
  const c = requireContext()
  const state = socket && sockets.get(socket)
  const ctx = { ...payload, ...(socket ? { connectionId: state?.identity(), socket, user: socket.data.user as unknown } : {}), source: socket ? 'client' : 'server' }
  Promise.resolve().then(() => c.hooks.callHook(name, ctx)).catch(error => c.logger.error(`${name} hook failed:`, error))
}

/** Stores `key` (already validated and normalized) and notifies its subscribers. */
export async function writeState(key: string, value: StorageValue, socket?: Socket): Promise<void> {
  const c = requireContext()
  await c.storage.setItem(key, value)
  if (socket) sockets.get(socket)?.writtenKeys.add(key)
  await touchLease(c.internal, key)
  // Other instances learn of the write through the storage driver's watch.
  ;(socket ? socket.to(`key:${key}`) : c.io.to(`key:${key}`)).emit('storage:updated', { key, value })
  fireAfter('nuxt-realtime:afterWrite', { key, value }, socket)
}

/** Delivers an event to local subscribers (all matching wildcard rooms) and to other instances. */
export async function publishEvent(channel: string, data: unknown, socket?: Socket, includeSelf?: boolean): Promise<void> {
  const c = requireContext()
  // An array passed to .to() deduplicates recipients, so a client in several matching rooms
  // receives the event once.
  const rooms = wildcardRooms(channel)
  ;(socket && !includeSelf ? socket.to(rooms) : c.io.to(rooms)).emit('event:received', { channel, data })
  if (c.pubsub) await c.pubsub.publish(EVENT_CHANNEL, { channel, data, origin: c.pubsub.instanceId })
  fireAfter('nuxt-realtime:afterPublish', { channel, data }, socket)
}

/**
 * Emits to Socket.IO rooms on this instance and on every other one. Room membership is per
 * instance (no adapter), so lock and presence changes would otherwise reach only the clients
 * connected to the instance that made them. `exceptSocket` keeps `socket.to()` semantics
 * locally (the sender is skipped); other instances deliver to everyone in the rooms.
 */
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

/** Re-emits broadcasts from other instances to local sockets. Returns the unsubscribe function. */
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

/**
 * Server-side access to realtime state and events, for trusted code (Nitro routes, plugins,
 * other modules). No gate hooks run, but keys are validated like client keys: `_`-prefixed
 * (reserved) and malformed keys throw. Works with or without Redis; with it, writes and
 * publishes also reach other instances. After hooks fire with `source: 'server'`.
 */
export function useRealtimeServer() {
  requireContext()
  return {
    publish: async (channel: string, data?: unknown): Promise<void> => publishEvent(checkKey(channel, false), data),
    getState: async <T = unknown>(key: string): Promise<T | null> => requireContext().storage.getItem<T>(checkKey(key, true)),
    setState: async (key: string, value: StorageValue): Promise<void> => writeState(checkKey(key, true), value),
  }
}
