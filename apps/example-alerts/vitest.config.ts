import { defineConfig } from 'vitest/config'
import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
import { ciMaxWorkers } from '../../packages/config/vitest-workers.mts'

export default defineConfig({
  test: {
    maxWorkers: ciMaxWorkers,
    include: ['src/**/*.test.ts'],
    coverage: makeCoverage('example-alerts', { lines: 100 }),
  },
})
