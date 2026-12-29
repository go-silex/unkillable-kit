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
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { CST, type Document, isNode, LineCounter, parseDocument } from 'yaml'
import { createGateIssues } from './lib/gate-issues'
import { workflowSources } from './lib/workflow-sources'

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

type Pin = { file: string; line: number; action: string; sha: string }
type Counts = { local: number; remote: number; fresh: number }
type Loaded = {
  file: string
  doc: unknown
  yaml: Document
  counter: LineCounter
  comments: Map<number, string>
}
type JobStep = { step: Record<string, unknown>; file: string }
type Walk = { steps: JobStep[]; unresolved: Set<unknown>; seen: Set<string> }
type Site = { line: number; comment: string }

const { report, failed } = createGateIssues('check-actions-pin')
const loaded = new Map<string, Loaded | null>()

function rel(path: string): string {
  return relative(ROOT, path).split(sep).join('/') || '.'
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const sites = new WeakMap<object, Site>()

/** After a comma, YAML may attach the comment to the next entry. Only its line matters. */
function commentsByLine(doc: Document, counter: LineCounter): Map<number, string> {
  const comments = new Map<number, string>()
  function collect(tokens?: CST.Token[]): void {
    if (!tokens) return
    for (const token of tokens) {
      if (token.type === 'comment') comments.set(counter.linePos(token.offset).line, token.source)
    }
  }
  function collectNode(token?: CST.Token | null): void {
    if (token && 'end' in token) collect(token.end)
    if (token?.type === 'block-scalar') collect(token.props)
  }
  const value = doc.contents?.srcToken
  if (value) {
    CST.visit({ start: [], value }, (item) => {
      collect(item.start)
      collect(item.sep)
      collectNode(item.key)
      collectNode(item.value)
    })
  }
  return comments
}

function pinSite(owner: object, source: Loaded, at: readonly (string | number)[]): void {
  if (sites.has(owner)) return
  const node = source.yaml.getIn(at, true)
  if (!(isNode(node) && node.range)) return
  const line = source.counter.linePos(node.range[0]).line
  sites.set(owner, { line, comment: source.comments.get(line)?.slice(1) ?? '' })
}

/** Parsed once per file, so a parse failure is reported once whichever walk reaches it first. */
function loadYaml(path: string, key = realpathSync(path)): Loaded | null {
  const cached = loaded.get(key)
  if (cached !== undefined) return cached
  const file = rel(path)
  const source = readFileSync(path, 'utf8')
  const counter = new LineCounter()
  let result: Loaded | null = null
  const document = parseDocument(source, { keepSourceTokens: true, lineCounter: counter })
  const problem = document.errors[0]
  if (problem) {
    report(file, 1, `YAML parse failed — cannot verify pins (${problem.message})`)
  } else {
    result = {
      file,
      doc: document.toJS(),
      yaml: document,
      counter,
      comments: commentsByLine(document, counter),
    }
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
  owner: object,
  raw: unknown,
  file: string,
  pins: Pin[],
  counts: Counts,
  visited: Set<string>,
): void {
  if (raw === undefined || raw === null) return
  const site = sites.get(owner) ?? { line: 1, comment: '' }
  if (typeof raw !== 'string') {
    report(file, site.line, 'non-string `uses` — cannot verify pin')
    return
  }
  const value = raw.trim()
  if (value === '') return
  if (value.startsWith('./')) {
    counts.local += 1
    followLocal(value, pins, counts, visited)
    return
  }
  counts.remote += 1
  const action = value.match(ACTION)
  if (!(action && SHA.test(action[3]))) {
    const ref = action ? action[3] : value
    report(file, site.line, `unpinned ref \`${ref}\`: third-party uses must be a 40-hex commit SHA`)
    return
  }
  takePin(action, file, site.line, site.comment, pins)
}

/** A SHA pin: one canonical action path, and a version comment on its value line. */
function takePin(
  action: RegExpMatchArray,
  file: string,
  line: number,
  comment: string,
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
  pins: Pin[],
  counts: Counts,
  visited: Set<string>,
  source: Loaded,
  at: readonly (string | number)[],
): void {
  if (steps === undefined) return
  if (!Array.isArray(steps)) {
    report(file, 1, `${owner} steps is not a list — cannot verify pins`)
    return
  }
  steps.forEach((step, index) => {
    if (!isMapping(step)) {
      report(file, 1, `${owner} step ${index + 1} is not a mapping — cannot verify pins`)
      return
    }
    if (Object.hasOwn(step, 'uses')) pinSite(step, source, [...at, index, 'uses'])
    takeUses(step, step.uses, file, pins, counts, visited)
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
  const { file, doc } = workflow
  if (!(isMapping(doc) && isMapping(doc.jobs))) {
    report(file, 1, '`jobs` is not a mapping — cannot verify pins')
    return
  }
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (!isMapping(job)) {
      report(file, 1, `job '${id}' is not a mapping — cannot verify pins`)
      continue
    }
    if (Object.hasOwn(job, 'uses')) pinSite(job, workflow, ['jobs', id, 'uses'])
    takeUses(job, job.uses, file, pins, counts, visited)
    scanSteps(job.steps, `job '${id}'`, file, pins, counts, visited, workflow, [
      'jobs',
      id,
      'steps',
    ])
    checkFreshBun(id, job, doc, file, counts)
  }
}

function scanComposite(path: string, pins: Pin[], counts: Counts, visited: Set<string>): void {
  const loaded = loadYaml(path)
  if (!loaded) return
  const { file, doc } = loaded
  if (!(isMapping(doc) && isMapping(doc.runs))) {
    report(file, 1, '`runs` is not a mapping — cannot verify pins')
    return
  }
  scanSteps(doc.runs.steps, 'runs', file, pins, counts, visited, loaded, ['runs', 'steps'])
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
function jobSteps(steps: unknown, file: string, walk: Walk): void {
  if (!Array.isArray(steps)) return
  for (const step of steps) {
    if (!isMapping(step)) continue
    walk.steps.push({ step, file })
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
    jobSteps(action.doc.runs.steps, action.file, walk)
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
  counts: Counts,
): void {
  const walk: Walk = { steps: [], unresolved: new Set(), seen: new Set() }
  jobSteps(job.steps, file, walk)
  const reason = writeAuthority(job, workflow, walk.steps)
  const divergent = walk.steps.some(({ step }) => checksOutElsewhere(step))
  for (const entry of walk.steps) {
    const uses = typeof entry.step.uses === 'string' ? entry.step.uses.trim() : ''
    const setup = reason !== undefined && actionName(uses) === SETUP_BUN
    if (!(setup || uses.startsWith('./'))) continue
    const fault = freshBunFault(entry, walk, divergent, reason)
    if (fault === undefined) {
      if (setup) counts.fresh += 1
      continue
    }
    const via = entry.file === file ? '' : ` (in ${file})`
    report(entry.file, sites.get(entry.step)?.line ?? 1, `job '${id}'${via} ${fault}`)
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
  const files = workflowSources(ROOT, [WORKFLOWS])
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
  if (failed()) return
  console.log(
    `check-actions-pin: OK (${counts.remote} pinned ref(s), ${new Set(pins.map((pin) => pin.action)).size} action(s), ${counts.local} local ref(s), ${files.length} workflow file(s), ${counts.fresh} uncached Bun setup(s) in writer jobs)`,
  )
}

main()
