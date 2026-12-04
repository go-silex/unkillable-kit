#!/usr/bin/env bun
/**
 * Enforce the supply-chain pin policy stated in .github/workflows/ci.yml:
 * every third-party `uses:` GitHub will run is a 40-hex commit SHA carrying
 * a trailing version comment, and one action never drifts to two SHAs. An
 * action path with an empty, `.` or `..` segment or a backslash fails: the
 * runner would resolve another action than the one the rules below compare.
 * Workflow files under .github/workflows must not declare `pull_request_target`.
 * It also keeps every job that holds write authority on a fresh Bun:
 * `oven-sh/setup-bun` must set `no-cache: true` in a job that mints a token
 * with `actions/create-github-app-token`, or whose effective `permissions`
 * (job level, else workflow level) are not read-only. A job without
 * `permissions` at either level counts as a writer: the repository default
 * applies. Steps of the local composite actions a job uses count as its own,
 * and Product workflows get the same rule. A step-level local action is read
 * from this tree only, spelled canonically and after its symlinks resolve:
 * when the tree does not hold it, or when a checkout of the job may load other
 * files (`repository`, `ref`, `path` or `clean` other than their defaults, or
 * any input outside those that keep the commit's files as the tree holds
 * them), the job is refused because the action it runs cannot be verified.
 * Remote actions, local non-composite actions, remote reusable workflows and
 * `run` steps that rewrite the workspace are not read.
 * No network access.
 *
 * Scope decisions (see docs/kit/testing/critical-path.md CP-ACTIONS-PIN):
 * - `./...` refs (local composite actions, local reusable workflows) are exempt
 *   as *refs*: the pointer is this repository at this commit, so a SHA would be
 *   self-referential and unmaintainable. The exemption is identity of the ref,
 *   not transitive. If the target file exists, composite `action.yml` /
 *   `action.yaml` (`runs.steps[].uses`) and local reusable workflows (the same
 *   job/`uses` walk) are parsed too. For pins, a missing local file is counted
 *   as local and does not fail; the fresh-Bun rule above refuses it.
 * - A shape the walk cannot read — `jobs` or a job that is not a mapping,
 *   `steps` that are not a list, a step that is not a mapping, composite `runs`
 *   that are not a mapping — is a violation, never skipped: it could hold a
 *   `uses:` the scan never saw.
 * - `trufflesecurity/trufflehog` gets no special case here — its pins already are
 *   40-hex, so the generic rule covers them, and the drift rule covers a half-bump
 *   of the two `uses:` lines. Agreement with the SSoT
 *   `config/kit/trufflehog.version#action_sha` stays owned by
 *   `scripts/kit/trufflehog-check.ts --assert-pin`; duplicating it here would
 *   create a second owner for one fact.
 * - `docs/kit/templates/**` is out of scope on purpose: Dependabot's
 *   `github-actions` ecosystem only rewrites live workflows, so gating the
 *   example templates would red-line every actions bump PR and block
 *   dependabot-automerge. Template pins are illustrative, not operational.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const ROOT = realpathSync(
  resolve(process.env.ACTIONS_PIN_ROOT ?? join(import.meta.dirname, '../..')),
)
const WORKFLOWS = '.github/workflows'
const SHA = /^[0-9a-f]{40}$/
const VERSION_COMMENT = /^v\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/
const ACTION = /^([A-Za-z0-9][\w.-]*\/[\w.-]+)(\/[^@\s]+)?@(\S+)$/
const SETUP_BUN = 'oven-sh/setup-bun'
const MINT_ACTION = 'actions/create-github-app-token'
const CHECKOUT = 'actions/checkout'
/** The spellings of true that `getBooleanInput`, which setup-bun uses for `no-cache`, accepts. */
const TRUE_INPUT = /^(?:true|True|TRUE)$/

type Issue = { file: string; line: number; message: string }
type Pin = { file: string; line: number; action: string; sha: string }
type Counts = { local: number; remote: number; fresh: number }
type Loaded = { file: string; lines: string[]; doc: unknown }
type JobStep = { step: Record<string, unknown>; file: string; lines: string[] }
type Walk = { steps: JobStep[]; unresolved: Set<unknown>; seen: Set<string> }
type Located = { file: string; start: number; end: number }

const issues: Issue[] = []
const loaded = new Map<string, Loaded | null>()

function rel(path: string): string {
  return relative(ROOT, path).split(sep).join('/') || '.'
}

function report(file: string, line: number, message: string): void {
  issues.push({ file: file.split(sep).join('/'), line, message })
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Split a YAML line into code and comment, ignoring `#` inside quotes. */
function splitComment(line: string): [string, string] {
  let quote = ''
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote) {
      if (char === quote && line[index - 1] !== '\\') quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '#') return [line.slice(0, index), line.slice(index + 1)]
  }
  return [line, '']
}

function walkYaml(dir: string, output: string[]): void {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) walkYaml(path, output)
    else if (stat.isFile() && /\.ya?ml$/i.test(name)) output.push(path)
  }
}

/** Parsed once per file, so a parse failure is reported once whichever walk reaches it first. */
function loadYaml(path: string, key = realpathSync(path)): Loaded | null {
  const cached = loaded.get(key)
  if (cached !== undefined) return cached
  const file = rel(path)
  const source = readFileSync(path, 'utf8')
  const lines = source.split(/\r?\n/)
  let result: Loaded | null = null
  try {
    result = { file, lines, doc: Bun.YAML.parse(source) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error'
    report(file, 1, `YAML parse failed — cannot verify pins (${detail})`)
  }
  loaded.set(key, result)
  return result
}

/** Whether a path, once its symlinks resolve, stays inside the scanned tree. */
function inside(path: string): boolean {
  const real = realpathSync(path)
  return real === ROOT || real.startsWith(`${ROOT}${sep}`)
}

/**
 * Whether a relative action path names one place as the runner walks it. The runner splits on `/`
 * and `\` and opens the path as written through the filesystem, where a segment after a symlink can
 * land elsewhere than its lexical form: one spelling, without whitespace, backslash, empty, `.` or
 * `..` segments, keeps the identity rules below exact.
 */
function canonical(path: string): boolean {
  return (
    !/[\s\\]/.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

/** The file a local `uses` runs, as the runner looks for it; `opaque` is a Dockerfile-only action. */
function resolveLocal(
  value: string,
): { kind: 'workflow' | 'action' | 'opaque'; path: string } | null {
  if (!value.startsWith('./')) return null
  const rest = value.slice(2)
  if (rest !== '' && !canonical(rest)) return null
  const target = resolve(ROOT, rest)
  if (!(existsSync(target) && inside(target))) return null
  const stat = statSync(target)
  if (stat.isFile() && /\.ya?ml$/i.test(target)) return { kind: 'workflow', path: target }
  if (!stat.isDirectory()) return null
  for (const [name, kind] of [
    ['action.yml', 'action'],
    ['action.yaml', 'action'],
    ['Dockerfile', 'opaque'],
    ['dockerfile', 'opaque'],
  ] as const) {
    const path = join(target, name)
    if (existsSync(path) && statSync(path).isFile()) return inside(path) ? { kind, path } : null
  }
  return null
}

function takeUses(
  raw: unknown,
  file: string,
  lines: string[],
  pins: Pin[],
  counts: Counts,
  visited: Set<string>,
): void {
  if (raw === undefined || raw === null) return
  if (typeof raw !== 'string') {
    report(file, 1, 'non-string `uses` — cannot verify pin')
    return
  }
  const value = raw.trim()
  if (value === '') return
  const found = lines.findIndex((candidate) => candidate.includes(value))
  const line = found < 0 ? 1 : found + 1
  if (value.startsWith('./')) {
    counts.local += 1
    followLocal(value, pins, counts, visited)
    return
  }
  counts.remote += 1
  const action = value.match(ACTION)
  if (!(action && SHA.test(action[3]))) {
    const ref = action ? action[3] : value
    report(file, line, `unpinned ref \`${ref}\`: third-party uses must be a 40-hex commit SHA`)
    return
  }
  takePin(action, value, file, line, lines, pins)
}

/** A SHA pin: one canonical action path, and a version comment on its value line. */
function takePin(
  action: RegExpMatchArray,
  value: string,
  file: string,
  line: number,
  lines: string[],
  pins: Pin[],
): void {
  if (action[2] !== undefined && !canonical(action[2].slice(1))) {
    report(
      file,
      line,
      `non-canonical action path \`${action[2]}\`: the runner may resolve another action`,
    )
    return
  }
  const sourceLine = lines[line - 1] ?? ''
  const comment = sourceLine.includes(value) ? splitComment(sourceLine)[1] : ''
  if (!VERSION_COMMENT.test(comment.trim().split(/\s+/)[0] ?? '')) {
    report(file, line, 'SHA pin needs a trailing version comment (for example `# v7.0.1`)')
  }
  pins.push({ file, line, action: action[1], sha: action[3] })
}

function followLocal(value: string, pins: Pin[], counts: Counts, visited: Set<string>): void {
  const resolved = resolveLocal(value)
  if (!resolved || resolved.kind === 'opaque') return
  const key = realpathSync(resolved.path)
  if (visited.has(key)) return
  visited.add(key)
  if (resolved.kind === 'workflow') {
    const workflow = loadYaml(resolved.path, key)
    if (workflow) scanWorkflow(workflow, pins, counts, visited)
  } else scanComposite(resolved.path, pins, counts, visited)
}

/** Absent `steps` (a reusable-workflow job, a non-composite action) is fine; any other non-list is not. */
function scanSteps(
  steps: unknown,
  owner: string,
  file: string,
  lines: string[],
  pins: Pin[],
  counts: Counts,
  visited: Set<string>,
): void {
  if (steps === undefined) return
  if (!Array.isArray(steps)) {
    report(file, 1, `${owner} steps is not a list — cannot verify pins`)
    return
  }
  steps.forEach((step, index) => {
    if (isMapping(step)) takeUses(step.uses, file, lines, pins, counts, visited)
    else report(file, 1, `${owner} step ${index + 1} is not a mapping — cannot verify pins`)
  })
}

/** Match only event names in the workflow's top-level `on` declaration. */
function checkWorkflowTrigger(doc: unknown, path: string): void {
  if (!isMapping(doc)) return
  const event = 'pull_request_target'
  const on = doc.on
  const forbidden = Array.isArray(on)
    ? on.includes(event)
    : on === event || (isMapping(on) && Object.hasOwn(on, event))
  if (forbidden) {
    report(
      rel(path),
      1,
      `\`${event}\` is not allowed as a workflow trigger. A future exception requires an accepted ADR and an explicit checker change.`,
    )
  }
}

function scanWorkflow(workflow: Loaded, pins: Pin[], counts: Counts, visited: Set<string>): void {
  const { file, lines, doc } = workflow
  if (!(isMapping(doc) && isMapping(doc.jobs))) {
    report(file, 1, '`jobs` is not a mapping — cannot verify pins')
    return
  }
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (!isMapping(job)) {
      report(file, 1, `job '${id}' is not a mapping — cannot verify pins`)
      continue
    }
    takeUses(job.uses, file, lines, pins, counts, visited)
    scanSteps(job.steps, `job '${id}'`, file, lines, pins, counts, visited)
    checkFreshBun(id, job, doc, file, lines, counts)
  }
}

function scanComposite(path: string, pins: Pin[], counts: Counts, visited: Set<string>): void {
  const loaded = loadYaml(path)
  if (!loaded) return
  const { file, lines, doc } = loaded
  if (!(isMapping(doc) && isMapping(doc.runs))) {
    report(file, 1, '`runs` is not a mapping — cannot verify pins')
    return
  }
  scanSteps(doc.runs.steps, 'runs', file, lines, pins, counts, visited)
}

/** `owner/repo[/path]` of a remote `uses`, lowercased as GitHub resolves it; a sub-path is another action. */
function actionName(uses: unknown): string | undefined {
  const value = typeof uses === 'string' ? uses.trim() : ''
  return ACTION.test(value) ? value.slice(0, value.indexOf('@')).toLowerCase() : undefined
}

/** Every value of a step input; the runner matches `with` keys case-insensitively. */
function inputs(step: Record<string, unknown>, name: string): unknown[] {
  if (!isMapping(step.with)) return []
  return Object.entries(step.with)
    .filter(([key]) => key.toLowerCase() === name)
    .map(([, value]) => value)
}

/** `actions/checkout` inputs that leave this commit's files at the workspace root as the tree holds them, whatever their value. */
const CHECKOUT_KEEPS_TREE = new Set([
  'token',
  'ssh-key',
  'ssh-known-hosts',
  'ssh-strict',
  'ssh-user',
  'persist-credentials',
  'filter',
  'fetch-depth',
  'fetch-tags',
  'show-progress',
  'submodules',
  'set-safe-directory',
])

/** `actions/checkout` inputs that keep the tree only at their default; `clean: false` can keep files a reused workspace holds. */
const CHECKOUT_DEFAULTS = new Map<string, (value: unknown) => boolean>([
  ['path', (value) => value === null || value === '' || value === '.' || value === './'],
  ['ref', (value) => value === null || value === ''],
  [
    'repository',
    (value) => typeof value === 'string' && /^\$\{\{\s*github\.repository\s*\}\}$/.test(value),
  ],
  [
    'clean',
    (value) =>
      value === null || value === true || (typeof value === 'string' && /^(true)?$/i.test(value)),
  ],
])

/** Whether a checkout may put other content than this commit at the workspace root; an input it cannot read counts. */
function checksOutElsewhere(step: Record<string, unknown>): boolean {
  if (actionName(step.uses) !== CHECKOUT || step.with === undefined || step.with === null)
    return false
  if (!isMapping(step.with)) return true
  return Object.entries(step.with).some(([key, value]) => {
    const name = key.toLowerCase()
    const keeps = CHECKOUT_DEFAULTS.get(name)
    return keeps ? !keeps(value) : !CHECKOUT_KEEPS_TREE.has(name)
  })
}

/** A job's steps, each followed by those of the local composite action it runs. Shape faults belong to the pin walk. */
function jobSteps(steps: unknown, file: string, lines: string[], walk: Walk): void {
  if (!Array.isArray(steps)) return
  for (const step of steps) {
    if (!isMapping(step)) continue
    walk.steps.push({ step, file, lines })
    // The runner opens a local path as written: resolve the raw value, not a trimmed one.
    const uses = typeof step.uses === 'string' ? step.uses : ''
    if (uses.trim().startsWith('./')) expandLocal(step, uses, walk)
  }
}

/** Follow a step-level local action into its composite steps; one the tree does not hold is unresolved. */
function expandLocal(step: Record<string, unknown>, uses: string, walk: Walk): void {
  const local = resolveLocal(uses)
  if (local?.kind === 'opaque') return
  if (local?.kind !== 'action') {
    walk.unresolved.add(step)
    return
  }
  const key = realpathSync(local.path)
  if (walk.seen.has(key)) return
  walk.seen.add(key)
  const action = loadYaml(local.path)
  if (action && isMapping(action.doc) && isMapping(action.doc.runs)) {
    jobSteps(action.doc.runs.steps, action.file, action.lines, walk)
  }
}

/** Why the job holds write authority, or undefined when it holds none. An unreadable declaration counts as write. */
function writeAuthority(
  job: Record<string, unknown>,
  workflow: Record<string, unknown>,
  steps: JobStep[],
): string | undefined {
  if (steps.some(({ step }) => actionName(step.uses) === MINT_ACTION)) return 'mints a CI App token'
  const permissions = 'permissions' in job ? job.permissions : workflow.permissions
  if (permissions === undefined) return 'declares no `permissions` (the repository default applies)'
  if (permissions === 'read-all') return undefined
  const levels = isMapping(permissions) ? Object.values(permissions) : ['unreadable']
  if (levels.every((level) => level === 'read' || level === 'none')) return undefined
  return 'has `permissions` that are not read-only'
}

/** Lines [start, end) of the job's block under `jobs:`; the whole file when its key is not found. */
function jobRange(lines: string[], id: string): [number, number] {
  const jobs = lines.findIndex((text) => /^jobs\s*:/.test(text))
  const name = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const key = new RegExp(`^(\\s+)["']?${name}["']?\\s*:`)
  const start = lines.findIndex((text, index) => index > jobs && key.test(text))
  if (start < 0) return [0, lines.length]
  const indent = lines[start].search(/\S/)
  const end = lines.findIndex(
    (text, index) => index > start && /^\s*[^\s#]/.test(text) && text.search(/\S/) <= indent,
  )
  return [start, end < 0 ? lines.length : end]
}

/** 1-based line of the step's next `uses` spelling, searched forward in its file and within the job; else the job's first line. */
function locate(entry: JobStep, uses: string, cursor: Map<string, number>, job: Located): number {
  const own = entry.file === job.file
  const first = own ? job.start : 0
  const end = own ? job.end : entry.lines.length
  for (let index = cursor.get(entry.file) ?? first; index < end; index += 1) {
    if (!entry.lines[index].includes(uses)) continue
    cursor.set(entry.file, index + 1)
    return index + 1
  }
  return first + 1
}

/** The breach of the fresh-Bun rule by one step, or undefined. A local action that may not be this tree's copy is opaque. */
function freshBunFault(entry: JobStep, walk: Walk, divergent: boolean, reason?: string) {
  const uses = String(entry.step.uses).trim()
  const opaque = 'its Bun setup and token use cannot be verified'
  if (walk.unresolved.has(entry.step)) {
    return `runs local action \`${uses}\` that this tree does not hold: ${opaque}`
  }
  if (uses.startsWith('./')) {
    return divergent
      ? `runs local action \`${uses}\` in a job whose \`${CHECKOUT}\` may check out other content than this tree, so the runner may not load this tree's copy: ${opaque}`
      : undefined
  }
  const values = inputs(entry.step, 'no-cache')
  const fresh =
    values.length > 0 &&
    values.every(
      (value) => value === true || (typeof value === 'string' && TRUE_INPUT.test(value.trim())),
    )
  return fresh
    ? undefined
    : `${reason}: \`${SETUP_BUN}\` needs \`no-cache: true\` so it installs a fresh Bun, not one from the Actions cache`
}

/** A job that holds write authority must not run a Bun restored from the shared Actions cache. */
function checkFreshBun(
  id: string,
  job: Record<string, unknown>,
  workflow: Record<string, unknown>,
  file: string,
  lines: string[],
  counts: Counts,
): void {
  const walk: Walk = { steps: [], unresolved: new Set(), seen: new Set() }
  jobSteps(job.steps, file, lines, walk)
  const reason = writeAuthority(job, workflow, walk.steps)
  const divergent = walk.steps.some(({ step }) => checksOutElsewhere(step))
  const [start, end] = jobRange(lines, id)
  const cursor = new Map<string, number>()
  for (const entry of walk.steps) {
    const uses = typeof entry.step.uses === 'string' ? entry.step.uses.trim() : ''
    const setup = reason !== undefined && actionName(uses) === SETUP_BUN
    if (!(setup || uses.startsWith('./'))) continue
    const line = locate(entry, uses, cursor, { file, start, end })
    const fault = freshBunFault(entry, walk, divergent, reason)
    if (fault === undefined) {
      if (setup) counts.fresh += 1
      continue
    }
    const via = entry.file === file ? '' : ` (in ${file})`
    report(entry.file, line, `job '${id}'${via} ${fault}`)
  }
}

/** One action, one SHA per tree: a half-applied bump is drift, not a pin. */
function checkDrift(pins: Pin[]): void {
  const first = new Map<string, Pin>()
  for (const pin of pins) {
    const seen = first.get(pin.action)
    if (!seen) {
      first.set(pin.action, pin)
      continue
    }
    if (seen.sha === pin.sha) continue
    report(
      pin.file,
      pin.line,
      `pin drift for ${pin.action}: ${pin.sha} here vs ${seen.sha} at ${seen.file}:${seen.line}`,
    )
  }
}

function main(): void {
  const files: string[] = []
  walkYaml(join(ROOT, WORKFLOWS), files)
  files.sort((a, b) => compareText(rel(a), rel(b)))
  const pins: Pin[] = []
  const counts: Counts = { local: 0, remote: 0, fresh: 0 }
  const visited = new Set<string>()
  for (const path of files) {
    const key = realpathSync(path)
    const workflow = loadYaml(path, key)
    if (!workflow) continue
    // Apply the event policy to discovered workflow paths, even if a local ref reached the file first.
    checkWorkflowTrigger(workflow.doc, path)
    if (visited.has(key)) continue
    visited.add(key)
    scanWorkflow(workflow, pins, counts, visited)
  }
  checkDrift(pins)
  if (files.length === 0) {
    report(WORKFLOWS, 1, 'no workflow file found — discovery is broken')
  } else if (counts.remote + counts.local === 0) {
    // Anti-neutering: workflows that reference no action at all mean a blind scanner.
    report(WORKFLOWS, 1, 'no `uses:` reference found in any workflow — scanner is blind')
  }
  issues.sort(
    (a, b) => compareText(a.file, b.file) || a.line - b.line || compareText(a.message, b.message),
  )
  if (issues.length > 0) {
    for (const issue of issues) console.error(`${issue.file}:${issue.line}: ${issue.message}`)
    console.error(`check-actions-pin: FAIL (${issues.length} violation(s))`)
    process.exitCode = 1
    return
  }
  console.log(
    `check-actions-pin: OK (${counts.remote} pinned ref(s), ${new Set(pins.map((pin) => pin.action)).size} action(s), ${counts.local} local ref(s), ${files.length} workflow file(s), ${counts.fresh} uncached Bun setup(s) in writer jobs)`,
  )
}

main()
