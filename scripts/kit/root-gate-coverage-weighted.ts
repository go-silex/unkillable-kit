import { createRequire } from 'node:module'
import { relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readAppWeights, weightedParts } from './root-gate-coverage-weights.ts'

const [file, workspace, ...args] = process.argv.slice(2)
const weights = readAppWeights(resolve(import.meta.dirname, '../..'), file, workspace)
if (!weights) throw new Error(`test-coverage: weights changed before execution: ${workspace}`)
// Vitest belongs to the App; the Kit root does not declare it.
const fromApp = createRequire(`${process.cwd()}/package.json`)
const { createVitest, parseCLI } = await import(pathToFileURL(fromApp.resolve('vitest/node')).href)

const { filter, options } = parseCLI(['vitest', 'run', ...args])
options.watch = false
process.env.TEST = 'true'
process.env.VITEST = 'true'
process.env.NODE_ENV ??= 'test'
const vitest = await createVitest(options)
// Keep Vitest's resolved sequencer (including custom sort and shuffle), replacing only sharding.
vitest.getSequencer().shard = async (files: { moduleId: string }[]) => {
  const { index, count } = vitest.config.shard
  const names = files.map((file) => relative(process.cwd(), file.moduleId).split(sep).join('/'))
  const selected = new Set(weightedParts(names, count, weights)[index - 1])
  return files.filter((_, i) => selected.has(names[i]))
}
try {
  await vitest.start(filter)
} finally {
  await vitest.exit()
}
