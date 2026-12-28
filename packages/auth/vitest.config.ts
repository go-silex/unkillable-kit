import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'
import { makeCoverage } from '../config/vitest-coverage.mts'
import { ciMaxWorkers } from '../config/vitest-workers.mts'

export default defineConfig({
  plugins: [react()],
  test: {
    maxWorkers: ciMaxWorkers,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['./src/react/test-setup.ts'],
    coverage: makeCoverage('auth', {
      statements: 80,
      lines: 80,
      branches: 70,
      functions: 70,
    }),
  },
})
