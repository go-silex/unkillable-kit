import { closeSync, createReadStream, mkdtempSync, openSync, rmSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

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

function runLane(lane: 'validate:full' | 'validate:tooling', fd: number = output) {
  // Share a descriptor so a lane's stdout and stderr retain their order under Lefthook.
  return Bun.spawn(['bun', 'run', lane], { stdin: 'ignore', stdout: fd, stderr: fd }).exited
}

function checkCheckout(updates: string): number {
  const head = Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD^{commit}'], { stderr: output })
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
      ['git', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${object}^{commit}`],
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

function selectTooling(updates: string): number {
  // Select before a lane starts writing to the checkout. Only the exact skip is a skip.
  const remote = process.argv[2]
  if (remote === undefined) {
    console.log('pre-push: missing remote name')
    console.log('pre-push: tooling selector exit 1 without a decision: the tooling lane runs')
    return 0
  }
  const selected = Bun.spawnSync(
    ['bun', ...gateCli, 'scripts/kit/select-tooling.ts', '--pre-push', remote],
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

async function runBothLanes(): Promise<number> {
  const count = Bun.spawnSync(
    ['bun', '-e', 'console.log(require("node:os").availableParallelism())'],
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
    console.log(`pre-push: processor count ${processors}: both lanes at once`)
    const dir = mkdtempSync(join(tmpdir(), 'pre-push-lanes-'))
    try {
      const held = join(dir, 'tooling')
      const fd = openSync(held, 'w', 0o600)
      try {
        const tooling = runLane('validate:tooling', fd)
        const full = runLane('validate:full')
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
    fullStatus = await runLane('validate:full')
    toolingStatus = await runLane('validate:tooling')
  }
  console.log(`pre-push: validate:full exit ${fullStatus}, validate:tooling exit ${toolingStatus}`)
  // Report the primary lane's failure when both fail.
  return fullStatus || toolingStatus
}

async function main(): Promise<number> {
  const updates = chomp(await Bun.stdin.text())
  const checkoutStatus = checkCheckout(updates)
  if (checkoutStatus !== 0) return checkoutStatus
  const selection = selectTooling(updates)
  if (selection === 2) return 2
  if (selection === 3) return runLane('validate:full')
  return runBothLanes()
}

process.exitCode = await main()
