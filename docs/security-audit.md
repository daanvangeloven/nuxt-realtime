# Security audit (baseline, v0.2.1)

Source-verified against `src/runtime/server/plugins/socketio.ts` (`socketio.ts` below) at commit `86ee6c7`. Line numbers refer to that file. "Doc-only" marks claims I could not confirm in source.

## Status after this branch

The audit below describes the baseline at `86ee6c7`. This table says what changed on `feat/secure-by-default`. The module is still in early development and not ready for production use.

| Finding | Status | Commit |
|---|---|---|
| §1 Origin check on WebSocket runs after the 101 | Fixed. The check runs in the crossws `upgrade` hook; a bad origin gets a 403 and no 101. | `fc785bb` |
| §1 No identity check before the transport opens | Fixed with `auth: 'required'` and the `nuxt-realtime:authenticate` hook (polling 403, WebSocket 401). Opt-in. | `fc785bb` |
| §2 No `socket.data.user` | Fixed. The module sets it from `authenticate` before `io.use()` runs. | `fc785bb` |
| §2 `identify` cannot reject, skipped without `connectionId` | Partially fixed. `ctx.reject()` and `ctx.user` added. It still only runs when the client sent a `connectionId`; `authenticate` covers every connection. | `fc785bb` |
| §2 Identity race before `identify` completes | Fixed. No handler runs until `identify` has resolved. | `fc785bb` |
| §2 Client-supplied `info`, `ownerInfo` broadcast as identity | Fixed. The `nuxt-realtime:project` hook decides what is stored and broadcast; `null` under `auth: 'required'`. | `38cebb9` |
| §2 `lock:release` `meta` relayed verbatim | Documented limit. It stays client data. | `38cebb9` |
| §3 `storage:get`, `storage:set`, `storage:subscribe` ungated | Fixed. New `canWrite` hook and `canSubscribe` `kind: 'state'`. Allowed by default unless `auth: 'required'`. | `82d0e8b` |
| §3 Plain `lock:claim` ungated | Fixed. Gated by `canSubscribe` `kind: 'lock'`. | `82d0e8b` |
| §3 `canJoinRoom` once per connection | Fixed. Runs on every explicit join, so a reconnect re-checks. | `82d0e8b` |
| §3 Rate-limit drop leaves the client promise hanging | Fixed. Dropped messages with an ack get a failure answer. | `82d0e8b` |
| §3 Custom events ungated | Partially fixed. `guard()` gives them the built-in checks, but the app must call it. | `73b7763` |
| §4 Hook composition is order-dependent | Fixed. Hooks vote on their own context; any deny wins. | `82d0e8b` |
| §5b `canJoinRoom` not re-run on reconnect | Fixed. | `82d0e8b` |
| §5b Mid-session deny leaves presence and lock-room channels | Documented limit. Only the `room:` channel is left. | `82d0e8b` |
| §5c Presence and lock broadcasts stay on one instance | Fixed with Redis. They are relayed over pub/sub. | `30d8f25` |
| §5d Lock, presence and rooms of a crashed instance | Fixed. Instance liveness key plus `instanceTimeoutMs`. | `30d8f25` |
| §5d2 Lock lease not refreshed after reconnect | Fixed. The heartbeat reads owned locks from storage. | `30d8f25` |
| §5e Sticky sessions | Documented limit. Not tested. | docs |
| §5f `canPublish` `ctx.data` undocumented | Fixed in the docs. | docs |
| §5g Stale callout in `5.authentication.md` | Fixed in the docs. | docs |
| §5h Client handling of denials | Partially fixed. `useRealtimePresence().join()` resolves a boolean. `useRealtimeState` already logged the server error and is unchanged. The `*:subscribe` acks exist but the composables do not use them yet. | `82d0e8b` |
| §5i `canForceRelease` has no `socket` | Fixed. It has `socket` and `user`. | `82d0e8b` |
| Transport is Node only | Documented limit. | docs |

## 1. Transport checks

| Transport | Check that runs | Where | Verdict |
|---|---|---|---|
| Polling (`GET/POST /socket.io/`) | `allowRequest` (default: origin check) | Engine.IO `handleRequest`, :944-949 | **Gated for origin only.** No identity check. |
| WebSocket upgrade | `allowRequest` (same default) | crossws `websocket.open`, :951-962 | **Gated too late.** `open` fires *after* crossws has completed the upgrade (HTTP 101 already sent); rejection is `websocket.close(1008)`. So "no 101" is impossible today even for the origin check. |
| WebSocket, pre-101 | crossws `upgrade` hook | not used | **Ungated.** crossws 0.3.5 (the version Nitro 2.13 resolves) supports an async `upgrade(req)` that can return a `Response` and end the upgrade (`crossws/dist/adapters/node.mjs:59-62`). This is the place for a pre-101 reject. |
| `io.use()` middleware | app-supplied | `nuxt-realtime:io` hook, :222 | **Post-handshake on both transports.** Engine.IO has already opened (101 / polling 200 with sid) when Socket.IO runs `io.use`; rejection arrives as a `CONNECT_ERROR` packet. It cannot produce "no 101". |

**Runtime-verified** with a probe that copies the plugin's wiring using the versions Nitro 2.13.4 resolves (h3 1.15.11, crossws 0.3.5, engine.io 6.6.11, socket.io 4.8.4):

| Scenario | WebSocket result | Polling result |
|---|---|---|
| Reject in crossws `open` (today's origin check) | **101**, then close 1008 | n/a |
| `io.use()` calls `next(new Error())` | **101**, Engine.IO open packet with sid, then `44{"message":"Unauthorized"}`, close | **200 with sid**, then `44{...}` on the next poll |
| Reject in crossws `upgrade` (returns `new Response(null, {status: 401})`) | **401, no 101** | n/a |
| `allowRequest` calls `fn('denied', false)` | n/a | **403**, no sid |

The probe also showed a value stored against the request in `allowRequest` (polling) or `upgrade` (`request._req`, WebSocket) can be read back as `socket.request` in `io.on('connection')`, including after a polling-to-WebSocket upgrade. The upgrade request also goes through the crossws `upgrade` hook.

Limit: `request._req` and `peer._internal.nodeReq` exist only in crossws's Node adapter. The plugin already depends on `_internal.nodeReq`, so it is Node-only today (node-server, dev). Bun/Deno/Cloudflare presets are not supported either way.

Consequence for work item 2: `auth: 'required'` must be enforced at the transport layer (`allowRequest` + crossws `upgrade`), not via `socket.data.user` set in `io.use()`, because that data does not exist yet at that point. See the plan.

## 2. Identity

| Question | Finding |
|---|---|
| Is there a `socket.data.user` concept in the module? | **No.** The module never reads or writes `socket.data`. Only the docs (`5.authentication.md`) tell apps to set it. Closest thing is `identify`'s `ctx.info`. |
| `nuxt-realtime:identify` runs for every socket? | **No.** Only when the client sent a valid `auth.connectionId` (:251). A client that omits it skips the hook entirely and runs with `identity = socket.id`. |
| Can `identify` reject? | **No.** Errors are caught and logged, the connection continues (:256-258). Matches the doc text in `module.ts`. |
| `identify` result used where? | `info` is stored in the registry record (:280) and **never read back**. It is not used by presence or locks. |
| Is identity client-supplied? | **Yes by default.** `connectionId` comes from the handshake (:238). The hook may rebind it, otherwise a fresh client-chosen id is accepted. Reclaim needs the per-id secret (:242, `connection-registry.ts:reclaim`), which stops hijacking of an existing id but not choosing an arbitrary fresh one. |
| Client-controlled data broadcast as if it were identity | `presence:join.info` (:612, :625), `lock:claim.ownerInfo` (:450, :468), `lock:release.meta` (:483, :496). All relayed verbatim to other clients. |
| Race: messages before `identify` completes | Listeners are registered synchronously (:298-315). Handlers that `await identityReady` before acting are safe. Handlers that never await it: `storage:get/set/subscribe/unsubscribe/heartbeat`, `lock:unsubscribe`, `lock:unsubscribeRoom`, `event:unsubscribe`. So `storage:set`, `storage:subscribe` and `storage:get` run before (and regardless of) identification. |
| Room/lock/presence for a socket that never identified | **Works.** Identity falls back to `socket.id`; `canJoinRoom` is allow-by-default (:338), `canSubscribe` allow-by-default (:517, :767), `canPublish` allow-by-default (:787). |

## 3. Message matrix

Hook column: what can stop the message today. Limits: `K` = key length, `V` = value size, `R` = per-socket events/s (applies to every `on()` handler, :303-306), `C` = `maxKeysPerSocket` room capacity.

| Client message | Hook | Limits | Ack on deny | Verdict |
|---|---|---|---|---|
| `storage:get` | none | reserved-key check (:366), which also enforces `K` (`isReservedKey` returns true past `maxKeyLength`), `R` | `null` (indistinguishable from "no value") | **Ungated** (any connected socket reads any non-`_` key) |
| `storage:set` | **none** | reserved key (:381), `V` (:389), written-keys cap (:393), `R` | `{success:false,error}` for limits only | **Ungated.** The finding from the review. |
| `storage:subscribe` | **none** (note: `canSubscribe` is not called) | reserved (:412), `C` (:417), `R` | none | **Ungated.** Any socket reads any key's live updates. |
| `storage:unsubscribe` | n/a | reserved | none | n/a |
| `storage:heartbeat` | n/a | `R` | none | n/a (touches leases of own subscriptions) |
| `event:subscribe` | `canSubscribe` (kind `event`) (:768) | `K`, `C`, `R` | none (silent drop) | **Gated, allow-by-default**, no `data`, silent deny |
| `event:publish` | `canPublish` with `data` (:787) | `K`, `V`, `R` | `{success:false,error}` | **Gated, allow-by-default.** `ctx.data` already present: the brief's "payload visible to canPublish" is already true in source; docs say otherwise (doc/source mismatch). |
| `lock:claim` | `canJoinRoom` only if `room` is set (:456); no hook when `room` absent | `K`, `V` (ownerInfo), `R` | `{success:false,owned:false,error}` | **Partial.** Plain locks have no gate at all. |
| `lock:release` | none (ownership enforced in `releaseLock`) | `K`, `R` | `{success:false}` | Gated by ownership, not by hook |
| `lock:subscribe` | `canSubscribe` (kind `lock`) (:518) | `K`, `C`, `R` | empty state | **Gated, allow-by-default** |
| `lock:subscribeRoom` | `canJoinRoom` via `ensureRoomMembership` (:548) | `K`, `R` | `{}` | **Gated, allow-by-default, once per connection per room** |
| `lock:forceRelease` | `canForceRelease` (:583) | `K`, `R` | `{success:false,error}` | **Gated, deny-by-default** (the only deny-by-default hook). Note: runs even when the lock is not held, then errors. |
| `presence:join` | `canJoinRoom` (:618) | `K`, `V`, `R` | `{success:false,error}` | **Gated, allow-by-default.** `info` is client-supplied and broadcast. |
| `presence:leave` | none | `K`, `R` | `{success:true}` | n/a |
| `presence:subscribeRoom` | `canJoinRoom` (:662) | `K`, `R` | `{}` | **Gated, allow-by-default** |
| `room:join` | `canJoinRoom` (:685) | `K`, `R` | `{success:false,error}` | **Gated, allow-by-default, once per connection per room** (`isRoomMember` short-circuits, :336) |
| `room:leave` | none | `K`, `R` | `{success:true}` | n/a |
| any custom event the app registers | none from the module | none (the app's own `socket.on`, outside `on()`) | n/a | **Ungated** (documented) |
| Rate-limit overflow | n/a | `R` drops silently (:304) | **no ack, the client promise hangs** | Defect: a dropped call with an ack callback never answers |

## 4. Hook composition (today)

- Every gate hook receives one shared `ctx` with a mutable boolean `allow`, run through `nitroApp.hooks.callHook` (serial, registration order). A later hook can overwrite an earlier `allow = false` (:319-328, :338-348). **Order-dependent.** Defect.
- `canForceRelease` starts `false`, `canJoinRoom`/`canSubscribe`/`canPublish` start `true`.
- A throwing hook fails closed (:323-326, :342-347), except `identify` (swallowed, :256) and `canForceRelease` (the catch at :604 sends a generic error, still denied).

## 5. Other findings

| # | Finding | Verdict |
|---|---|---|
| a | `connectionId` "is not a credential" (docs). | **Source-verified**: id is public (broadcast as owner), reclaim needs the secret (`connection-registry.ts`). |
| b | `canJoinRoom` on reconnect | **Not re-run**: `isRoomMember` for the same `connectionId` is true until the grace sweep removes it, so a reconnecting socket re-joins the Socket.IO room with no hook call (:334-336, :359-360). Revoked permissions survive a reconnect inside the grace window. |
| c | Presence/rooms/locks across instances | Stored in `internal` storage, so shared only if the storage driver is shared (Redis). Socket.IO room membership (`presence:*`, `lockroom:*`, `lock:*`, `room:*`) is **per instance with no adapter** (`new Server()` at :101, no `@socket.io/redis-adapter`): a `presence:changed` / `lock:changed` emitted on instance A reaches only A's sockets. Only storage `watch` (`storage:updated`) and `event:publish` are relayed (`EVENT_CHANNEL`). **Source-verified from code reading; not yet tested.** Likely defect for multi-instance presence/locks. |
| d | Lock when the owner's instance dies | `registry.markStale` is only called by the owning instance's `disconnect` handler, so after a crash the `_conn:` record stays `staleAt: null` and the grace sweep never touches it. The lock is freed only by its TTL or by the lease cleanup (`claimLock` writes a lease, `lock.ts:91`; it expires after `idleThreshold`, default 1 h; never with `cleanup: false`). **Presence and room membership have no lease at all**, so they stay as ghosts in Redis until restart/flush. **Source-reading; not tested.** |
| d2 | Lock lease after a reconnect | `storage:heartbeat` refreshes lock leases only for the in-memory `ownedLocks` of the current socket (:441). A reclaimed connection's new socket starts with an empty set, so locks held across a reconnect stop being refreshed and the cleanup job releases them after `idleThreshold` while still in use. **Source-reading; not tested.** |
| h | Client handling of denials | `useRealtimeState` rolls back on `success:false` but surfaces nothing (logs only). `useRealtimePresence.join()` resolves `void` whatever the ack says. `useRealtimeRoom.join()` resolves `boolean`. `publish()` rejects with the server error. `event:subscribe`, `storage:subscribe` and `lock:subscribe` have no deny signal (empty state / silence). |
| i | `canForceRelease` context | Has no `socket`, so a hook cannot see who is asking beyond `connectionId`. |
| e | Sticky sessions | Engine.IO polling needs all requests of a session on one instance (in-memory sessions). **Doc-only / Engine.IO behavior; not tested here.** |
| f | `canPublish` payload | `ctx.data` is present in source (:787), docs do not say so. |
| g | Docs claim "custom handlers run alongside built-ins and cannot block them" | Still true for a handler on the same event name, but stale in effect: `canSubscribe`/`canPublish` hooks exist in source (module.ts:96-110), and the callout in `5.authentication.md:105` does not mention them. |

## 6. Answers to the three required checks

- **(a)** `allowRequest` runs on polling (Engine.IO, before the sid is issued) and on the WebSocket path (crossws `open`), but on WebSocket it runs **after** the 101 (runtime-verified, §1). The crossws `upgrade` hook is the missing pre-101 point. `io.use()` runs after the transport is open on both.
- **(b)** `identify` can be bypassed: omit `connectionId` and it never runs; it also cannot reject. Messages sent before it finishes hit the non-awaiting handlers (`storage:*`).
- **(c)** Yes. A socket that never passed `identify` can join rooms, claim locks, join presence and subscribe, as `identity = socket.id`.
