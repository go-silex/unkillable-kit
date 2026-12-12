import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Vitest belongs to the App, not to the Kit root containing this setup file.
const fromApp = createRequire(join(process.cwd(), 'package.json'))
const vitestUrl = pathToFileURL(join(dirname(fromApp.resolve('vitest/node')), 'index.js')).href
const { aroundAll, vi } = await import(/* @vite-ignore */ vitestUrl)
aroundAll(async (runSuite: () => Promise<void>) => {
  try {
    await runSuite()
  } finally {
    vi.useRealTimers()
  }
})
