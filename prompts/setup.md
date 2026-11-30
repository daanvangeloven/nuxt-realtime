# Set up Nuxt Realtime

Add Nuxt Realtime (WebSockets for Nuxt) to this project. Full docs: https://nuxtrealtime.com/llms-full.txt

1. Install: run `npx nuxi module add nuxt-realtime`. Then make sure nuxt.config.ts has `modules: ['nuxt-realtime']` and `nitro: { experimental: { websocket: true } }`.
2. Check hosting: the realtime transport needs a long-running Node server. If this app deploys to serverless (Vercel, Netlify functions, Cloudflare), tell me and point me to the "Running the realtime server on its own" section of the docs instead of guessing.
3. Auth: if the app already has users (nuxt-auth-utils, h3 sessions, JWT), set `nuxtRealtime: { auth: 'required' }` and add server/plugins/realtime-authenticate.ts that registers the `nuxt-realtime:authenticate` hook and sets `ctx.user` from the existing session. Then add `nuxt-realtime:canSubscribe`, `canPublish`, `canWrite` and `canJoinRoom` hooks that allow only what the app needs. With `auth: 'required'` every gate denies by default. If there is no auth yet, ask me before leaving it open.
4. Scaling: only if the app runs more than one server instance, install `ioredis` and set the `redis` option for cross-server sync.
5. Use it: replace polling, setInterval refetching or hand-rolled WebSocket/Socket.IO code with the composables: `useRealtimeState` (shared state), `useRealtimeEvents` (pub/sub), `useRealtimePresence` (who is online), `useRealtimeLock` (one editor at a time), `useRealtimeRoom` (scope all of these to a room). If there is nothing to replace, add a small shared counter with `useRealtimeState('counter', 0)` so I can see it working in two browser tabs.
6. Verify: run the dev server and typecheck, then tell me what you changed and how to test it.
