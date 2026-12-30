import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  createOmittedProduct,
  PRODUCT_APP,
  passesOptionalSuites,
  verifyAlertsUpload,
} from './lib/outer-proof-checkout.ts'
import { cleanupOuterProof } from './lib/outer-proof-finalize.ts'
import {
  outerProofShards,
  rootOutput,
  stageOuterProofReceipts,
  toolingOutput,
} from './lib/outer-proof-receipts.ts'
import { commandInert } from './lib/workflow-log.ts'
import { resolveTreeIdentity } from './resolve-tree-identity.ts'
import { gateEnv, gateFlags } from './root-gate-recipe.ts'

const source = process.cwd()
const env = gateEnv()
for (const name of Object.keys(env)) {
  if (/^(GIT_|GITHUB_|COVERAGE_|BUN_CONFIG_)/.test(name)) delete env[name]
}
Object.assign(env, {
  BUN_OPTIONS: '--no-env-file',
  ROOT_GATE_INVOKER_BUN_OPTIONS: '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  CI: 'true',
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'push',
  // A hosted main push selects product-contract. The join stays --outer-proof-join, not the light push.
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'example-org/example-product',
  GITHUB_RUN_ID: process.env.GITHUB_RUN_ID ?? '1',
  GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT ?? '1',
})

const full = [...gateFlags, 'run', 'validate:full', '--']
const contract = '--product-contract'
const status = (ok: boolean) => (ok ? 'success' : 'failure')
const seconds = (start: number) => ((performance.now() - start) / 1000).toFixed(2)

function run(tree: string, args: string[], capture = false, childEnv = env) {
  const { promise, resolve, reject } = Promise.withResolvers<{ ok: boolean; out: string }>()
  const child = spawn(process.execPath, args, {
    cwd: tree,
    env: childEnv,
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  })
  let out = ''
  child.stdout?.setEncoding('utf8').on('data', (text: string) => {
    out += text
  })
  child.once('error', reject)
  child.once('close', (code) => resolve({ ok: code === 0, out }))
  return promise
}

async function phase(name: string, work: () => boolean | Promise<boolean>) {
  const start = performance.now()
  let ok = false
  try {
    ok = await work()
    return ok
  } finally {
    console.log(`outer-proof: ${name}: ${status(ok)} (${seconds(start)} s)`)
  }
}

async function plan<T>(tree: string, args: string[], childEnv = env): Promise<T> {
  const { ok, out } = await run(tree, [...full, ...args], true, childEnv)
  if (!ok) throw new Error(`validate:full ${args.join(' ')} failed`)
  return JSON.parse(out) as T
}

async function gate(tree: string, ...args: string[]) {
  return (await run(tree, [...full, ...args])).ok
}

const receiptName = (workspace: string) => `root-coverage-${workspace.replace('/', '__')}.json`
type Partition = { id: string; workspace: string; count: number; indices: number[] }
type ToolingPlan = {
  toolingScope: string
  toolingShards: { index: number; count: number }[]
}

async function coverageDiscovery(tree: string) {
  const kitEnv = { ...env, GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY }
  const listings = [
    plan<{ workspaces: string[] }[]>(source, ['--coverage-plan'], kitEnv),
    plan<{ workspaces: string[] }[]>(tree, ['--coverage-plan']),
    plan<Partition[]>(tree, ['--coverage-parts-plan']),
  ] as const
  // All read-only listings end before a refusal can remove the Product checkout.
  await Promise.allSettled(listings)
  const [kit, product, parts] = await Promise.all(listings)
  const kitPackages = kit
    .flatMap(({ workspaces }) => workspaces)
    .filter((ws) => ws.startsWith('packages/'))
    .sort()
  const productWorkspaces = product.flatMap(({ workspaces }) => workspaces)
  if (
    kitPackages.length === 0 ||
    JSON.stringify([...productWorkspaces].sort()) !== JSON.stringify(kitPackages)
  )
    throw new Error('all-omitted Product coverage inventory differs from Kit packages')
  if (!parts.length || parts.some(({ workspace }) => workspace !== PRODUCT_APP))
    throw new Error('all-omitted Product requires its Product App partition')
  console.log(
    `outer-proof: discovered ${kitPackages.length} unpartitioned Kit packages; coverage is proved by the normal Kit CI join`,
  )
  return true
}
async function mergePartition(tree: string, raw: string, receipt: string, part: Partition) {
  const { id, workspace, count, indices } = part
  let ok = true
  mkdirSync(raw)
  for (const index of indices) {
    const output = join(
      raw,
      `coverage-raw-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-${id}-${index}-of-${count}`,
    )
    const passed = await gate(
      tree,
      '--ci-coverage-part',
      workspace,
      `${index}/${count}`,
      '--raw',
      output,
    )
    if (!passed) ok = false
  }
  return (
    ok && (await gate(tree, '--ci-coverage-merge', workspace, '--raw', raw, '--receipt', receipt))
  )
}

async function partitions(tree: string, receipts: string, temp: string) {
  const parts = await plan<Partition[]>(tree, ['--coverage-parts-plan'])
  let ok = true
  for (const part of parts) {
    const raw = join(temp, `raw-${part.id}`)
    const receipt = join(receipts, receiptName(part.workspace))
    if (!(await mergePartition(tree, raw, receipt, part))) ok = false
  }
  return ok
}

async function productTooling(tree: string, receipts: string, only?: number) {
  const { toolingScope, toolingShards } = await plan<ToolingPlan>(tree, [contract, '--plan'])
  const batches = outerProofShards.filter((shard) => shard.startsWith('tooling-'))
  if (toolingScope !== 'product-contract' || toolingShards.length !== batches.length)
    throw new Error('synthetic Product push did not yield both product-contract batches')
  const selected = toolingShards.filter(({ index }) => only === undefined || index === only)
  if (!selected.length) throw new Error('invalid Product Tooling shard selection')
  let ok = true
  for (const { index, count } of selected) {
    const dir = join(receipts, `tooling-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-${index}`)
    mkdirSync(dir)
    const receipt = join(dir, `tooling-${index}.json`)
    const passed = await phase(`Product Tooling shard ${index}`, () =>
      gate(tree, contract, '--ci-tooling-shard', `${index}/${count}`, '--receipt', receipt),
    )
    const optional = await phase(`Product optional suites shard ${index}`, () =>
      passesOptionalSuites(tree, index, env),
    )
    if (!(passed && optional)) ok = false
  }
  return ok
}

async function buildAlertsWorker(tree: string, temp: string) {
  const { ok } = await run(
    tree,
    [...gateFlags, '--no-install', 'run', '--filter', basename(PRODUCT_APP), 'build'],
    false,
    {
      PATH: env.PATH,
      HOME: temp,
      CI: 'true',
      BUN_OPTIONS: '--no-env-file',
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    },
  )
  if (!ok) return false

  await verifyAlertsUpload(tree)
  return true
}

function producers(tree: string, output: string, temp: string) {
  const root = join(output, rootOutput)
  const tools = join(output, toolingOutput)
  return {
    core: () =>
      phase(
        'Core',
        async () =>
          (await phase('Product alerts Worker dry build', () => buildAlertsWorker(tree, temp))) &&
          (await gate(tree, '--ci-group', 'core', '--receipt', join(root, 'root-core.json'))),
      ),
    parts: () => phase('Coverage partitions', () => partitions(tree, root, temp)),
    tooling: (index?: number) => phase('Product Tooling', () => productTooling(tree, tools, index)),
  }
}

type Results = { core: boolean; parts: boolean; tooling: boolean }
async function joins(tree: string, output: string, results: Results) {
  return phase('joins', async () => {
    const toolingJoin = await gate(
      tree,
      contract,
      '--ci-tooling-join',
      join(output, toolingOutput),
      '--producers-result',
      status(results.tooling),
    )
    const rootJoin = await gate(
      tree,
      '--outer-proof-join',
      join(output, rootOutput),
      '--producers-result',
      status(results.core && toolingJoin),
      '--parts-result',
      status(results.parts),
    )
    return toolingJoin && rootJoin
  })
}

type Mode =
  | { kind: 'local' }
  | { kind: 'shard'; shard: string; output: string }
  | { kind: 'join'; downloads: string }

function parseArgs(args: string[]): Mode {
  const [flag, first, second] = args
  if (args.length === 0) return { kind: 'local' }
  if (flag === '--join' && args.length === 2 && first)
    return { kind: 'join', downloads: resolve(first) }
  if (
    flag === '--shard' &&
    args.length === 3 &&
    first &&
    second &&
    outerProofShards.includes(first)
  ) {
    return { kind: 'shard', shard: first, output: resolve(second) }
  }
  throw new Error('usage: kit:outer-proof [--shard <name> <receipt-output> | --join <downloads>]')
}

async function prove(temp: string, mode: Mode) {
  const tree = join(temp, 'product')
  const output = mode.kind === 'shard' ? mode.output : join(temp, 'receipts')
  env.RUNNER_TEMP = temp
  await phase('checkout', () => {
    env.GITHUB_SHA = createOmittedProduct(source, tree, env)
    console.log(`outer-proof: Product checkout ${env.GITHUB_SHA}`)
    mkdirSync(output)
    mkdirSync(join(output, rootOutput))
    mkdirSync(join(output, toolingOutput))
    return true
  })
  if (mode.kind !== 'shard') await phase('Coverage discovery', () => coverageDiscovery(tree))
  if (mode.kind === 'join') {
    stageOuterProofReceipts(
      mode.downloads,
      output,
      `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
    )
    // The hosted aggregate invokes the joins only after the producer matrix succeeds.
    return joins(tree, output, { core: true, parts: true, tooling: true })
  }
  const install = await phase(
    'frozen install',
    async () => (await run(tree, [...gateFlags, '--no-install', 'scripts/kit/ci-install.ts'])).ok,
  )
  if (!install) return false

  const jobs = producers(tree, output, temp)
  if (mode.kind === 'shard') {
    const { shard } = mode
    if (shard === 'core' || shard === 'parts') return jobs[shard]()
    return jobs.tooling(Number(shard.slice('tooling-'.length)))
  }
  const core = await jobs.core()
  const parts = await jobs.parts()
  const toolingPassed = await jobs.tooling()
  return joins(tree, output, { core, parts, tooling: toolingPassed })
}

const start = performance.now()
let temp: string | undefined
try {
  if (resolveTreeIdentity({ root: source, env: gateEnv() }).mode !== 'kit')
    throw new Error('this command requires a Kit checkout')
  temp = mkdtempSync(join(tmpdir(), 'kit-outer-proof-'))
  if (!(await prove(temp, parseArgs(process.argv.slice(2))))) process.exitCode = 1
} catch (error) {
  console.error(
    `outer-proof: ${commandInert(error instanceof Error ? error.message : String(error))}`,
  )
  process.exitCode = 1
} finally {
  if (temp) cleanupOuterProof(temp)
  console.log(`outer-proof: total (${seconds(start)} s)`)
}
