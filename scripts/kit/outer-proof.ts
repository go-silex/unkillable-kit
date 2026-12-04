import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { ALERTS_CONFIG, createOmittedProduct, PRODUCT_APP } from './lib/outer-proof-checkout.ts'
import {
  outerProofShards,
  rootOutput,
  stageOuterProofReceipts,
  toolingOutput,
} from './lib/outer-proof-receipts.ts'
import { resolveTreeIdentity } from './resolve-tree-identity.ts'
import { gateEnv, gateFlags } from './root-gate-recipe.ts'

const source = process.cwd()
const repository = 'example-org/example-product'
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
  GITHUB_REPOSITORY: repository,
  GITHUB_RUN_ID: process.env.GITHUB_RUN_ID ?? '1',
  GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT ?? '1',
})

const full = 'validate:full'
const tooling = 'validate:tooling'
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

function rootArgs(recipe: string, ...options: string[]) {
  return [...gateFlags, 'run', recipe, '--', ...options]
}

async function plan<T>(tree: string, recipe: string, flag: string): Promise<T> {
  const { ok, out } = await run(tree, rootArgs(recipe, flag), true)
  if (!ok) throw new Error(`${recipe} ${flag} failed`)
  return JSON.parse(out) as T
}

async function gate(tree: string, recipe: string, ...args: string[]) {
  return (await run(tree, rootArgs(recipe, ...args))).ok
}

const receiptName = (workspace: string) => `root-coverage-${workspace.replace('/', '__')}.json`
type Partition = { id: string; workspace: string; count: number; indices: number[] }
type ToolingPlan = { toolingShards: { index: number; count: number }[] }

async function coverage(tree: string, receipts: string) {
  const groups = await plan<{ workspaces: string[] }[]>(tree, full, '--coverage-plan')
  let ok = true
  // Each Root coverage command clears the checkout's shared coverage directory.
  for (const { workspaces } of groups) {
    for (const workspace of workspaces) {
      const passed = await gate(
        tree,
        full,
        '--ci-coverage-shard',
        workspace,
        '--receipt',
        join(receipts, receiptName(workspace)),
      )
      if (!passed) ok = false
    }
  }
  return ok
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
      full,
      '--ci-coverage-part',
      workspace,
      `${index}/${count}`,
      '--raw',
      output,
    )
    if (!passed) ok = false
  }
  return (
    ok &&
    (await gate(tree, full, '--ci-coverage-merge', workspace, '--raw', raw, '--receipt', receipt))
  )
}

async function partitions(tree: string, receipts: string, temp: string) {
  const parts = await plan<Partition[]>(tree, full, '--coverage-parts-plan')
  let ok = true
  for (const part of parts) {
    const passed = await mergePartition(
      tree,
      join(temp, `raw-${part.id}`),
      join(receipts, receiptName(part.workspace)),
      part,
    )
    if (!passed) ok = false
  }
  return ok
}

async function productTooling(tree: string, receipts: string, only?: number) {
  const { toolingShards } = await plan<ToolingPlan>(tree, tooling, '--plan')
  const selected =
    only === undefined ? toolingShards : toolingShards.filter(({ index }) => index === only)
  if (!selected.length) throw new Error('no Product Tooling shard selected')
  let ok = true
  for (const { index, count } of selected) {
    const dir = join(receipts, `tooling-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-${index}`)
    mkdirSync(dir)
    if (
      !(await gate(
        tree,
        tooling,
        '--ci-tooling-shard',
        `${index}/${count}`,
        '--receipt',
        join(dir, `tooling-${index}.json`),
      ))
    )
      ok = false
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

  // The actual upload must contain executable code and the untruncated string binding.
  const upload = readFileSync(join(tree, PRODUCT_APP, 'dist/upload.multipart'))
  const end = upload.indexOf('\r\n')
  const boundary = end > 2 && end <= 72 && upload.toString('ascii', 0, end).match(/^--([-\w]+)$/)
  if (!boundary) throw new Error('Product alerts dry build did not emit a multipart upload')
  const form = await new Response(upload, {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary[1]}` },
  }).formData()
  const metadata = form.get('metadata')
  if (typeof metadata !== 'string')
    throw new Error('Product alerts dry build did not emit Worker metadata')
  const { main_module, bindings } = JSON.parse(metadata) as {
    main_module?: string
    bindings?: { name: string; type: string; text?: string }[]
  }
  const module = main_module && form.get(main_module)
  if (!(module instanceof File) || module.size === 0)
    throw new Error('Product alerts dry build did not emit its Worker module')
  const config = JSON.stringify(JSON.parse(readFileSync(join(tree, ALERTS_CONFIG), 'utf8')))
  if (
    !bindings?.some(
      ({ name, type, text }) =>
        name === 'PRODUCTION_ALERTS_CONFIG' && type === 'plain_text' && text === config,
    )
  ) {
    throw new Error('Product alerts upload does not contain its validated config string')
  }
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
          (await gate(tree, full, '--ci-group', 'core', '--receipt', join(root, 'root-core.json'))),
      ),
    coverage: () => phase('Coverage workspaces', () => coverage(tree, root)),
    parts: () => phase('Coverage partitions', () => partitions(tree, root, temp)),
    tooling: (index?: number) => phase('Product Tooling', () => productTooling(tree, tools, index)),
  }
}

type Results = { core: boolean; coverage: boolean; parts: boolean; tooling: boolean }
async function joins(tree: string, output: string, results: Results) {
  return phase('joins', async () => {
    const toolingJoin = await gate(
      tree,
      tooling,
      '--ci-tooling-join',
      join(output, toolingOutput),
      '--producers-result',
      status(results.tooling),
    )
    const rootJoin = await gate(
      tree,
      full,
      '--ci-join',
      join(output, rootOutput),
      '--producers-result',
      status(results.core && toolingJoin),
      '--coverage-result',
      status(results.coverage),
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
  if (mode.kind === 'join') {
    stageOuterProofReceipts(
      mode.downloads,
      output,
      `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
    )
    // The hosted aggregate invokes the joins only after the producer matrix succeeds.
    return joins(tree, output, { core: true, coverage: true, parts: true, tooling: true })
  }
  const install = await phase(
    'frozen install',
    async () => (await run(tree, [...gateFlags, '--no-install', 'scripts/kit/ci-install.ts'])).ok,
  )
  if (!install) return false

  const jobs = producers(tree, output, temp)
  if (mode.kind === 'shard') {
    const { shard } = mode
    if (shard === 'core' || shard === 'coverage' || shard === 'parts') return jobs[shard]()
    return jobs.tooling(Number(shard.slice('tooling-'.length)))
  }
  const core = await jobs.core()
  const coveragePassed = await jobs.coverage()
  const parts = await jobs.parts()
  const toolingPassed = await jobs.tooling()
  return joins(tree, output, { core, coverage: coveragePassed, parts, tooling: toolingPassed })
}

const start = performance.now()
let temp: string | undefined
try {
  if (resolveTreeIdentity({ root: source, env: gateEnv() }).mode !== 'kit') {
    throw new Error('this command requires a Kit checkout')
  }
  temp = mkdtempSync(join(tmpdir(), 'kit-outer-proof-'))
  if (!(await prove(temp, parseArgs(process.argv.slice(2))))) process.exitCode = 1
} catch (error) {
  console.error(`outer-proof: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  if (temp) rmSync(temp, { recursive: true, force: true })
  console.log(`outer-proof: total (${seconds(start)} s)`)
}
