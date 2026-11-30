import { ServerResponse, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { createEvent, defineEventHandler, type H3Event } from 'h3'
import type { Server as Engine } from 'engine.io'

export type TransportName = 'polling' | 'websocket'

export interface AuthenticateContext {
  event: H3Event
  req: IncomingMessage
  transport: TransportName
  user: unknown
  reject: (reason?: string) => void
}

interface TransportLogger {
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
}

export interface TransportOptions {
  /** Same contract as Engine.IO's `allowRequest`; the default is the origin check. */
  checkOrigin: (req: IncomingMessage, fn: (err: string | null | undefined, ok: boolean) => void) => void
  /** Runs the `nuxt-realtime:authenticate` hook(s) with the given context. */
  runAuthHook: (ctx: AuthenticateContext) => Promise<void>
  authRequired: boolean
  logger: TransportLogger
}

// Engine.IO's prepare() and onWebSocket() are private in its type definitions,
// but are needed to bridge Nitro's WebSocket handling with Engine.IO.
interface EngineWithInternals {
  prepare: (req: IncomingMessage) => void
  onWebSocket: (req: IncomingMessage, socket: Duplex, websocket: WebSocket) => void
}

interface UpgradeRequest {
  _req: IncomingMessage
}

interface WebSocketPeer {
  _internal: { nodeReq: IncomingMessage & { socket: Duplex } }
  websocket: WebSocket
}

type Verdict = { ok: true, user: unknown } | { ok: false, status: 401 | 403, reason: string }

/**
 * Everything that decides whether a connection may open, for both transports, before Engine.IO
 * issues a session (polling: `allowRequest`) or before crossws answers 101 (WebSocket: `upgrade`).
 */
export function createTransport({ checkOrigin, runAuthHook, authRequired, logger }: TransportOptions) {
  // The verified user, keyed by the handshake request. Socket.IO exposes that same request as
  // `socket.request`, so the connection handler can read it back without trusting the client.
  const users = new WeakMap<IncomingMessage, unknown>()

  async function verify(req: IncomingMessage, transport: TransportName): Promise<Verdict> {
    const origin = await new Promise<{ ok: boolean, message?: string | null }>((resolve) => {
      checkOrigin(req, (message, ok) => resolve({ ok: !message && ok, message }))
    })
    if (!origin.ok) return { ok: false, status: 403, reason: origin.message || 'Origin not allowed' }

    let rejected = false
    let reason: string | undefined
    const ctx: AuthenticateContext = {
      // Neither transport hands us a writable response here, so helpers that write one (setCookie,
      // sendRedirect...) go nowhere; reading (getCookie, useSession) works.
      event: createEvent(req, new ServerResponse(req)),
      req,
      transport,
      user: undefined,
      reject(why) {
        rejected = true
        reason ??= why
      },
    }
    try {
      await runAuthHook(ctx)
    }
    catch (error) {
      logger.error('nuxt-realtime:authenticate hook failed:', error)
      return { ok: false, status: 401, reason: 'Unauthorized' }
    }
    if (rejected || (authRequired && ctx.user == null)) {
      return { ok: false, status: 401, reason: reason ?? 'Unauthorized' }
    }
    return { ok: true, user: ctx.user }
  }

  /** For `new Engine({ allowRequest })`. Engine.IO calls it on the polling handshake request only. */
  const allowRequest = (req: IncomingMessage, fn: (err: string | null | undefined, ok: boolean) => void) => {
    verify(req, 'polling').then((verdict) => {
      if (!verdict.ok) {
        logger.warn(`Rejected polling handshake: ${verdict.reason}`)
        return fn(verdict.reason, false)
      }
      users.set(req, verdict.user)
      fn(null, true)
    }, error => fn(String(error), false))
  }

  function createHandler(engine: Engine) {
    const engineWithInternals = engine as unknown as EngineWithInternals
    // There currently is no better way to use socket.io with crossws
    // https://socket.io/how-to/use-with-nuxt#hook-the-socketio-server
    // https://github.com/h3js/crossws/issues/138
    return defineEventHandler({
      handler(event) {
        const nodeEvent = event as unknown as { node: { req: IncomingMessage, res: ServerResponse }, _handled: boolean }
        engine.handleRequest(nodeEvent.node.req as Parameters<Engine['handleRequest']>[0], nodeEvent.node.res)
        nodeEvent._handled = true
      },
      websocket: {
        // Runs before crossws sends 101, so a non-ok Response here means the client never
        // gets a WebSocket. (`open` is too late: the upgrade has already completed.)
        // A polling-to-WebSocket upgrade passes through here too and is re-verified.
        async upgrade(request: unknown) {
          const req = (request as UpgradeRequest)._req
          const verdict = await verify(req, 'websocket').catch(() => ({ ok: false, status: 401, reason: 'Unauthorized' }) as Verdict)
          if (!verdict.ok) {
            logger.warn(`Rejected WebSocket upgrade: ${verdict.reason}`)
            return new Response(null, { status: verdict.status })
          }
          users.set(req, verdict.user)
        },
        open(peer: unknown) {
          const { _internal, websocket } = peer as unknown as WebSocketPeer
          engineWithInternals.prepare(_internal.nodeReq)
          engineWithInternals.onWebSocket(_internal.nodeReq, _internal.nodeReq.socket, websocket)
        },
      },
    })
  }

  return { allowRequest, createHandler, userFor: (req: IncomingMessage) => users.get(req) }
}
