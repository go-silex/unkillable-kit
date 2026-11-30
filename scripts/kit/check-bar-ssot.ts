// Reject copies of the canonical lane recipes and check the hook and CI entrypoints.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Node, type Program, parseSync, Visitor } from 'oxc-parser'

const wrapper = '.lefthook/pre-push/validate.sh'
const hook = 'scripts/kit/pre-push-validate.ts'
const wrapperSource = [
  '#!/usr/bin/env bash',
  `unset BUN_OPTIONS "\${!BUN_CONFIG_@}"`,
  `exec bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install ${hook} "$@"`,
  '',
].join('\n')
const files = [
  'AGENTS.md',
  'docs/kit/README.md',
  'docs/kit/standards/stack.md',
  'docs/kit/processes/dev-process.md',
  'docs/kit/testing.md',
  'lefthook.yml',
  wrapper,
  hook,
]
const lanes = ['validate:full', 'validate:tooling'] as const
const fullCall = /^(run:\s*)?bun\s+run\s+validate:full\s*(#.*)?$/
const fullJoin =
  /^(run:\s*)?bun\s+run\s+validate:full\s+--\s+--ci-join\s+\S+\s+--producers-result\s+\S+\s+--coverage-result\s+\S+\s+--parts-result\s+\S+\s*(#.*)?$/
const toolingCall = /^(run:\s*)?bun\s+run\s+validate:tooling\s*(#.*)?$/
const toolingShard = `bun run validate:tooling -- --ci-tooling-shard '\${{ matrix.shard.index }}/\${{ matrix.shard.count }}' --receipt "$RUNNER_TEMP/tooling-receipts/tooling-\${{ matrix.shard.index }}.json"`
const toolingJoin =
  'bun run validate:tooling -- --ci-tooling-join "$RUNNER_TEMP/tooling-receipts" --producers-result "$PRODUCERS_RESULT"'
const selectorCall =
  /^(run:\s*)?([A-Za-z_][A-Za-z0-9_]*="\$\()?bun\s+scripts\/kit\/select-tooling\.ts(\s|$)/

function markerPatterns(stdout: string): RegExp[] {
  const plan: { tasks?: unknown } = JSON.parse(stdout)
  if (!Array.isArray(plan.tasks)) return []
  // The former `console.log` emitted one marker per line. Match complete task names only.
  return plan.tasks
    .flatMap((task) => String(task).split('\n').filter(Boolean))
    .map((task) => {
      const literal = task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(^|[^A-Za-z0-9_:-])${literal}($|[^A-Za-z0-9_:-])`)
    })
}

function readPlans(root: string) {
  const patterns = new Map<string, RegExp[]>()
  for (const lane of lanes) {
    const plan = Bun.spawnSync(['bun', 'run', lane, '--', '--plan'], { cwd: root, stdin: 'ignore' })
    let markers: RegExp[] = []
    if (plan.exitCode === 0) {
      try {
        markers = markerPatterns(plan.stdout.toString())
      } catch (error) {
        console.error(error)
      }
    }
    if (!markers.length) {
      console.error(`check-bar-ssot: cannot read scripts["${lane}"] plan`)
      if (plan.stderr.length) process.stderr.write(plan.stderr)
      return
    }
    patterns.set(lane, markers)
  }
  return patterns
}

function filesToScan(root: string) {
  const sections = join(root, 'docs/kit/testing')
  if (!statSync(sections, { throwIfNoEntry: false })?.isDirectory()) return files
  return files.concat(
    readdirSync(sections)
      .filter((name) => !name.startsWith('.') && name.endsWith('.md'))
      .sort()
      .map((name) => `docs/kit/testing/${name}`),
  )
}

function copiedInventory(line: string, markers: RegExp[]) {
  let count = 0
  for (const marker of markers) {
    if (marker.test(line) && ++count === 3) return true
  }
  return false
}

function checkInventory(rel: string, text: string, patterns: Map<string, RegExp[]>): boolean {
  let failed = false
  const reportInventory = (line: string, at: number, wrapped = false) => {
    for (const [lane, markers] of patterns) {
      if (!(line.includes(lane) && copiedInventory(line, markers))) continue
      console.error(
        `error: ${rel}:${at}: ${wrapped ? 'wrapped ' : ''}${lane} step list belongs in package.json`,
      )
      console.error(`  ${line}`)
      failed = true
    }
  }
  let block = ''
  let blockAt = 1
  const lines = text.replace(/\n$/, '').split('\n')
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r$/, '')
    const at = index + 1
    reportInventory(line, at)
    if (block && (/[·,]\s*$/.test(block) || /^\s*(?:#|\/\/)?\s*[·,]/.test(line))) {
      block += ` ${line}`
      continue
    }
    if (at - blockAt > 1) reportInventory(block, blockAt, true)
    block = line
    blockAt = at
  }
  if (lines.length > blockAt) reportInventory(block, blockAt, true)
  return !failed
}

// Compare only the hook's command and verdict wiring, not the scheduling, I/O or
// diagnostic implementation. This parser belongs to the installed Bar, not the hook.
const hookContract = `
const gateCli = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install']
function runLane(lane, fd = output) {
  return Bun.spawn(['bun', 'run', lane], { stdin: 'ignore', stdout: fd, stderr: fd }).exited
}
function selectTooling(updates) {
  const selected = Bun.spawnSync(
    ['bun', ...gateCli, 'scripts/kit/select-tooling.ts', '--pre-push', remote],
    { stdin: Buffer.from(\`\${updates}\\n\`), stderr: output },
  )
}
async function runBothLanes() {
  const tooling = runLane('validate:tooling', fd)
  const full = runLane('validate:full')
  fullStatus = await full
  toolingStatus = await tooling
  fullStatus = await runLane('validate:full')
  toolingStatus = await runLane('validate:tooling')
  return fullStatus || toolingStatus
}
async function main() {
  const updates = chomp(await Bun.stdin.text())
  const checkoutStatus = checkCheckout(updates)
  if (checkoutStatus !== 0) return checkoutStatus
  const selection = selectTooling(updates)
  if (selection === 2) return 2
  if (selection === 3) return runLane('validate:full')
  return runBothLanes()
}
process.exitCode = await main()
`

function hookWiring(program: Program) {
  const declaration = (name: string) =>
    program.body.find((node) => node.type === 'FunctionDeclaration' && node.id?.name === name)
  const initializer = (body: Program['body'], name: string) =>
    body
      .flatMap((node) => (node.type === 'VariableDeclaration' ? node.declarations : []))
      .find((node) => node.id.type === 'Identifier' && node.id.name === name)?.init
  const schedule: Node[] = []
  const both = declaration('runBothLanes')
  if (both) {
    new Visitor({
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && ['full', 'tooling'].includes(node.id.name)) {
          schedule.push(node)
        }
      },
      AssignmentExpression(node) {
        if (
          node.left.type === 'Identifier' &&
          ['fullStatus', 'toolingStatus'].includes(node.left.name)
        ) {
          schedule.push(node)
        }
      },
      ReturnStatement(node) {
        schedule.push(node)
      },
    }).visit({ ...program, body: [both] })
  }
  const selector = declaration('selectTooling')
  return {
    gateCli: initializer(program.body, 'gateCli'),
    launcher: declaration('runLane'),
    selector:
      selector?.type === 'FunctionDeclaration'
        ? initializer(selector.body?.body ?? [], 'selected')
        : undefined,
    schedule,
    dispatch: declaration('main'),
    exit: program.body.at(-1),
  }
}

function hasHookWiring(body: string): boolean {
  const parsed = parseSync(hook, body)
  if (parsed.errors.length) {
    console.error(`error: ${hook}: ${parsed.errors[0]?.message}`)
    return false
  }
  const shape = (program: Program) =>
    JSON.stringify(hookWiring(program), (key, value) =>
      ['start', 'end', 'raw', 'typeAnnotation', 'returnType'].includes(key) ? undefined : value,
    )
  return shape(parsed.program) === shape(parseSync(hook, hookContract).program)
}

function checkHook(sources: Map<string, string>): boolean {
  const config = sources.get('lefthook.yml')
  if (config === undefined) return true // The file scan already reports this failure.
  type Wiring = { 'pre-push'?: { scripts?: { 'validate.sh'?: Record<string, unknown> } } }
  let lane: Record<string, unknown> | undefined
  try {
    lane = (Bun.YAML.parse(config) as Wiring | null)?.['pre-push']?.scripts?.['validate.sh']
  } catch (error) {
    console.error(error)
  }
  let ok = true
  if (
    lane?.runner !== 'bash' ||
    lane.skip !== false ||
    lane.args !== '"{1}"' ||
    lane.use_stdin !== true
  ) {
    console.error(
      'error: lefthook.yml: pre-push must run the lane script with Bash and pass the tooling selector its inputs',
    )
    ok = false
  }
  if (sources.get(wrapper) !== wrapperSource) {
    console.error(
      `error: ${wrapper}: must exec the pinned Bun pre-push lane script and forward its arguments`,
    )
    ok = false
  }
  if (!hasHookWiring(sources.get(hook) ?? '')) {
    console.error(
      `error: ${hook}: the pre-push lane script must invoke both lanes and the tooling selector and propagate the lane verdict`,
    )
    ok = false
  }
  return ok
}

function checkCi(root: string): boolean {
  const ci = join(root, '.github/workflows/ci.yml')
  if (!statSync(ci, { throwIfNoEntry: false })?.isFile()) return true
  let full = false
  let tooling = false
  let shard = false
  let joinFound = false
  let selector = false
  for (const line of readFileSync(ci, 'utf8').split('\n')) {
    const command = line.replace(/\r$/, '').trimStart().replace(/^-\s*/, '')
    full ||= fullCall.test(command) || fullJoin.test(command)
    tooling ||= toolingCall.test(command)
    selector ||= selectorCall.test(command)
    const unwrapped = command.replace(/^run: /, '')
    shard ||= unwrapped === toolingShard
    joinFound ||= unwrapped === toolingJoin
  }
  if (full && selector && (tooling || (shard && joinFound))) return true
  console.error('error: .github/workflows/ci.yml: must invoke both lanes and tooling selector')
  return false
}

function main(): number {
  const root = process.env.BAR_SSOT_ROOT || resolve(import.meta.dir, '../..')
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`check-bar-ssot: missing root ${root}`)
    return 1
  }
  if (!statSync(join(root, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
    console.error('check-bar-ssot: missing package.json')
    return 1
  }
  if (!Bun.which('bun')) {
    console.error('check-bar-ssot: bun is required to parse package.json')
    return 1
  }
  const patterns = readPlans(root)
  if (!patterns) return 1
  let failed = false
  const sources = new Map<string, string>()
  for (const rel of filesToScan(root)) {
    const path = join(root, rel)
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      console.error(`check-bar-ssot: missing ${rel}`)
      failed = true
      continue
    }
    const text = readFileSync(path, 'utf8')
    sources.set(rel, text)
    if (!checkInventory(rel, text, patterns)) failed = true
  }
  const hookOk = checkHook(sources)
  const ciOk = checkCi(root)

  if (failed || !hookOk || !ciOk) {
    console.error('check-bar-ssot: FAIL (SSoT is package.json lane recipes)')
    return 1
  }
  console.log('check-bar-ssot: OK')
  return 0
}

process.exitCode = main()
