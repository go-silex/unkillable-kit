import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { kitAppPrefix, loadKitApps } from './lib/kit-apps.ts'
import { weightsFromBlobs } from './root-gate-coverage-measure.ts'
import { loadWeights, weightedParts } from './root-gate-coverage-weights.ts'
import { isProductApp } from './root-gate-enrollment.ts'

const root = resolve(import.meta.dirname, '../..')
const [mode, workspace, ...args] = process.argv.slice(2)
if (!(workspace && ['print', 'refresh'].includes(mode)))
  throw new Error(
    'usage: bun scripts/kit/root-gate-coverage-weights-cli.ts print <workspace> | refresh <workspace> <raw-part-dir>...',
  )
const plan = spawnSync(process.execPath, ['run', 'scripts/kit/test-coverage.ts'], {
  cwd: root,
  env: { ...process.env, COVERAGE_LIST_PARTS: '1' },
  encoding: 'utf8',
})
if (plan.status !== 0) throw new Error(plan.stderr || 'partition declarations failed')
const partitions = new Map(
  plan.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, count] = line.split(' ')
      return [name, count]
    }),
)
const count = Number(partitions.get(workspace))
if (!count) throw new Error(`${workspace} is not a declared partition`)
if (mode === 'refresh') {
  console.log(JSON.stringify({ [workspace]: weightsFromBlobs(workspace, args) }, null, 2))
} else {
  if (args.length) throw new Error('print takes only a workspace')
  const { apps, omitted } = loadKitApps(root)
  const kit = new Set(apps.map(kitAppPrefix))
  const absent = new Set(omitted.map((name) => `apps/${name}`))
  const weights = loadWeights(root, partitions, (name) => isProductApp(name, kit), absent).get(
    workspace,
  )
  const cwd = join(root, workspace)
  const temp = mkdtempSync(join(tmpdir(), 'coverage-weights-'))
  try {
    const list = (index?: number) => {
      const output = join(temp, `list-${index ?? 0}.json`)
      const command = ['vitest', 'list', '--filesOnly', `--json=${output}`]
      if (index) command.push(`--shard=${index}/${count}`)
      const result = spawnSync('bunx', command, { cwd, encoding: 'utf8' })
      if (result.status !== 0)
        throw new Error(result.stderr || result.stdout || 'Vitest listing failed')
      const files = JSON.parse(readFileSync(output, 'utf8')) as { file: string }[]
      return files.map(({ file }) => relative(cwd, file).split(sep).join('/'))
    }
    const parts = weights
      ? weightedParts(list(), count, weights)
      : Array.from({ length: count }, (_, i) => list(i + 1))
    console.log(
      JSON.stringify({ workspace, mode: weights ? 'weighted' : 'native', parts }, null, 2),
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
