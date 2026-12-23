import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    tsconfigPaths({
      ignoreConfigErrors: true,
    }),
  ],
  test: {
    environment: 'node',
    fileParallelism: false,
    hookTimeout: 30_000,
    include: ['src/**/*.test.{ts,tsx}', 'dev/**/*.int.spec.ts', 'dev/int.spec.ts'],
    passWithNoTests: true,
    server: {
      deps: {
        inline: ['@payloadcms/ui'],
      },
    },
    testTimeout: 30_000,
  },
})
