import { ServerResponse, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { createEvent, defineEventHandler, setResponseHeaders, setResponseStatus, type H3Event } from 'h3'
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
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
}

export interface TransportOptions {
  checkOrigin: (req: IncomingMessage, fn: (err: string | null | undefined, ok: boolean) => void) => void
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

type AuthVerdict = { ok: true, user: unknown } | { ok: false, status: 401 | 403 | 503, reason: string }

// Decides whether a connection may open, before polling gets a session or WebSocket a 101.
export function createTransport({ checkOrigin, runAuthHook, authRequired, logger }: TransportOptions) {
  // Keyed by the handshake request, which Socket.IO exposes again as `socket.request`.
  const users = new WeakMap<IncomingMessage, unknown>()

  async function verify(req: IncomingMessage, transport: TransportName): Promise<AuthVerdict> {
    const origin = await new Promise<{ ok: boolean, message?: string | null }>((resolve) => {
      checkOrigin(req, (message, ok) => resolve({ ok: !message && ok, message }))
    })
    if (!origin.ok) return { ok: false, status: 403, reason: origin.message || 'Origin not allowed' }

    let rejected = false
    let reason: string | undefined
    const ctx: AuthenticateContext = {
      // No writable response here: reading helpers work, writing ones go nowhere.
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
      // An outage of what the hook checks against is not a refusal: the client keeps retrying.
      return { ok: false, status: 503, reason: 'Authentication unavailable' }
    }
    if (rejected || (authRequired && ctx.user == null)) {
      return { ok: false, status: 401, reason: reason ?? 'Unauthorized' }
    }
    return { ok: true, user: ctx.user }
  }

  // A missing or expired credential is everyday traffic (a tab left open past its session), and every
  // retry of such a client lands here. A refused origin is worth a warning.
  const logRejected = (what: string, verdict: Extract<AuthVerdict, { ok: false }>) => {
    logger[verdict.status === 401 ? 'info' : 'warn'](`Rejected ${what}: ${verdict.reason}`)
  }

  // Engine.IO only calls allowRequest on the polling handshake.
  const allowRequest = (req: IncomingMessage, fn: (err: string | null | undefined, ok: boolean) => void) => {
    verify(req, 'polling').then((verdict) => {
      if (!verdict.ok) {
        logRejected('polling handshake', verdict)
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
        // Before the 101 (`open` is too late). Polling-to-WebSocket upgrades are re-verified too, but
        // only as a credential check: socket.data.user stays the polling handshake's principal.
        async upgrade(request: unknown) {
          const req = (request as UpgradeRequest)._req
          const verdict = await verify(req, 'websocket').catch(() => ({ ok: false, status: 503, reason: 'Authentication unavailable' }) as AuthVerdict)
          if (!verdict.ok) {
            logRejected('WebSocket upgrade', verdict)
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

  // A browser cannot read the status of a refused WebSocket handshake. The client asks here whether its
  // credentials are the reason, so it can stop retrying a 401 instead of treating it as an outage.
  function createAuthProbe() {
    return defineEventHandler(async (event) => {
      const { req } = (event as unknown as { node: { req: IncomingMessage } }).node
      // A plain HTTP request with the handshake's cookies and query, like the polling handshake.
      const verdict = await verify(req, 'polling').catch(() => ({ ok: false, status: 503, reason: 'Authentication unavailable' }) as AuthVerdict)
      // An allowed cross-origin client (`socketio.serverUrl`) must be able to read the answer.
      if (req.headers.origin && (verdict.ok || verdict.status !== 403)) {
        setResponseHeaders(event, {
          'access-control-allow-origin': req.headers.origin,
          'access-control-allow-credentials': 'true',
          'vary': 'Origin',
        })
      }
      setResponseHeaders(event, { 'cache-control': 'no-store' })
      if (verdict.ok) {
        setResponseStatus(event, 204)
        return null
      }
      setResponseStatus(event, verdict.status)
      return { reason: verdict.reason }
    })
  }

  return { allowRequest, createHandler, createAuthProbe, userFor: (req: IncomingMessage) => users.get(req) }
}
