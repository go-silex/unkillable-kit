import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gateEnv, gateFlags } from './root-gate-recipe'

export type Result = { task: string; exitCode: number }
export type Outcome = { results: Result[]; code: number }
// Tasks of a local run of the lane that go together, in recipe order. Measured beside
// `validate:full`, as pre-push runs it from eight logical CPUs, on a workstation of 24 and
// pinned to 8 and to 4 of them: with four the lane ends before `validate:full` in all three
// cases, and six, measured on 24 and on 8, does not shorten the push
// (go-silex/unkillable-kit#248). The Product lane uses the same limit; the Kit runner no longer
// owns it.
export const localTogether = 4
// Tasks of one hosted shard that run together. Measured on two- and four-CPU runners: two shortens
// every shard, four does not shorten the longest one (go-silex/unkillable-kit#233).
export const together = 2
type End = { result: Result; failed: boolean; record: string }
type Slot = { task: string; output: number; printed: number; shown: boolean; end?: End }

// Opt in only readers independent of earlier tasks. The orphan scan can read types generated
// by Product typecheck. The SQL migration replay can attach files. Both stay serial in recipe
// order, as do the tools that write reports, project state, the Git index or shared caches.
const coreReaders: Record<string, true> = {
  'lock-provenance:check': true,
  lint: true,
  'typecheck:reference': true,
  'typecheck:tooling': true,
  banlist: true,
  'zod-major': true,
  'ts-major': true,
  'extract-dry-run': true,
  'zero-edit': true,
  'import-boundary': true,
  'migration-prefixes:check': true,
  'wrangler-migrations:check': true,
  'debt:check': true,
  'openapi:check': true,
  'doc:check': true,
  'bun-version:check': true,
  'release-age-excludes:check': true,
  'stack-contract:check': true,
  'actions-pin:check': true,
  'env:check': true,
  'quality-gates:check': true,
}

// An object read can fetch data into a partial clone. Don't disable lazy fetching: some
// guards need historical objects to decide correctly, and older Git can ignore that switch.
function canBatchReaders(root: string, env: NodeJS.ProcessEnv) {
  // GIT_CONFIG redirects only `git config`, so it can't describe what object readers use.
  if (env.GIT_CONFIG !== undefined) return false
  const config = spawnSync(
    'git',
    ['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$'],
    { cwd: root, env, stdio: 'ignore' },
  )
  return config.status === 1 && !config.error && !config.signal
}

/** Batch readers before serial work on complete checkouts; receipts follow the recipe. */
export async function runFull(
  root: string,
  tasks: string[],
  run: (tasks: string[]) => Outcome,
): Promise<Outcome> {
  const readers = tasks.filter((task) => Object.hasOwn(coreReaders, task))
  if (readers.length < 2) return run(tasks)
  // Probe the same Git context the readers will inherit, not the invoking hook's.
  const readerEnv = gateEnv({
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
  })
  if (!canBatchReaders(root, readerEnv)) return run(tasks)
  const read = await runTogether(root, readers, 2, readerEnv)
  if (read.code !== 0 || readers.length === tasks.length) return read
  const serial = run(tasks.filter((task) => !Object.hasOwn(coreReaders, task)))
  const byTask = new Map(
    [...read.results, ...serial.results].map((result) => [result.task, result]),
  )
  const results: Result[] = []
  for (const task of tasks) {
    const result = byTask.get(task)
    if (result) results.push(result)
  }
  return { results, code: serial.code }
}

/** How a task ended: its receipt entry, whether it failed, and the record printed after it. */
export function taskEnd(
  task: string,
  started: number,
  status: number | null,
  abnormal: boolean,
): End {
  const durationMs = Math.round((performance.now() - started) * 1000) / 1000
  const exitCode = status ?? 1
  const failed = exitCode !== 0 || abnormal
  const record = {
    event: 'root-gate:task',
    task,
    durationMs,
    status: failed ? 'failed' : 'passed',
    exitCode,
  }
  return { result: { task, exitCode }, failed, record: `\n${JSON.stringify(record)}` }
}

/**
 * Runs the tasks `limit` at a time, started in the order given. Once it has seen a failure it
 * starts no further task and waits for the running ones. `results` lists the started tasks in
 * that order.
 *
 * Each task writes to a file of its own, so the log keeps one block per task, in that order:
 * the earliest unfinished task is printed as it goes, a later one once those before it ended.
 * A file rather than a pipe: a task ends when its process exits, whatever it left running, and
 * its two streams stay in the order it wrote them. What it left running is printed until the
 * block of the task is closed, not after.
 *
 * An error of the run itself, as opposed to a task's, is a fault: a capture file that cannot be
 * opened, read or removed, a process that cannot be started, a write that stdout refuses. After
 * the first one no further task starts; the run waits for the running ones, then rejects with it.
 */
export function runTogether(
  root: string,
  tasks: string[],
  limit: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Outcome> {
  const { promise, resolve, reject } = Promise.withResolvers<Outcome>()
  const taskEnv = gateEnv(env)
  const folder = mkdtempSync(join(tmpdir(), 'root-gate-output-'))
  const started: Slot[] = []
  // The capture files still open for reading.
  const captures = new Set<number>()
  let running = 0
  let failed = false
  let head = 0
  let fault: { error: unknown } | undefined
  const refuse = (error: unknown) => {
    fault ??= { error }
  }
  // Every step that can throw runs in here: a callback that threw would settle nothing.
  const guard = (work: () => void) => {
    try {
      work()
    } catch (error) {
      refuse(error)
    }
  }
  const release = (capture: number) => {
    captures.delete(capture)
    closeSync(capture)
  }

  // Only process.stdout.write: on a pipe, console.log would overtake what it has not flushed.
  // The run settles when stdout has answered every write. A write it refuses is a fault, whatever
  // it takes afterwards.
  let unanswered = 0
  let answered = () => {}
  process.stdout.on('error', refuse)
  const out = (data: string | Uint8Array) => {
    process.stdout.write(data, (error) => {
      if (error) refuse(error)
      unanswered -= 1
      if (unanswered === 0) answered()
    })
    // Counted after the call: a write that throws has no answer to wait for.
    unanswered += 1
  }
  const print = () => {
    for (; head < started.length; head += 1) {
      const slot = started[head]
      if (!slot.shown) out(`root-gate: running ${slot.task}\n`)
      slot.shown = true
      while (true) {
        const chunk = Buffer.allocUnsafe(65536)
        const size = readSync(slot.output, chunk, 0, chunk.length, slot.printed)
        if (size === 0) break
        out(chunk.subarray(0, size))
        slot.printed += size
      }
      if (!slot.end) return
      release(slot.output)
      out(`${slot.end.record}\n`)
    }
  }

  const live = setInterval(() => guard(print), 200)
  const finish = () => {
    clearInterval(live)
    for (const capture of captures) guard(() => release(capture))
    guard(() => rmSync(folder, { recursive: true, force: true }))
    const ends = started.flatMap((slot) => (slot.end ? [slot.end] : []))
    const first = ends.find((end) => end.failed)
    const outcome = {
      results: ends.map((end) => end.result),
      code: first ? first.result.exitCode || 1 : 0,
    }
    const settle = () => {
      process.stdout.off('error', refuse)
      if (fault) reject(fault.error)
      else resolve(outcome)
    }
    if (unanswered === 0) settle()
    else answered = settle
  }
  const launch = () => {
    const task = tasks[started.length]
    const path = join(folder, `${started.length}.log`)
    const sinks: number[] = []
    guard(() => {
      const sink = openSync(path, 'a')
      sinks.push(sink)
      const output = openSync(path, 'r')
      captures.add(output)
      const slot: Slot = { task, output, printed: 0, shown: false }
      const began = performance.now()
      const child = spawn(process.execPath, [...gateFlags, 'run', task], {
        cwd: root,
        env: taskEnv,
        stdio: ['ignore', sink, sink],
      })
      const ended = (status: number | null, abnormal: boolean) => {
        if (slot.end) return
        slot.end = taskEnd(task, began, status, abnormal)
        running -= 1
        failed ||= slot.end.failed
        guard(print)
        start()
      }
      // Emitted when the task could not be started: a fault of the run, not a task that failed.
      child.on('error', (error) => {
        refuse(error)
        ended(null, true)
      })
      child.on('exit', (status, signal) => ended(status, !!signal))
      started.push(slot)
      running += 1
    })
    // The task holds a write end of its own.
    for (const sink of sinks) guard(() => closeSync(sink))
  }
  const start = () => {
    while (!(fault || failed) && running < limit && started.length < tasks.length) launch()
    if (running === 0) finish()
  }
  start()
  return promise
}
