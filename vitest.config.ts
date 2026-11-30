import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineConfig } from 'vitest/config'

// Resolve h3/crossws the way Nitro does: the root copies are newer majors with a different API.
const fromNitro = createRequire(createRequire(import.meta.url).resolve('nitropack/package.json'))
const h3Dir = dirname(fromNitro.resolve('h3/package.json'))

export default defineConfig({
  define: {
    'import.meta.client': true,
    'import.meta.server': false,
  },
  resolve: {
    alias: {
      'h3': join(h3Dir, 'dist/index.mjs'),
      'nitro-crossws/adapters/node': fromNitro.resolve('crossws/adapters/node'),
    },
  },
  test: {
    fsModuleCache: false,
    exclude: ['**/node_modules/**', '**/.git/**', '**/dist/**'],
  },
})
