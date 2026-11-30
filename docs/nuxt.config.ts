// https://nuxt.com/docs/api/configuration/nuxt-config
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export default defineNuxtConfig({
  modules: [
    '@nuxt/eslint',
    '@nuxt/image',
    '@nuxt/ui',
    '@nuxt/content',
    '@barzhsieh/nuxt-content-mermaid',
    'nuxt-og-image',
    '@nuxt/fonts',
    'nuxt-llms',
    '@nuxtjs/sitemap',
  ],

  devtools: {
    enabled: true,
  },

  css: ['~/assets/css/main.css'],

  site: {
    url: 'https://nuxtrealtime.com',
    name: 'Nuxt Realtime',
  },

  content: {
    build: {
      markdown: {
        toc: {
          searchDepth: 1,
        },
      },
    },
  },

  experimental: {
    asyncContext: true,
  },

  compatibilityDate: '2026-06-08',

  nitro: {
    prerender: {
      routes: [
        '/',
        '/llms.txt',
        '/llms-full.txt',
        '/sitemap.xml',
      ],
      crawlLinks: true,
      autoSubfolderIndex: false,
    },
    externals: {
      // Rolldown emits a broken relative import for unhead/dist/minify.mjs when unhead is external, so every SSR request 500s
      inline: ['unhead'],
      traceOptions: {
        ignore: path => !existsSync(resolve('/', path)),
      },
    },
  },

  eslint: {
    config: {
      stylistic: {
        commaDangle: 'never',
        braceStyle: '1tbs',
      },
    },
  },

  fonts: {
    families: [
      { name: 'Public Sans', weights: [400, 500, 600, 700] },
      { name: 'Inter', weights: [400, 500, 600, 700] },
    ],
  },

  icon: {
    provider: 'iconify',
  },

  llms: {
    domain: 'https://nuxtrealtime.com',
    title: 'Nuxt Realtime',
    description: 'WebSockets for Nuxt: realtime shared state, events, presence and locks over Socket.IO, with auth and Redis scaling built in. Install with `npx nuxi module add nuxt-realtime`.',
    full: {
      title: 'Nuxt Realtime full documentation',
      description: 'Complete Nuxt Realtime documentation in one file.',
    },
  },
})
