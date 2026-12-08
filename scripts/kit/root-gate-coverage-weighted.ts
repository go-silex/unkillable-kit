import { createRequire } from 'node:module'
import { relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type Weights, weightedParts } from './root-gate-coverage-weights.ts'

const [encodedWeights, ...args] = process.argv.slice(2)
const weights: Weights = JSON.parse(encodedWeights)
// Vitest belongs to the App; the Kit root does not declare it.
const fromApp = createRequire(`${process.cwd()}/package.json`)
const { BaseSequencer, createVitest, parseCLI } = await import(
  pathToFileURL(fromApp.resolve('vitest/node')).href
)

class WeightedSequencer extends BaseSequencer {
  async shard(files: { moduleId: string }[]) {
    const { index, count } = this.ctx.config.shard
    const names = files.map((file) => relative(process.cwd(), file.moduleId).split(sep).join('/'))
    const selected = new Set(weightedParts(names, count, weights)[index - 1])
    return files.filter((_, i) => selected.has(names[i]))
  }
}

const { filter, options } = parseCLI(['vitest', 'run', ...args])
options.watch = false
process.env.TEST = 'true'
process.env.VITEST = 'true'
process.env.NODE_ENV ??= 'test'
const vitest = await createVitest(options, { test: { sequence: { sequencer: WeightedSequencer } } })
try {
  await vitest.start(filter)
} finally {
  await vitest.exit()
}
