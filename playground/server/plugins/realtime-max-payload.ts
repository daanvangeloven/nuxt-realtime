// Example of extending the module: a custom socket event gated like the built-in
// `event:publish` (rate limit, size limit, canPublish hooks) plus an afterPublish hook.
import type { Server } from 'socket.io'

export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('nuxt-realtime:io', (io: Server) => {
    io.on('connection', (socket) => {
      socket.on('announce', async (text: string, ack?: (r: unknown) => void) => {
        const verdict = await guard(socket, { kind: 'publish', name: 'announcements', data: text })
        if (!verdict.allowed) return ack?.({ success: false, error: verdict.reason })
        await useRealtimeServer().publish('announcements', text)
        ack?.({ success: true })
      })
    })
  })

  nitroApp.hooks.hook('nuxt-realtime:afterPublish', (ctx) => {
    console.log(`[realtime] ${ctx.source} published on ${ctx.channel}`)
  })
})
