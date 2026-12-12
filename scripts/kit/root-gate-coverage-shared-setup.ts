import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Vitest belongs to the App, not to the Kit root containing this runner.
const fromApp = createRequire(join(process.cwd(), 'package.json'))
const vitestUrl = pathToFileURL(join(dirname(fromApp.resolve('vitest/node')), 'index.js')).href
const { TestRunner, vi } = await import(/* @vite-ignore */ vitestUrl)

// Setup-file re-evaluation must never replace the runner's first worker snapshot.
const timerKey = Symbol.for('kit.coverage.shared.original-clock')
const captureTimers = () => ({
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setImmediate: globalThis.setImmediate,
  clearImmediate: globalThis.clearImmediate,
  queueMicrotask: globalThis.queueMicrotask,
  Date: globalThis.Date,
  Intl: globalThis.Intl,
  temporalPresent: 'Temporal' in globalThis,
  Temporal: Reflect.get(globalThis, 'Temporal'),
  performance: globalThis.performance,
  performanceNow: Object.getOwnPropertyDescriptor(globalThis.performance, 'now'),
  nextTick: process.nextTick,
  hrtime: process.hrtime,
  hrtimeBigint: process.hrtime.bigint,
})
const timers: ReturnType<typeof captureTimers> =
  Reflect.get(globalThis, timerKey) ?? captureTimers()
if (!Reflect.has(globalThis, timerKey)) Reflect.set(globalThis, timerKey, timers)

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
      globalThis.setTimeout = timers.setTimeout
      globalThis.clearTimeout = timers.clearTimeout
      globalThis.setInterval = timers.setInterval
      globalThis.clearInterval = timers.clearInterval
      globalThis.setImmediate = timers.setImmediate
      globalThis.clearImmediate = timers.clearImmediate
      globalThis.queueMicrotask = timers.queueMicrotask
      globalThis.Date = timers.Date
      globalThis.Intl = timers.Intl
      if (timers.temporalPresent) Reflect.set(globalThis, 'Temporal', timers.Temporal)
      else Reflect.deleteProperty(globalThis, 'Temporal')
      globalThis.performance = timers.performance
      if (timers.performanceNow)
        Object.defineProperty(globalThis.performance, 'now', timers.performanceNow)
      else Reflect.deleteProperty(globalThis.performance, 'now')
      process.nextTick = timers.nextTick
      process.hrtime = timers.hrtime
      process.hrtime.bigint = timers.hrtimeBigint
    }
  }
}
