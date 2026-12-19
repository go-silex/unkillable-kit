import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { WorkerTarget } from './root-gate-better-auth-worker'

export type BundleInputs = Record<
  string,
  { imports: { original?: string; path: string; external?: boolean }[] }
>
export type BundleOutputs = Record<string, { inputs: Record<string, { bytesInOutput: number }> }>

export function bundleInputContributions(outputs: BundleOutputs) {
  // A linked barrel can contribute zero bytes; absence means the whole input was shaken out.
  const contributions = new Map<string, boolean>()
  for (const output of Object.values(outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (!contributions.get(input)) contributions.set(input, bytesInOutput > 0)
    }
  }
  return contributions
}

function prepareBundle(
  wrangler: string,
  target: WorkerTarget,
  scratch: string,
  compileCache: string | undefined,
  hook?: string,
) {
  const build = join(scratch, 'build')
  const upload = join(scratch, 'release.multipart')
  const metafile = join(scratch, 'bundle.json')
  const emptyEnv = join(scratch, 'empty.env')
  // Static assets are not Worker modules and do not affect the bundle or metafile proof.
  const assets = target.assets ? resolve(scratch, 'assets') : undefined
  mkdirSync(build)
  if (assets) mkdirSync(assets)
  writeFileSync(emptyEnv, '')
  const args = [
    ...(hook ? ['--require', hook] : []),
    wrangler,
    'deploy',
    '--dry-run',
    '--no-autoconfig',
    '--config',
    target.config,
    '--env-file',
    emptyEnv,
    ...(target.env ? ['--env', target.env] : []),
    ...(assets ? ['--assets', assets] : []),
    '--outdir',
    build,
    '--outfile',
    upload,
    '--metafile',
    metafile,
  ]
  const env = {
    PATH: process.env.PATH,
    HOME: scratch,
    NODE_COMPILE_CACHE: compileCache,
    CI: 'true',
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
  }
  return { build, upload, metafile, emptyEnv, assets, args, env }
}

function finalizeBundle(
  target: WorkerTarget,
  paths: { build: string; upload: string; metafile: string; emptyEnv: string; assets?: string },
  status: number | null,
  output: string,
) {
  const label = `${target.config}${target.env ? ` --env ${target.env}` : ''}`
  assert.equal(status, 0, `Wrangler could not build release entrypoint ${label}:\n${output}`)
  assert.ok(existsSync(paths.upload), `Wrangler did not emit the release upload for ${label}`)
  if (target.noBundle) {
    return {
      build: paths.build,
      upload: paths.upload,
      emptyEnv: paths.emptyEnv,
      assets: paths.assets,
      inputs: undefined,
      outputs: undefined,
    }
  }
  assert.ok(
    existsSync(paths.metafile),
    `Wrangler did not report the release input graph for ${label}`,
  )
  const { inputs, outputs }: { inputs: BundleInputs; outputs: BundleOutputs } = JSON.parse(
    readFileSync(paths.metafile, 'utf8'),
  )
  return {
    build: paths.build,
    upload: paths.upload,
    emptyEnv: paths.emptyEnv,
    assets: paths.assets,
    inputs,
    outputs,
  }
}

export function bundleWorker(
  node: string,
  wrangler: string,
  dir: string,
  target: WorkerTarget,
  scratch: string,
  compileCache: string | undefined,
  hook?: string,
) {
  const prepared = prepareBundle(wrangler, target, scratch, compileCache, hook)
  const bundled = spawnSync(node, prepared.args, {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
    env: prepared.env,
  })
  if (bundled.error) throw bundled.error
  return finalizeBundle(target, prepared, bundled.status, `${bundled.stdout}${bundled.stderr}`)
}

export async function bundleWorkerAsync(
  node: string,
  wrangler: string,
  dir: string,
  target: WorkerTarget,
  scratch: string,
  compileCache: string | undefined,
  hook?: string,
) {
  const prepared = prepareBundle(wrangler, target, scratch, compileCache, hook)
  const {
    promise,
    resolve: done,
    reject: fail,
  } = Promise.withResolvers<{
    status: number | null
    output: string
  }>()
  const child = spawn(node, prepared.args, {
    cwd: dir,
    env: prepared.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGTERM')
  }, 60_000)
  child.once('error', (error) => {
    clearTimeout(timer)
    fail(error)
  })
  child.once('close', (code) => {
    clearTimeout(timer)
    if (timedOut) fail(new Error('Wrangler dry-run timed out after 60000ms'))
    else done({ status: code, output: Buffer.concat(chunks).toString('utf8') })
  })
  const { status, output } = await promise
  return finalizeBundle(target, prepared, status, output)
}

export async function runProbeProcess(
  node: string,
  probeScript: string,
  cwd: string,
  scratch: string,
  compileCache: string,
  payload: string,
) {
  const child = Bun.spawn([node, probeScript], {
    cwd,
    stdin: Buffer.from(payload),
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      NODE_COMPILE_CACHE: compileCache,
      CI: 'true',
      WRANGLER_SEND_METRICS: 'false',
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    },
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill()
  }, 120_000)
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { timedOut, exitCode, output: `${stdout}${stderr}` }
}

export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  stop?: () => boolean,
) {
  let next = 0
  const limit = Math.max(1, Math.min(items.length, concurrency))
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!stop?.() && next < items.length) {
        const index = next++
        await worker(items[index], index)
      }
    }),
  )
}
