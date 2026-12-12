import { createHash, randomInt } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isProductApp, kitAppPrefixes } from './root-gate-enrollment.ts'

const DECLARATION = 'config/product/coverage-isolation.txt'
const SETUP = resolve(import.meta.dirname, 'root-gate-coverage-shared-setup.ts')

type SharedOptions = {
  isolate?: boolean
  unstubEnvs?: boolean
  unstubGlobals?: boolean
}

/** Mutate the parsed options before Vitest resolves the App configuration. */
export function applySharedOptions(options: SharedOptions): void {
  options.isolate = false
  options.unstubEnvs = true
  options.unstubGlobals = true
}

/** Admit only Product ordering that leaves the Kit in control of file sequencing. */
export function sharedViteOverrides(seed: number) {
  let forbiddenSequence: string | undefined
  return {
    forbiddenSequence: () => forbiddenSequence,
    overrides: {
      plugins: [
        {
          name: 'kit-coverage-shared-sequencer',
          enforce: 'post',
          config: {
            order: 'post',
            handler(config: { test?: { sequence?: Record<string, unknown> } }) {
              const sequence = config.test?.sequence
              for (const key of ['shuffle', 'seed', 'sequencer']) {
                if (sequence && key in sequence) forbiddenSequence ??= key
              }
              return { test: { sequence: { shuffle: { files: true, tests: false }, seed } } }
            },
          },
        },
      ],
    },
  }
}

/** Validate the final effective project after all Vitest plugin hooks have completed. */
export function configureSharedProjects(
  vitest: {
    projects: {
      config: {
        environment: string
        setupFiles: string[]
        pool: string
        isolate: boolean
        unstubEnvs: boolean
        unstubGlobals: boolean
        sequence: { shuffle: boolean; seed: number }
        runner?: string
      }
    }[]
    getRootProject: () => unknown
    getSequencer: () => { sort: (...args: never[]) => unknown }
  },
  workspace: string,
  seed: number,
  forbiddenSequence?: string,
): void {
  if (vitest.projects.length !== 1 || vitest.projects[0] !== vitest.getRootProject())
    throw new Error(`${workspace}: shared coverage does not allow projects`)
  const config = vitest.projects[0].config
  if (forbiddenSequence)
    throw new Error(
      `${workspace}: shared coverage does not allow Product sequence.${forbiddenSequence}`,
    )
  for (const key of ['isolate', 'unstubEnvs', 'unstubGlobals'] as const) {
    if (config[key] !== (key !== 'isolate'))
      throw new Error(`${workspace}: shared coverage requires ${key} to be ${key !== 'isolate'}`)
  }
  if (config.environment !== 'node')
    throw new Error(`${workspace}: shared coverage requires the node Vitest environment`)
  if (config.pool !== 'forks' && config.pool !== 'threads')
    throw new Error(`${workspace}: shared coverage does not allow pool ${config.pool}`)
  if (config.runner && config.runner !== SETUP)
    throw new Error(
      `${workspace}: shared coverage cannot use a custom Vitest runner; remove the shared declaration or the custom runner`,
    )
  if (config.sequence.shuffle !== false || config.sequence.seed !== seed)
    throw new Error(
      `${workspace}: shared coverage requires files-only sequence.shuffle and the Kit seed`,
    )
  if (vitest.getSequencer().constructor.name !== 'RandomSequencer')
    throw new Error(`${workspace}: shared coverage requires the Kit sequence.sequencer`)
  config.runner = SETUP
  config.setupFiles.push(SETUP)
}

/** Check the selected files after sharding, using Vitest's environment docblock grammar. */
export function configureSharedSequencer<T extends { moduleId: string }>(vitest: {
  getSequencer: () => { sort: (files: T[]) => Promise<T[]> }
}): void {
  const sequencer = vitest.getSequencer()
  const sort = sequencer.sort.bind(sequencer)
  sequencer.sort = async (files) => {
    await Promise.all(
      files.map(async ({ moduleId }) => {
        const source = await readFile(moduleId, 'utf8')
        const environment = source.match(/@(?:vitest|jest)-environment\s+([\w-]+)\b/)?.[1]
        if (environment && environment !== 'node')
          throw new Error(
            `${moduleId}: shared coverage requires the node Vitest environment for every file`,
          )
      }),
    )
    return sort(files)
  }
}

export function takeSharedSeed(args: string[]): number | undefined {
  const index = args.findIndex((arg) => arg.startsWith('--kit-shared-seed='))
  if (index < 0) return undefined
  const raw = args.splice(index, 1)[0].slice('--kit-shared-seed='.length)
  const seed = Number(raw)
  if (!(/^\d+$/.test(raw) && Number.isSafeInteger(seed)) || seed > 0xffffffff)
    throw new Error('test-coverage: invalid shared isolation seed')
  return seed
}

/** Stable across CI jobs for the same run attempt and part; random for local runs. */
export function coverageIsolationSeed(
  runId: string | undefined,
  runAttempt: string | undefined,
  partIndex: string,
): number {
  if (!(runId && runAttempt)) return randomInt(1, 0x7fffffff)
  return createHash('sha256')
    .update(`${runId}\0${runAttempt}\0${partIndex}`)
    .digest()
    .readUInt32BE(0)
}

function addCoverageWorkspaces(root: string, glob: string, bar: Set<string>): void {
  const match = /^(.+)\/\*$/.exec(glob)
  if (!match) throw new Error(`test-coverage: unsupported workspace glob "${glob}"`)
  const base = join(root, match[1])
  if (!existsSync(base)) return
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const workspace = `${match[1]}/${entry.name}`
    const path = join(root, workspace, 'package.json')
    if (!existsSync(path)) continue
    const pkg = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: Record<string, string> }
    if (pkg.scripts?.['test:coverage']) bar.add(workspace)
  }
}

/** Resolve the checkout declaration for part production and merge. */
export function checkoutCoverageIsolation(root: string): Set<string> {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    workspaces?: string[]
  }
  const bar = new Set<string>()
  for (const glob of manifest.workspaces ?? []) addCoverageWorkspaces(root, glob, bar)
  const kitApps = kitAppPrefixes(root)
  return loadCoverageIsolation(root, bar, (workspace) => isProductApp(workspace, kitApps))
}

function declareIsolation(
  fields: string[],
  origin: string,
  coverageBar: ReadonlySet<string>,
  isProductApp: (workspace: string) => boolean,
  declared: Set<string>,
): void {
  if (fields.length !== 2) throw new Error(`${origin}: expected "apps/<name> shared"`)
  const [workspace, mode] = fields
  if (!/^apps\/[A-Za-z0-9._-]+$/.test(workspace) || /\/\.{1,2}$/.test(workspace))
    throw new Error(`${origin}: invalid App ${workspace}`)
  if (mode !== 'shared') throw new Error(`${origin}: unknown isolation mode ${mode}`)
  if (!isProductApp(workspace)) throw new Error(`${origin}: ${workspace} is not a Product App`)
  if (!coverageBar.has(workspace))
    throw new Error(`${origin}: ${workspace} is not in the coverage bar`)
  if (declared.has(workspace)) throw new Error(`${origin}: duplicate App ${workspace}`)
  declared.add(workspace)
}

/** Resolve the entire Product declaration against the discovered coverage bar. */
export function loadCoverageIsolation(
  root: string,
  coverageBar: ReadonlySet<string>,
  isProductApp: (workspace: string) => boolean,
): Set<string> {
  const path = join(root, DECLARATION)
  const stat = statSync(path, { throwIfNoEntry: false })
  if (!stat) return new Set()
  if (!stat.isFile()) throw new Error(`${DECLARATION}: expected a file`)
  const declared = new Set<string>()
  for (const [index, raw] of readFileSync(path, 'utf8').split('\n').entries()) {
    const fields = raw
      .split('#', 1)[0]
      .split(/[ \t]+/)
      .filter(Boolean)
    if (!fields.length) continue
    declareIsolation(fields, `${DECLARATION}:${index + 1}`, coverageBar, isProductApp, declared)
  }
  return declared
}
