import { defineConfig } from 'vitest/config'
import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
import { ciMaxWorkers } from '../../packages/config/vitest-workers.mts'
import { designGallery } from './scripts/design-gallery.ts'
import { webComposition } from './scripts/web-composition.ts'

export default defineConfig({
  plugins: [webComposition(), designGallery()],
  test: {
    maxWorkers: ciMaxWorkers,
    environment: 'happy-dom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'scripts/composition-skin/*.test.ts'],
    // SPA still expanding; low floor, raise with page/component tests.
    coverage: makeCoverage('example-web', {
      statements: 10,
      lines: 10,
      branches: 20,
      functions: 12,
    }),
  },
})
