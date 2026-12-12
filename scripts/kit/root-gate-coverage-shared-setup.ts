import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Vitest belongs to the App, not to the Kit root containing this runner.
const fromApp = createRequire(join(process.cwd(), 'package.json'))
const vitestUrl = pathToFileURL(join(dirname(fromApp.resolve('vitest/node')), 'index.js')).href
const { TestRunner, vi } = await import(/* @vite-ignore */ vitestUrl)

export default class SharedCoverageRunner extends TestRunner {
  constructor(config: unknown) {
    super(config)
    if (this.workerState.environment.name !== 'node')
      throw new Error('shared coverage requires the node Vitest environment for every file')
  }

  onAfterRunFiles(files: unknown[]) {
    try {
      super.onAfterRunFiles(files)
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  }
}
