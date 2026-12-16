import { closeSync, createReadStream, mkdtempSync, openSync, rmSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  assertChildPath,
  assertEntryPath,
  assertGitEnv,
  checkedEnvPath,
  decodePath,
  physicalPath,
  resolveTool,
  validArgv,
} from './lib/physical-path'

const output = process.stdout.fd
const gateCli = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install']
const chomp = (text: string) => text.replace(/\n+$/, '')

// Bun's synchronous result reports a signal separately; Bash converts it into an exit status.
function exitStatus({
  exitCode,
  signalCode,
}: {
  exitCode: number | null
  signalCode?: number | NodeJS.Signals | null
}) {
  if (exitCode !== null) return exitCode
  if (typeof signalCode === 'number') return 128 + signalCode
  return signalCode ? 128 + constants.signals[signalCode] : 1
}

type LaneAffinity = { prefix: string[]; processors: number }
let pushUpdates = ''

function laneEnv(affinity: LaneAffinity | null) {
  const env = { ...process.env }
  delete env.KIT_LOCAL_PUSH_DEST_CLEAN
  const requested = process.env.VITEST_MAX_WORKERS
  if (!(affinity && requested)) return env
  // Vitest applies this override after resolving its affinity-aware default. Keep a
  // smaller override, but if needed reserve a CPU for the runner as the default does.
  const ceiling = affinity.processors - 1
  if (Number.parseInt(requested, 0) > ceiling) {
    env.VITEST_MAX_WORKERS = String(ceiling)
  }
  return env
}

function runLane(
  bun: string,
  lane: 'validate:full' | 'validate:tooling',
  fd: number = output,
  affinity: LaneAffinity | null = null,
) {
  const remote = process.argv[2] ?? ''
  const local =
    lane === 'validate:full' &&
    process.env.GITHUB_ACTIONS !== 'true' &&
    process.env.KIT_LOCAL_PUSH_DEST_CLEAN === '1' &&
    /^[A-Za-z0-9._-]+$/.test(remote) &&
    Buffer.byteLength(remote, 'utf8') <= 256 &&
    Buffer.byteLength(pushUpdates, 'utf8') <= 1024 &&
    pushUpdates.split('\n').filter(Boolean).length <= 1
      ? ['--', '--local-pre-push', remote, Buffer.from(pushUpdates).toString('base64')]
      : []
  const argv = [...(affinity?.prefix ?? []), bun, 'run', lane, ...local]
  // Share a descriptor so a lane's stdout and stderr retain their order under Lefthook.
  return Bun.spawn(argv, { stdin: 'ignore', stdout: fd, stderr: fd, env: laneEnv(affinity) }).exited
}

// Git ends each record with a newline; a deletion names the source `(delete)` with the null
// object. Deletions alone send no object of this repository, and the lanes check the checkout.
// Any other record, a blank one or none, a SHA-256 name or an invalid ref keeps the lanes.
// Submodule commits that `--recurse-submodules` pushes are out of scope: these lanes never
// validated them; Git pushes them from the submodule, which runs its own hooks if installed.
function deletesOnly(git: string, stdin: string): boolean {
  if (!stdin.endsWith('\n')) return false
  for (const record of stdin.slice(0, -1).split('\n')) {
    const [source, local, ref = '', remote = '', ...rest] = record.split(' ')
    if (source !== '(delete)' || local !== '0'.repeat(40) || !/^[0-9a-f]{40}$/.test(remote))
      return false
    if (rest.length > 0 || !ref.startsWith('refs/')) return false
    const valid = Bun.spawnSync([git, 'check-ref-format', ref], { stdin: 'ignore', stderr: output })
    if (valid.exitCode !== 0) return false
  }
  return true
}

function checkCheckout(git: string, updates: string): number {
  const head = Bun.spawnSync([git, 'rev-parse', '--verify', 'HEAD^{commit}'], { stderr: output })
  if (head.exitCode !== 0) return exitStatus(head)
  const checkout = chomp(head.stdout.toString())

  // Git writes four fields. Only the source as typed (the first field) may hold spaces.
  for (const update of updates.split('\n')) {
    if (!update) continue
    const fields = update.split(/[ \t]+/).filter(Boolean)
    if (fields.length < 4) {
      console.log(`pre-push: refusing push: unreadable update: ${update}`)
      return 2
    }
    const object = fields.at(-3)
    if (object === '0'.repeat(40)) continue
    const pushed = Bun.spawnSync(
      [git, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${object}^{commit}`],
      { stderr: output },
    )
    if (pushed.exitCode !== 0 || chomp(pushed.stdout.toString()) !== checkout) {
      console.log(
        `pre-push: refusing push: ${object} is not the checked-out commit, which the lanes check`,
      )
      return 2
    }
  }
  return 0
}

function selectTooling(bun: string, updates: string): number {
  // Select before a lane starts writing to the checkout. Only the exact skip is a skip.
  const remote = process.argv[2]
  if (remote === undefined || !/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith('-')) {
    console.log('pre-push: missing or invalid remote name')
    console.log('pre-push: tooling selector exit 1 without a decision: the tooling lane runs')
    return 0
  }
  const selected = Bun.spawnSync(
    [bun, ...gateCli, 'scripts/kit/select-tooling.ts', '--pre-push', remote],
    { stdin: Buffer.from(`${updates}\n`), stderr: output },
  )
  const decision = chomp(selected.stdout.toString())
  const status = exitStatus(selected)
  if (decision) console.log(decision)
  if (status === 2) return 2
  if (status === 3 && decision === 'tooling lane: skip') return 3
  if (status !== 0) {
    console.log(
      `pre-push: tooling selector exit ${status} without a decision: the tooling lane runs`,
    )
  }
  return 0
}

function checkedTempRoot(): string | undefined {
  // Match the shell scratch policy: only TMPDIR overrides /tmp.
  try {
    return physicalPath(checkedEnvPath('TMPDIR', process.env.TMPDIR) || '/tmp')
  } catch (error) {
    console.log(
      `pre-push: refusing push: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

// Reserve four logical CPUs for tooling, which starts four tasks at a time. Pin the lane
// launchers rather than just Vitest: every descendant inherits the same CPU set, including
// parallel checkout readers and tooling tasks that start their own subprocesses.
const toolingCpus = 4

function splitAffinity(processors: number) {
  const taskset = resolveTool('taskset')
  if (!taskset) return
  const listing = Bun.spawnSync([taskset, '-pc', String(process.pid)], { stderr: 'ignore' })
  if (listing.exitCode !== 0) return
  const text = listing.stdout.toString()
  const colon = text.lastIndexOf(':')
  if (colon < 0) return
  const list = text.slice(colon + 1).trim()
  const cpus: number[] = []
  for (const part of list.split(',')) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!range) return
    const first = Number(range[1])
    const last = Number(range[2] ?? range[1])
    if (
      !Number.isSafeInteger(last) ||
      first <= (cpus.at(-1) ?? -1) ||
      last < first ||
      last - first + 1 > processors - cpus.length
    )
      return
    for (let cpu = first; cpu <= last; cpu += 1) cpus.push(cpu)
  }
  if (cpus.length !== processors) return
  return {
    full: {
      prefix: [taskset, '-c', cpus.slice(0, -toolingCpus).join(',')],
      processors: processors - toolingCpus,
    },
    tooling: {
      prefix: [taskset, '-c', cpus.slice(-toolingCpus).join(',')],
      processors: toolingCpus,
    },
  }
}

async function runBothLanes(bun: string): Promise<number> {
  const count = Bun.spawnSync(
    [bun, '-e', 'console.log(require("node:os").availableParallelism())'],
    {
      stdin: 'ignore',
      stderr: output,
    },
  )
  const rawCount = chomp(count.stdout.toString())
  const processors = count.exitCode === 0 && /^[0-9]+$/.test(rawCount) ? rawCount : 'not read'
  let fullStatus: number
  let toolingStatus: number
  const canOverlap = processors !== 'not read' && Number(processors) >= 8
  const affinity = canOverlap ? splitAffinity(Number(processors)) : undefined
  if (affinity) {
    const tempRoot = checkedTempRoot()
    if (!tempRoot) return 1
    console.log(`pre-push: processor count ${processors}: both lanes at once`)
    console.log(
      `pre-push: CPU split: validate:full ${affinity.full.processors}, validate:tooling ${affinity.tooling.processors}`,
    )
    const dir = mkdtempSync(join(tempRoot, 'pre-push-lanes-'))
    try {
      const held = join(dir, 'tooling')
      const fd = openSync(held, 'w', 0o600)
      try {
        const tooling = runLane(bun, 'validate:tooling', fd, affinity.tooling)
        const full = runLane(bun, 'validate:full', output, affinity.full)
        fullStatus = await full
        toolingStatus = await tooling
      } finally {
        closeSync(fd)
      }
      await pipeline(createReadStream(held), process.stdout, { end: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  } else {
    if (canOverlap) console.log('pre-push: cannot split CPU affinity with taskset')
    console.log(`pre-push: processor count ${processors}: one lane after the other`)
    fullStatus = await runLane(bun, 'validate:full')
    toolingStatus = await runLane(bun, 'validate:tooling')
  }
  console.log(`pre-push: validate:full exit ${fullStatus}, validate:tooling exit ${toolingStatus}`)
  // Report the primary lane's failure when both fail.
  return fullStatus || toolingStatus
}

async function readInputs() {
  try {
    const cwd = physicalPath('.')
    assertEntryPath()
    assertGitEnv()
    if (!validArgv(2)) throw new Error('non-UTF-8 path in remote name')
    const stdin = decodePath(Buffer.from(await Bun.stdin.arrayBuffer()), 'pre-push updates')
    const updates = chomp(stdin)
    const git = resolveTool('git', cwd)
    const bun = resolveTool('bun', cwd)
    assertChildPath()
    return { stdin, updates, git, bun }
  } catch (error) {
    console.log(
      `pre-push: refusing push: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function main(): Promise<number> {
  const input = await readInputs()
  if (!input) return 1
  const { stdin, updates, git, bun } = input
  pushUpdates = updates
  if (!git) {
    console.log('pre-push: git is required to check the checkout')
    return 1
  }
  if (process.argv[2] && deletesOnly(git, stdin)) {
    console.log('pre-push: every update deletes a remote ref: no lane runs')
    return 0
  }
  const checkoutStatus = checkCheckout(git, updates)
  if (checkoutStatus !== 0) return checkoutStatus
  if (!bun) {
    console.log('pre-push: bun is required to run the lanes')
    return 1
  }
  const selection = selectTooling(bun, updates)
  if (selection === 2) return 2
  if (selection === 3) return runLane(bun, 'validate:full')
  return runBothLanes(bun)
}

process.exitCode = await main()
