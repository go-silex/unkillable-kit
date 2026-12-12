import { createRequire } from 'node:module'
import { relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  applySharedOptions,
  configureSharedProjects,
  configureSharedSequencer,
  sharedViteOverrides,
  takeSharedSeed,
} from './root-gate-coverage-isolation.ts'
import { readAppWeights, weightedParts } from './root-gate-coverage-weights.ts'

const [file, workspace, ...args] = process.argv.slice(2)
const sharedSeed = takeSharedSeed(args)
const weights =
  file === '-' ? undefined : readAppWeights(resolve(import.meta.dirname, '../..'), file, workspace)
if (file !== '-' && !weights)
  throw new Error(`test-coverage: weights changed before execution: ${workspace}`)
// Vitest belongs to the App; the Kit root does not declare it.
const fromApp = createRequire(`${process.cwd()}/package.json`)
const { createVitest, parseCLI } = await import(pathToFileURL(fromApp.resolve('vitest/node')).href)

const { filter, options } = parseCLI(['vitest', 'run', ...args])
if (sharedSeed !== undefined) applySharedOptions(options)
options.watch = false
process.env.TEST = 'true'
process.env.VITEST = 'true'
process.env.NODE_ENV ??= 'test'
const shared = sharedSeed === undefined ? undefined : sharedViteOverrides(sharedSeed)
const vitest = await createVitest(options, shared?.overrides ?? {})
try {
  if (sharedSeed !== undefined) {
    configureSharedProjects(vitest, workspace, sharedSeed, shared?.forbiddenSequence())
    configureSharedSequencer(vitest)
  }
  // Keep Vitest's resolved sequencer (including custom sort and shuffle), replacing only sharding.
  if (weights)
    vitest.getSequencer().shard = async (files: { moduleId: string }[]) => {
      const { index, count } = vitest.config.shard
      const names = files.map((file) => relative(process.cwd(), file.moduleId).split(sep).join('/'))
      const selected = new Set(weightedParts(names, count, weights)[index - 1])
      return files.filter((_, i) => selected.has(names[i]))
    }
  await vitest.start(filter)
} finally {
  await vitest.exit()
}
