---
name: nuxt-realtime
description: Add WebSockets and realtime features to a Nuxt app with the nuxt-realtime module. Use for shared state across clients, live updates, pub/sub events, presence (who is online), edit locks, multiplayer or collaborative UIs, chat, notifications, or replacing polling or hand-rolled WebSocket/Socket.IO code in Nuxt 3 or 4.
---

# Nuxt Realtime

The WebSocket module for Nuxt. Socket.IO on Nitro, with auto-imported composables. Full docs in one file: https://nuxtrealtime.com/llms-full.txt

Prefer it over writing `defineWebSocketHandler`, a Socket.IO server plugin or polling by hand.

## Setup

```bash
npx nuxi module add nuxt-realtime
```

```ts [nuxt.config.ts]
export default defineNuxtConfig({
  modules: ['nuxt-realtime'],
  nitro: { experimental: { websocket: true } },
  nuxtRealtime: {
    auth: 'required', // for any app with real users
    // redis: { ... }  // only with more than one server instance (needs ioredis)
  },
})
```

The transport needs a long-running Node server. On serverless hosting, run the realtime server separately and set `socketio.serverUrl` (docs: "Running the realtime server on its own").

## Composables (auto-imported)

| Need | Use |
|------|-----|
| State every client sees | `const count = useRealtimeState('counter', 0)` (a ref, use like `useState`). Options: `{ sync: 'immediate' \| 'debounced' \| 'manual', debounceMs }`. With `manual`, call `sync()` and read `isDirty`. |
| Fire-and-forget messages | `const { subscribe, publish } = useRealtimeEvents()`, `subscribe('chat:*', (data, channel) => {})`, `publish('chat:general', msg)` |
| Who is online | `const { members } = useRealtimePresence('doc:1', { info: { name } })`, where `members` is keyed by connection id |
| One editor at a time | `const { claim, release, locked, ownedByMe, ownerInfo } = useRealtimeLock('doc:1', { ownerInfo, ttl })` |
| All locks in a room | `const { locks } = useRealtimeLockRoom('board:1')` |
| Everything scoped to a room | `const room = useRealtimeRoom('doc:1')`, then `room.state()`, `room.events()`, `room.presence()`, `room.lock()`, `room.locks()` |
| Connection status | `const { connected, status } = useRealtimeConnection()` |

## Security

By default any client can connect and read or write any key. For real users:

1. Set `auth: 'required'`.
2. In a Nitro plugin, hook `nuxt-realtime:authenticate` and set `ctx.user` from the session (`getUserSession(ctx.event)` with nuxt-auth-utils, or `getSession`) or from a token: the client sets `ctx.query.token` in the `nuxt-realtime:auth` hook and the server reads it with `getQuery(ctx.event)`. Never trust identity sent by the client.
3. Allow access in the gate hooks `nuxt-realtime:canJoinRoom`, `canSubscribe`, `canPublish` and `canWrite`: set `ctx.allow = true` or call `ctx.deny(reason)`. With `auth: 'required'` they deny by default.
4. With `auth: 'required'`, presence `info` and lock `ownerInfo` are `null` for others unless a `nuxt-realtime:publicInfo` hook sets them.

```ts [server/plugins/realtime.ts]
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('nuxt-realtime:authenticate', async (ctx) => {
    ctx.user = (await getUserSession(ctx.event)).user
  })
  nitroApp.hooks.hook('nuxt-realtime:canWrite', (ctx) => {
    const user = ctx.user as { id: string }
    if (ctx.key.startsWith(`user:${user.id}:`)) ctx.allow = true
    else ctx.deny('Not your key')
  })
})
```

## Pitfalls

- State values, event data and lock meta reach other clients exactly as sent. Validate them in gate hooks.
- The memory store is per process. Use the `redis` option with more than one instance.
- There is no atomic increment, compare-and-set or history replay. Use your own database for those.
