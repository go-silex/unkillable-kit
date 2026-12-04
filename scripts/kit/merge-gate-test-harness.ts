import assert from 'node:assert/strict'
import { appendFileSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type * as Authorization from './lib/head-authorization'
import type * as Receipt from './lib/head-authorization-core'
import type * as Gate from './lib/merge-gate'
import type { GateCommand } from './merge-gate-cli'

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

export function implementation(root: string, runtime: 'bun' | 'cjs' = 'bun') {
  const require = createRequire(import.meta.url)
  const load = (id: string): unknown => {
    const path = id.replace(/^\.\//, '')
    assert.ok(libraries.includes(path), `unexpected gate module: ${path}`)
    return require(join(root, runtime === 'bun' ? path.replace(/\.cjs$/, '.ts') : path))
  }
  const source = (path: string) => {
    assert.ok(workflows.includes(path), `unexpected workflow: ${path}`)
    return readFileSync(join(root, path), 'utf8')
  }
  const authorization = load(adapterPath) as typeof Authorization
  const receipt = load(corePath) as typeof Receipt
  const gate = load(gatePath) as typeof Gate
  return { root, runtime, load, source, authorization, receipt, gate }
}

const gateCommand =
  /^bun --no-env-file --config=config\/kit\/bunfig\.gates\.toml --no-install \.\/scripts\/kit\/merge-gate-cli\.ts (preflight|evaluate|land|reconcile-reviewed|deps-config|deps-capture|deps-evaluate|deps-publish|deps-withdraw-failed)$/

export function literalGateCommand(source: string) {
  const line = source.trim()
  const match = gateCommand.exec(line)
  return match ? { command: match[1] as GateCommand, argv: line.split(' ').slice(1) } : undefined
}

export function temporaryDirectory(prefix: string) {
  const path = mkdtempSync(join(tmpdir(), prefix))
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) }
}

function command(argv: string[], cwd: string, stdin?: Uint8Array, env?: NodeJS.ProcessEnv) {
  const result = Bun.spawnSync(argv, { cwd, stdin, env, stdout: 'pipe', stderr: 'pipe' })
  assert.equal(result.exitCode, 0, `${argv.join(' ')}: ${result.stderr.toString()}`)
  return result.stdout
}

function baselineGit(cwd: string, env: NodeJS.ProcessEnv | undefined, ...args: string[]) {
  return command(['git', '--no-replace-objects', ...args], cwd, undefined, env)
}

export function exportBaseline(root: string) {
  return exportAt(root, BASELINE_SHA)
}

function exportAt(root: string, sha: string, env?: NodeJS.ProcessEnv) {
  const directory = temporaryDirectory('kit-gate-baseline-')
  try {
    const files = [...libraries, ...workflows]
    const tar = baselineGit(root, env, 'archive', sha, '--', ...files)
    command(['tar', '-xf', '-', '-C', directory.path], root, tar, env)
    for (const path of files) {
      const file = join(directory.path, path)
      assert.ok(lstatSync(file).isFile(), `not a regular baseline file: ${path}`)
      assert.equal(realpathSync(file), join(realpathSync(directory.path), path))
      const pinned = baselineGit(root, env, 'rev-parse', `${sha}:${path}`).toString().trim()
      const exported = baselineGit(root, env, 'hash-object', '--no-filters', file).toString().trim()
      assert.equal(exported, pinned, `baseline blob mismatch: ${path}`)
    }
    return directory
  } catch (error) {
    directory.dispose()
    throw error
  }
}

export function assertBaselineIgnoresReplaceRefs() {
  const scratch = temporaryDirectory('kit-gate-replace-')
  try {
    // Use fixture objects so ordinary CI can run on a shallow checkout with no oracle SHA.
    const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const repo = scratch.path
    const git = (...args: string[]) =>
      command(['git', ...args], repo, undefined, env)
        .toString()
        .trim()
    const original = Buffer.from('original pinned gate\n')
    const blob = (bytes: Uint8Array) =>
      command(['git', 'hash-object', '-w', '--stdin'], repo, bytes, env).toString().trim()
    const commit = () =>
      git(
        '-c',
        'user.name=Gate Test',
        '-c',
        'user.email=gate-test@example.invalid',
        'commit-tree',
        git('write-tree'),
        '-m',
        'Gate oracle fixture',
      )
    git('init', '-q')
    const pinned = blob(original)
    for (const path of [...libraries, ...workflows])
      git('update-index', '--add', '--cacheinfo', `100644,${pinned},${path}`)
    const pin = commit()
    const replacement = blob(Buffer.from('deliberately substituted gate\n'))
    git('update-index', '--cacheinfo', `100644,${replacement},${gatePath}`)
    git('replace', pin, commit())
    assert.equal(
      git('rev-parse', `${pin}:${gatePath}`),
      replacement,
      'replace ref must affect ordinary Git',
    )

    const archive = exportAt(repo, pin, env)
    try {
      assert.deepEqual(readFileSync(join(archive.path, gatePath)), original)
    } finally {
      archive.dispose()
    }
  } finally {
    scratch.dispose()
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

export function recordedTrace(): Readonly<Trace> {
  assert.ok(trace, 'no active case trace')
  return trace
}

function canonicalError(error: Error, child: (item: unknown) => unknown) {
  return [
    'error',
    {
      name: error.name,
      message: error.message,
      ...Object.fromEntries(
        ['status', 'code', 'cause', 'response', 'headers', 'errors'].flatMap((key) =>
          key in error ? [[key, child(Reflect.get(error, key))]] : [],
        ),
      ),
    },
  ]
}

function canonicalObject(value: object, child: (item: unknown) => unknown): unknown {
  if (value instanceof Error) return canonicalError(value, child)
  if (value instanceof Headers)
    return ['headers', child(Object.fromEntries(value)), child(value.getSetCookie())]
  if (value instanceof Response) {
    return [
      'response',
      child({
        headers: value.headers,
        status: value.status,
        statusText: value.statusText,
        url: value.url,
      }),
    ]
  }
  if (value instanceof ArrayBuffer) return ['array-buffer', Buffer.from(value).toString('base64')]
  if (ArrayBuffer.isView(value)) {
    return [
      'array-buffer-view',
      value.constructor.name,
      Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    ]
  }
  if (Array.isArray(value)) return ['array', Array.from(value, child)]
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, child(Reflect.get(value, key))]),
  )
}

// Every payload array is encoded, so a tagged value cannot alias literal payload data.
function canonical(value: unknown, parents: object[] = []): unknown {
  if (value === undefined) return ['undefined']
  if (typeof value === 'function') return ['endpoint', endpointNames.get(value) ?? value.name]
  if (typeof value === 'bigint') return ['bigint', value.toString()]
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
    return ['number', Object.is(value, -0) ? '-0' : String(value)]
  }
  if (value === null || typeof value !== 'object') return value
  const ancestor = parents.indexOf(value)
  if (ancestor !== -1) return ['circular', ancestor]
  const lineage = [...parents, value]
  return canonicalObject(value, (item) => canonical(item, lineage))
}

export function record(event: string, fields: Record<string, unknown>) {
  const entry = { event, ...fields }
  trace?.push(canonical(entry) as Record<string, unknown>)
}

function observe(call: Record<string, unknown>, invoke: () => unknown) {
  const journal = trace
  if (!journal) return invoke()
  const callId = journal.length + 1
  const { args, ...identity } = call
  journal.push({
    ...identity,
    phase: 'invoke',
    callId,
    ...('args' in call ? { args: canonical(args) } : {}),
  })
  const settle = (key: 'result' | 'error', value: unknown) => {
    journal.push({ ...identity, phase: 'settle', callId, [key]: canonical(value) })
  }
  try {
    const value = invoke()
    if (value instanceof Promise) {
      return value.then(
        (result: unknown) => {
          settle('result', result)
          return result
        },
        (error: unknown) => {
          settle('error', error)
          throw error
        },
      )
    }
    settle('result', value)
    return value
  } catch (error) {
    settle('error', error)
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

export async function assertTraceCanonicalization() {
  const outerTrace = trace
  const outerWrapped = wrapped
  try {
    const journal = beginTrace()
    const first = Promise.withResolvers<ArrayBuffer>()
    const second = Promise.withResolvers<never>()
    const api = client('read', { first: () => first.promise, second: () => second.promise })
    const accepted = api.first()
    const refused = api.second()
    const cause = new Error('retry limit')
    const error = Object.assign(new Error('read failed', { cause }), {
      status: 429,
      response: { headers: new Headers({ 'retry-after': '2' }) },
    })
    second.reject(error)
    await assert.rejects(refused, (seen) => seen === error)
    first.resolve(Uint8Array.of(0, 255).buffer)
    await accepted
    assert.deepEqual(journal, [
      {
        event: 'api',
        role: 'read',
        method: 'first',
        phase: 'invoke',
        callId: 1,
        args: ['array', []],
      },
      {
        event: 'api',
        role: 'read',
        method: 'second',
        phase: 'invoke',
        callId: 2,
        args: ['array', []],
      },
      {
        event: 'api',
        role: 'read',
        method: 'second',
        phase: 'settle',
        callId: 2,
        error: [
          'error',
          {
            name: 'Error',
            message: 'read failed',
            status: 429,
            cause: ['error', { name: 'Error', message: 'retry limit' }],
            response: { headers: ['headers', { 'retry-after': '2' }, ['array', []]] },
          },
        ],
      },
      {
        event: 'api',
        role: 'read',
        method: 'first',
        phase: 'settle',
        callId: 1,
        result: ['array-buffer', 'AP8='],
      },
    ])
    assert.notDeepEqual(
      canonical(Uint8Array.of(0, 255).buffer),
      canonical(Uint8Array.of(0, 0).buffer),
    )
    assert.notDeepEqual(canonical(undefined), canonical({ $undefined: true }))
    assert.notDeepEqual(canonical(undefined), canonical(['undefined']))

    const pending = Promise.withResolvers<void>()
    const observed = decision('pending', () => pending.promise)
    const next = beginTrace()
    pending.resolve()
    await observed
    assert.deepEqual(next, [], 'a late settlement must not enter the next case')
    assert.deepEqual(journal.at(-1), {
      event: 'decision',
      method: 'pending',
      phase: 'settle',
      callId: 5,
      result: ['undefined'],
    })
  } finally {
    trace = outerTrace
    wrapped = outerWrapped
  }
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
