import { closeSync, createReadStream, existsSync, mkdtempSync, openSync, rmSync } from 'node:fs'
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

function runLane(bun: string, lane: 'validate:full' | 'validate:tooling', fd: number = output) {
  // Share a descriptor so a lane's stdout and stderr retain their order under Lefthook.
  return Bun.spawn([bun, 'run', lane], { stdin: 'ignore', stdout: fd, stderr: fd }).exited
}

// Git ends each record with a newline; a deletion names the source `(delete)` with the null
// object. Deletions alone send no object of this repository, and the lanes check the checkout.
// Any other record, a blank one or none, a SHA-256 name or an invalid ref keeps the lanes.
function deletesOnly(git: string, stdin: string, pushRemote: string): boolean {
  if (!stdin.endsWith('\n')) return false
  for (const record of stdin.slice(0, -1).split('\n')) {
    const [source, local, ref = '', remote = '', ...rest] = record.split(' ')
    if (source !== '(delete)' || local !== '0'.repeat(40) || !/^[0-9a-f]{40}$/.test(remote))
      return false
    if (rest.length > 0 || !ref.startsWith('refs/')) return false
    const valid = Bun.spawnSync([git, 'check-ref-format', ref], { stdin: 'ignore', stderr: output })
    if (valid.exitCode !== 0) return false
  }
  return !hasSubmodules(git, pushRemote)
}

// Git runs this hook before it pushes submodule commits (`--recurse-submodules`), which a
// deletion can bring along: Git looks for them in the commits that the remote's tracking refs
// lack. A gitlink there, in the index, or a submodule Git directory keeps the lanes.
function hasSubmodules(git: string, pushRemote: string): boolean {
  const index = Bun.spawnSync([git, 'ls-files', '--stage', '-z'], {
    stdin: 'ignore',
    stderr: output,
  })
  const modules = Bun.spawnSync([git, 'rev-parse', '--git-path', 'modules'], {
    stdin: 'ignore',
    stderr: output,
  })
  const unpushed = Bun.spawnSync(
    [git, 'log', '--all', '--not', `--remotes=${pushRemote}`, '--format=', '--raw', '-m', '--root'],
    { stdin: 'ignore', stderr: output },
  )
  if (index.exitCode !== 0 || modules.exitCode !== 0 || unpushed.exitCode !== 0) return true
  const entries = index.stdout.toString('latin1').split('\0')
  if (entries.some((entry) => entry.startsWith('160000 '))) return true
  if (/^:(?:160000 [0-7]{6}|[0-7]{6} 160000) /m.test(unpushed.stdout.toString('latin1')))
    return true
  try {
    return existsSync(chomp(decodePath(modules.stdout, 'submodule directory')))
  } catch {
    return true
  }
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
  if (remote === undefined) {
    console.log('pre-push: missing remote name')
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
  if (processors !== 'not read' && Number(processors) >= 8) {
    const tempRoot = checkedTempRoot()
    if (!tempRoot) return 1
    console.log(`pre-push: processor count ${processors}: both lanes at once`)
    const dir = mkdtempSync(join(tempRoot, 'pre-push-lanes-'))
    try {
      const held = join(dir, 'tooling')
      const fd = openSync(held, 'w', 0o600)
      try {
        const tooling = runLane(bun, 'validate:tooling', fd)
        const full = runLane(bun, 'validate:full')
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
  if (!git) {
    console.log('pre-push: git is required to check the checkout')
    return 1
  }
  if (process.argv[2] && deletesOnly(git, stdin, process.argv[2])) {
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
