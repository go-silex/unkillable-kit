import assert from 'node:assert/strict'
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type * as Authorization from './lib/head-authorization.cjs'
import type * as Receipt from './lib/head-authorization-core.cjs'
import type * as Gate from './lib/merge-gate.cjs'

// Last CJS-gate commit used as the oracle for the Bun cutover (go-silex/unkillable-kit#307).
const BASELINE_SHA = '97663e018c39f0ad2863b9b935c4e8565a1c5ee4'
const adapterPath = 'scripts/kit/lib/head-authorization.cjs'
const corePath = 'scripts/kit/lib/head-authorization-core.cjs'
const gatePath = 'scripts/kit/lib/merge-gate.cjs'
export const mergeWorkflow = '.github/workflows/merge-on-green.yml'
export const depsWorkflow = '.github/workflows/dependabot-automerge.yml'
const libraries = [
  adapterPath,
  corePath,
  gatePath,
  'scripts/kit/lib/product-declaration.cjs',
  'scripts/kit/lib/latest-run.cjs',
]
const workflows = [mergeWorkflow, depsWorkflow]

export function implementation(root: string) {
  const require = createRequire(import.meta.url)
  const load = (id: string): unknown => {
    const path = id.replace(/^\.\//, '')
    assert.ok(libraries.includes(path), `unexpected gate module: ${path}`)
    return require(join(root, path))
  }
  const source = (path: string) => {
    assert.ok(workflows.includes(path), `unexpected workflow: ${path}`)
    return readFileSync(join(root, path), 'utf8')
  }
  const authorization = load(adapterPath) as typeof Authorization
  const receipt = load(corePath) as typeof Receipt
  const gate = load(gatePath) as typeof Gate
  return { root, load, source, authorization, receipt, gate }
}

export function temporaryDirectory(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) }
}

function command(argv: string[], cwd: string, stdin?: Uint8Array) {
  const result = Bun.spawnSync(argv, { cwd, stdin, stdout: 'pipe', stderr: 'pipe' })
  assert.equal(result.exitCode, 0, `${argv.join(' ')}: ${result.stderr.toString()}`)
  return result.stdout
}

export function exportBaseline(root: string) {
  const directory = temporaryDirectory('kit-gate-baseline-')
  try {
    const files = [...libraries, ...workflows]
    const tar = command(['git', 'archive', BASELINE_SHA, '--', ...files], root)
    command(['tar', '-xf', '-', '-C', directory.path], root, tar)
    for (const path of files) {
      const file = join(directory.path, path)
      assert.ok(lstatSync(file).isFile(), `not a regular baseline file: ${path}`)
      assert.equal(realpathSync(file), join(realpathSync(directory.path), path))
      const pinned = command(['git', 'rev-parse', `${BASELINE_SHA}:${path}`], root)
        .toString()
        .trim()
      const exported = command(['git', 'hash-object', '--no-filters', file], root).toString().trim()
      assert.equal(exported, pinned, `baseline blob mismatch: ${path}`)
    }
    return directory
  } catch (error) {
    directory.dispose()
    throw error
  }
}

type Role = 'read' | 'writer' | 'merger'
export type Trace = Array<Record<string, unknown>>
let trace: Trace | undefined
let wrapped = new WeakSet<object>()
const endpointNames = new WeakMap<object, string>()

export function beginTrace() {
  trace = []
  wrapped = new WeakSet()
  return trace
}

function canonical(value: unknown): unknown {
  if (value === undefined) return { $undefined: true }
  if (typeof value === 'function') return { $endpoint: endpointNames.get(value) ?? value.name }
  if (value instanceof Error) {
    const error = value as Error & { status?: unknown; code?: unknown }
    return {
      name: error.name,
      message: error.message,
      ...('status' in error ? { status: error.status } : {}),
      ...('code' in error ? { code: error.code } : {}),
    }
  }
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    )
  }
  return value
}

export function record(event: string, fields: Record<string, unknown>) {
  const entry = { event, ...fields }
  trace?.push(canonical(entry) as Record<string, unknown>)
}

// Reserve the slot when invoked: intentionally overlapping reads compare in invocation order.
function observe(call: Record<string, unknown>, invoke: () => unknown) {
  const entry = canonical(call) as Record<string, unknown>
  trace?.push(entry)
  try {
    const value = invoke()
    if (value instanceof Promise) {
      return value.then(
        (result: unknown) => {
          entry.result = canonical(result)
          return result
        },
        (error: unknown) => {
          entry.error = canonical(error)
          throw error
        },
      )
    }
    entry.result = canonical(value)
    return value
  } catch (error) {
    entry.error = canonical(error)
    throw error
  }
}

export function client<T>(role: Role, value: T, prefix = ''): T {
  if (value === null || typeof value !== 'object' || wrapped.has(value)) return value
  const proxy = new Proxy(value, {
    get(target, key, receiver) {
      const item = Reflect.get(target, key, receiver)
      if (typeof key !== 'string') return item
      const method = prefix ? `${prefix}.${key}` : key
      if (typeof item !== 'function') return client(role, item, method)
      const endpoint = (...args: unknown[]) =>
        observe({ event: 'api', role, method, args }, () => Reflect.apply(item, target, args))
      endpointNames.set(endpoint, method)
      return endpoint
    },
  })
  wrapped.add(proxy)
  return proxy
}

export function decision<R>(method: string, invoke: () => R): R {
  return observe({ event: 'decision', method }, invoke) as R
}

export function invocation<T extends { github: unknown; writer?: unknown; merger?: unknown }>(
  input: T,
): T {
  return {
    ...input,
    github: client('read', input.github),
    ...('writer' in input ? { writer: client('writer', input.writer) } : {}),
    ...('merger' in input ? { merger: client('merger', input.merger) } : {}),
  }
}

export function stepCore(outputFile?: string) {
  const outputs: Record<string, string> = {}
  const failures: string[] = []
  return {
    outputs,
    failures,
    setOutput(name: string, value: string) {
      record('output', { name, value })
      outputs[name] = value
      if (outputFile) appendFileSync(outputFile, `${name}=${value}\n`)
    },
    setFailed(message: string) {
      record('annotation', { level: 'setFailed', message })
      failures.push(message)
    },
  }
}

export const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...parameters: string[]
) => (...values: unknown[]) => Promise<void>

export async function scriptStatus(run: () => Promise<void>, failures: string[] = []) {
  try {
    await run()
    record('step-status', { status: failures.length ? 'failure' : 'success' })
  } catch (error) {
    record('step-status', { status: 'failure', error })
    throw error
  }
}
