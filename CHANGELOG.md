# Changelog

## v0.3.2

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.3.1...v0.3.2)

### 🩹 Fixes

- **core:** Stop reconnecting when the server refuses the credentials ([#97](https://github.com/daanvangeloven/nuxt-realtime/pull/97))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.3.1

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.3.0...v0.3.1)

### 🩹 Fixes

- Watch only the nuxt-realtime storage mount ([#93](https://github.com/daanvangeloven/nuxt-realtime/pull/93))
- Update dependencies and fix all `pnpm audit` advisories ([#95](https://github.com/daanvangeloven/nuxt-realtime/pull/95))

### 🤖 CI

- Publish next prerelease on push to master ([f76302b](https://github.com/daanvangeloven/nuxt-realtime/commit/f76302b))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.3.0

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.2.1...v0.3.0)

Read more about this release: [nuxtrealtime.com/blog/version-3](https://nuxtrealtime.com/blog/version-3)

### 🚀 Enhancements

- **Required authentication:** new `auth: 'required'` option and `nuxt-realtime:authenticate` hook. Connections are authenticated before the transport opens (polling handshake and WebSocket upgrade); a refused client gets a `401`/`403` and never an open socket ([fc785bb](https://github.com/daanvangeloven/nuxt-realtime/commit/fc785bb))
- **Gate hooks:** new `canWrite` and `canForceRelease` hooks, `canSubscribe` now also gates state reads, every gate gets `user`, `socket` and `deny(reason)`, and denied calls return the reason in the acknowledgement. With `auth: 'required'` all gates deny by default ([82d0e8b](https://github.com/daanvangeloven/nuxt-realtime/commit/82d0e8b))
- **Server-owned presence and lock info:** new `nuxt-realtime:publicInfo` hook decides what other clients see; client values arrive only as `ctx.clientInfo` ([38cebb9](https://github.com/daanvangeloven/nuxt-realtime/commit/38cebb9))
- **Extension seams:** `guard()` and `useRealtimeServer()` server auto-imports, plus `nuxt-realtime:afterWrite` and `nuxt-realtime:afterPublish` hooks ([73b7763](https://github.com/daanvangeloven/nuxt-realtime/commit/73b7763))
- **Multi-instance:** presence and lock changes are relayed across instances over Redis, and connections of an instance silent for longer than the new `instanceTimeoutMs` are released ([30d8f25](https://github.com/daanvangeloven/nuxt-realtime/commit/30d8f25))

### 🩹 Fixes

- Run the client auth hook before every connection attempt opens the transport ([655ed47](https://github.com/daanvangeloven/nuxt-realtime/commit/655ed47))
- Gate room lock claims, harden sweep liveness and identity errors ([d2e9d0c](https://github.com/daanvangeloven/nuxt-realtime/commit/d2e9d0c))
- Close sweep races, an identify bypass, presence null joins and auth timing issues ([fb10d4b](https://github.com/daanvangeloven/nuxt-realtime/commit/fb10d4b))
- Serialize revive with expire, reserve key slots before await, null presence info ([57ce107](https://github.com/daanvangeloven/nuxt-realtime/commit/57ce107))

### ⚠️ Breaking Changes

These apply even with `auth` unset:

- A cross-origin WebSocket gets a `403` before the upgrade, instead of `101` followed by close code 1008.
- Gate hooks vote: any deny wins, `ctx.allow = true` can no longer undo another hook's deny, and `ctx.allow` starts as `undefined`.
- `canJoinRoom` runs on every explicit join, not only the first one per connection.
- `useRealtimePresence().join()` resolves to a `boolean`, and `members` values can be `null`.
- A registered `authenticate` hook that rejects refuses the connection.
- No socket handler runs before `identify` has finished. Calls dropped by the rate limit or from a rejected socket get a failed acknowledgement instead of hanging.

### 📖 Documentation

- New [Securing your app](https://nuxtrealtime.com/getting-started/securing-your-app) guide, and an options table on the configuration page ([eecdd39](https://github.com/daanvangeloven/nuxt-realtime/commit/eecdd39), [983002d](https://github.com/daanvangeloven/nuxt-realtime/commit/983002d))
- Highlighted post and timeline on the blog page ([e92aedf](https://github.com/daanvangeloven/nuxt-realtime/commit/e92aedf))
- `llms.txt`, sitemap, robots and an AI setup prompt ([b499cf8](https://github.com/daanvangeloven/nuxt-realtime/commit/b499cf8), [8efa0e5](https://github.com/daanvangeloven/nuxt-realtime/commit/8efa0e5))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.2.1

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.2.0...v0.2.1)

### 🔒 Security

- **Origin check:** the realtime server now rejects cross-site WebSocket connections. Without `cors.origin` only same-origin connections are accepted (`X-Forwarded-Host` is honored behind a proxy); with it, only the listed origins. Clients without an `Origin` header (server-side, native) are still accepted. A warning is logged when `socketio.serverUrl` is set without `cors.origin`. **If your frontend and realtime server are on different origins, set `cors.origin`** or provide your own `serverOptions.allowRequest`.
- **Reconnect identity:** the server issues a per-connection secret and a `connectionId` can only be reclaimed by presenting it, so another client can no longer take over someone else's locks, presence or room membership by guessing or observing their id. Clients that lose their secret reconnect with a fresh identity.
- **Abuse limits:** new `limits` option (`maxKeyLength`, `maxValueBytes`, `maxKeysPerSocket`, `maxEventsPerSecond`) caps what a single connection can store, subscribe to and emit.
- **Authorization hooks:** new `nuxt-realtime:canSubscribe` and `nuxt-realtime:canPublish` Nitro hooks to restrict event channels and locks. Both allow by default; a hook that throws denies.
- Input validation on storage, lock, presence, room and event payloads.

### 🏡 Chore

- Dependency updates for security fixes.
- Lock Node.js to 24 (`.nvmrc`, `engines`, CI).

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.2.0

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.1.2...v0.2.0)

Read more about this release: [nuxtrealtime.com/blog/nuxt-realtime-0-2](https://nuxtrealtime.com/blog/nuxt-realtime-0-2)

### 🚀 Enhancements

- Added devtools ([1473b94](https://github.com/daanvangeloven/nuxt-realtime/commit/1473b94))
- Redis cluster support ([9d52ce0](https://github.com/daanvangeloven/nuxt-realtime/commit/9d52ce0))
- Added room, presence and locking composables ([a148e89](https://github.com/daanvangeloven/nuxt-realtime/commit/a148e89))

### 🩹 Fixes

- Derive socket.io server route path from configured socketio.path ([8ebe07e](https://github.com/daanvangeloven/nuxt-realtime/commit/8ebe07e))
- Added check for reserved _lease keys ([2923707](https://github.com/daanvangeloven/nuxt-realtime/commit/2923707))

### 📖 Documentation

- **core:** Added redis cluster config to docs ([b95fb42](https://github.com/daanvangeloven/nuxt-realtime/commit/b95fb42))
- Added blog and documentation pages for the new room, presence and locking composables ([0de9e99](https://github.com/daanvangeloven/nuxt-realtime/commit/0de9e99))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.1.2

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.1.2...v0.1.2)

### 🚀 Enhancements

- **core:** Implemented production logging ([7b017d0](https://github.com/daanvangeloven/nuxt-realtime/commit/7b017d0))
- Added json logging ([bba87f3](https://github.com/daanvangeloven/nuxt-realtime/commit/bba87f3))
- **core:** Expose socketio engine options in moduleOptions ([dbba69a](https://github.com/daanvangeloven/nuxt-realtime/commit/dbba69a))
- **core:** Enable auth hook with io.use ([19593b8](https://github.com/daanvangeloven/nuxt-realtime/commit/19593b8))

### 🩹 Fixes

- Small tweak ([5e41ba2](https://github.com/daanvangeloven/nuxt-realtime/commit/5e41ba2))
- **core:** Abstracted logging to separate composable ([159544a](https://github.com/daanvangeloven/nuxt-realtime/commit/159544a))
- Tweaked code and cleaned up possible memory issues ([b6d60fa](https://github.com/daanvangeloven/nuxt-realtime/commit/b6d60fa))
- Tweaked test ([4b48f6f](https://github.com/daanvangeloven/nuxt-realtime/commit/4b48f6f))
- **core:** Improved typesafety and removed unused option from useRealtimeEvent subscribe function ([7dcd674](https://github.com/daanvangeloven/nuxt-realtime/commit/7dcd674))
- Made cleanup match contract ([8f195ad](https://github.com/daanvangeloven/nuxt-realtime/commit/8f195ad))
- Review feedback ([5fef566](https://github.com/daanvangeloven/nuxt-realtime/commit/5fef566))
- Improved test for server option passthrough ([2b904ea](https://github.com/daanvangeloven/nuxt-realtime/commit/2b904ea))
- Improve socket test ([d5c11aa](https://github.com/daanvangeloven/nuxt-realtime/commit/d5c11aa))
- Build config ([496d6a9](https://github.com/daanvangeloven/nuxt-realtime/commit/496d6a9))

### 📖 Documentation

- Added socketio server options to docs and split installation into quickstart and configuration ([ea8e928](https://github.com/daanvangeloven/nuxt-realtime/commit/ea8e928))

### 🏡 Chore

- **release:** V0.1.1 ([4dfb0f8](https://github.com/daanvangeloven/nuxt-realtime/commit/4dfb0f8))
- Added claude PR review ([21dcdab](https://github.com/daanvangeloven/nuxt-realtime/commit/21dcdab))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.1.1

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.1.2...v0.1.1)

## v0.1.2

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.1.1...v0.1.2)

## v0.1.1

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.1.0...v0.1.1)

### 🩹 Fixes

- Og-image ([35dc948](https://github.com/daanvangeloven/nuxt-realtime/commit/35dc948))
- Use satori for og-images ([5e6bee4](https://github.com/daanvangeloven/nuxt-realtime/commit/5e6bee4))

### 🏡 Chore

- **release:** V0.0.8 ([d78d336](https://github.com/daanvangeloven/nuxt-realtime/commit/d78d336))
- **release:** V0.0.9 ([84d411e](https://github.com/daanvangeloven/nuxt-realtime/commit/84d411e))
- Updated dependencies ([944824e](https://github.com/daanvangeloven/nuxt-realtime/commit/944824e))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.1.0

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.0.7...v0.0.8)

### 🚀 Enhancements

- **docs): enhance useRealtimeState documentation with sync strategies and examples feat(tests:** Add tests for debounced and manual sync strategies in useRealtimeState ([5f6b47f](https://github.com/daanvangeloven/nuxt-realtime/commit/5f6b47f))
- Enhance useRealtimeEvents with middleware support and wildcard subscriptions ([f201a7a](https://github.com/daanvangeloven/nuxt-realtime/commit/f201a7a))

### 🏡 Chore

- **release:** V0.0.7 ([d4f3185](https://github.com/daanvangeloven/nuxt-realtime/commit/d4f3185))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.0.7

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.0.6...v0.0.7)

### 🚀 Enhancements

- **core:** Implemented custom redis driver for cross-server syncing ([d6204ad](https://github.com/daanvangeloven/nuxt-realtime/commit/d6204ad))
- **core:** Implemented  synced events with pub/sub integration ([c8fdc5e](https://github.com/daanvangeloven/nuxt-realtime/commit/c8fdc5e))
- **core:** Implemented syncing of useRealtimeState across multiple servers ([3776de2](https://github.com/daanvangeloven/nuxt-realtime/commit/3776de2))
- **docs:** Updated technical documentation ([beed0d5](https://github.com/daanvangeloven/nuxt-realtime/commit/beed0d5))

### 🩹 Fixes

- **core:** Fixed flakey socketio test ([ed8a261](https://github.com/daanvangeloven/nuxt-realtime/commit/ed8a261))
- **core:** Fixed sync issue ([1ddeb66](https://github.com/daanvangeloven/nuxt-realtime/commit/1ddeb66))

### 🏡 Chore

- **release:** V0.0.6 ([85219e9](https://github.com/daanvangeloven/nuxt-realtime/commit/85219e9))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>
- Daan Van Geloven <daanvangeloven@gmail.com>

## v0.0.6

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.0.5...v0.0.6)

### 🩹 Fixes

- **core:** Fixed faulty import on nitro event handler ([54bc3f5](https://github.com/daanvangeloven/nuxt-realtime/commit/54bc3f5))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.0.5

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.0.4...v0.0.5)

### 🚀 Enhancements

- **core:** Implemented lease based cleanup system ([45b747b](https://github.com/daanvangeloven/nuxt-realtime/commit/45b747b))

### 🩹 Fixes

- **core:** Made heartbeat socket event more explicit ([346e8f8](https://github.com/daanvangeloven/nuxt-realtime/commit/346e8f8))

### 📖 Documentation

- **core:** Added cleanup section to installation documentation ([026ab2d](https://github.com/daanvangeloven/nuxt-realtime/commit/026ab2d))

### 🏡 Chore

- **release:** V0.0.4 ([4904eeb](https://github.com/daanvangeloven/nuxt-realtime/commit/4904eeb))
- Bump versions ([a2b0cf6](https://github.com/daanvangeloven/nuxt-realtime/commit/a2b0cf6))
- Audit fix ([ec4abd5](https://github.com/daanvangeloven/nuxt-realtime/commit/ec4abd5))

### ❤️ Contributors

- Daanvangeloven <daanvangeloven@gmail.com>

## v0.0.4

[compare changes](https://github.com/daanvangeloven/nuxt-realtime/compare/v0.3.0...v0.0.4)

### 🚀 Enhancements

- **core:** Module now uses nitro storage directly ([995dd91](https://github.com/daanvangeloven/nuxt-realtime/commit/995dd91))

### 📖 Documentation

- **roadmap:** Added roadmap ([#14](https://github.com/daanvangeloven/nuxt-realtime/pull/14))

### ❤️ Contributors

- Daan Van Geloven <daanvangeloven@gmail.com>

## v0.0.3


### 🚀 Enhancements

- **core:** Add socket.io integration for realtime storage ([fb8849b](https://github.com/daanvangeloven/nuxt-realtime/commit/fb8849b))
- **core:** Rename and enhance useRealtimeState ([b781f71](https://github.com/daanvangeloven/nuxt-realtime/commit/b781f71))
- **core:** Added userealtimeconnection composable to manage and see current connection state ([d6a20d8](https://github.com/daanvangeloven/nuxt-realtime/commit/d6a20d8))
- Added realtime events composable ([#10](https://github.com/daanvangeloven/nuxt-realtime/pull/10))
- **docs:** Added docs site ([#11](https://github.com/daanvangeloven/nuxt-realtime/pull/11))

### 🩹 Fixes

- **core:** Removed immediate option for YAGNI principle ([dcfcff9](https://github.com/daanvangeloven/nuxt-realtime/commit/dcfcff9))
- **core:** Make broadcast only send updates for subscribed channels ([5e53b67](https://github.com/daanvangeloven/nuxt-realtime/commit/5e53b67))
- **core:** Made plugin type explicit ([#8](https://github.com/daanvangeloven/nuxt-realtime/pull/8))

### 📖 Documentation

- **readme:** Updated readme ([9052d25](https://github.com/daanvangeloven/nuxt-realtime/commit/9052d25))

### 🏡 Chore

- **core:** Initial commit ([597d78d](https://github.com/daanvangeloven/nuxt-realtime/commit/597d78d))
- **core:** Added tests and updated pipeline ([39a23b1](https://github.com/daanvangeloven/nuxt-realtime/commit/39a23b1))
- **core:** Removed fixtures from test folder ([e7568c8](https://github.com/daanvangeloven/nuxt-realtime/commit/e7568c8))
- **release:** V0.0.2 ([#9](https://github.com/daanvangeloven/nuxt-realtime/pull/9))

### ❤️ Contributors

- Daan Van Geloven <daanvangeloven@gmail.com>
- Daanvangeloven <daanvangeloven@gmail.com>

## v0.0.2


### 🚀 Enhancements

- **core:** Add socket.io integration for realtime storage ([fb8849b](https://github.com/daanvangeloven/nuxt-realtime/commit/fb8849b))
- **core:** Rename and enhance useRealtimeState ([b781f71](https://github.com/daanvangeloven/nuxt-realtime/commit/b781f71))
- **core:** Added userealtimeconnection composable to manage and see current connection state ([d6a20d8](https://github.com/daanvangeloven/nuxt-realtime/commit/d6a20d8))

### 🩹 Fixes

- **core:** Removed immediate option for YAGNI principle ([dcfcff9](https://github.com/daanvangeloven/nuxt-realtime/commit/dcfcff9))
- **core:** Make broadcast only send updates for subscribed channels ([5e53b67](https://github.com/daanvangeloven/nuxt-realtime/commit/5e53b67))
- **core:** Made plugin type explicit ([#8](https://github.com/daanvangeloven/nuxt-realtime/pull/8))

### 📖 Documentation

- **readme:** Updated readme ([9052d25](https://github.com/daanvangeloven/nuxt-realtime/commit/9052d25))

### 🏡 Chore

- **core:** Initial commit ([597d78d](https://github.com/daanvangeloven/nuxt-realtime/commit/597d78d))
- **core:** Added tests and updated pipeline ([39a23b1](https://github.com/daanvangeloven/nuxt-realtime/commit/39a23b1))
- **core:** Removed fixtures from test folder ([e7568c8](https://github.com/daanvangeloven/nuxt-realtime/commit/e7568c8))

### ❤️ Contributors

- Daan Van Geloven <daanvangeloven@gmail.com>
- Daanvangeloven <daanvangeloven@gmail.com>

