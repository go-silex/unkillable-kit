import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import type { Snapshot } from './lib/head-authorization.ts'
import type { land, MergerPort } from './lib/merge-gate.ts'
import type { PublicationWriter, Reader } from './lib/merge-gate-github.ts'
import type { GuardChildResult } from './lib/merge-gate-guard.ts'

// Runtime imports stay inside their commands: ordinary PR preflight must work
// without the gate modules, and the immutable guard needs no GitHub adapter.

const commands = [
  'preflight',
  'evaluate',
  'land',
  'reconcile-reviewed',
  'deps-config',
  'deps-capture',
  'deps-evaluate',
  'deps-publish',
  'deps-withdraw-failed',
] as const
export type GateCommand = (typeof commands)[number]

type Env = Record<string, string | undefined>
type Annotation = { title?: string }
type Core = {
  setOutput: (name: string, value: string) => void
  info: (message: string) => void
  notice: (message: string, properties?: Annotation) => void
  warning: (message: string, properties?: Annotation) => void
  error: (message: string, properties?: Annotation) => void
  setFailed: (message: string) => void
}
type Payload = {
  issue?: { number: number; pull_request?: object }
  comment?: { id: number; created_at?: string }
  pull_request?: { number: number }
  repository?: { owner: { login: string }; name: string }
  inputs?: { pr?: string }
  workflow_run?: { id?: number; pull_requests?: { number: number }[] }
}
type Context = {
  eventName: string
  payload: unknown
  repo: { owner: string; repo: string }
  runId: number
  sha?: string
  ref?: string
}
type Dependencies = {
  github?: Reader
  writer?: PublicationWriter
  merger?: MergerPort
  core: Core
  context?: Context
  env: Env
  runGuard?: (args: readonly string[]) => Promise<GuardChildResult>
}

const policyPresent = (env: Env) =>
  [
    'HEAD_AUTH_REPOSITORY_ID',
    'HEAD_AUTH_OPERATOR_IDS',
    'HEAD_AUTH_APP_ID',
    'HEAD_AUTH_BOT_USER_ID',
  ].some((key) => env[key] != null && env[key] !== '')

function skipPreflight(eventName: string, payload: Payload) {
  return (
    eventName === 'pull_request' || (eventName === 'issue_comment' && !payload.issue!.pull_request)
  )
}

const snapshotFields = [
  'repositoryId',
  'pullRequestId',
  'pullRequest',
  'headSha',
  'baseSha',
  'baseRef',
] as const
const fallbackReport =
  '### Dependabot authorization withheld\n\nThe supply-chain guard did not complete. See this run for the checkout, runtime, registry or API failure; diagnose and start a new evaluation.'
const reportMarker = '<!-- kit-deps-guard -->'

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

function parseJson(text: string, input: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The engine's diagnostic can echo the input (a webhook, API response, or output file).
    throw new SyntaxError(`Invalid JSON in ${input}`)
  }
}

function validGuardResult(
  result: unknown,
  snapshot: Snapshot,
): result is {
  verdict: 'ALLOW' | 'WITHHOLD'
  report: string
} {
  if (result === null || typeof result !== 'object') return false
  const record = result as Record<string, unknown>
  return (
    (record.verdict === 'ALLOW' || record.verdict === 'WITHHOLD') &&
    typeof record.report === 'string' &&
    record.report.length <= 8000 &&
    snapshotFields.every((key) => record[key] === snapshot[key])
  )
}

async function removeLabel(
  writer: PublicationWriter,
  repo: Context['repo'],
  prNumber: number,
  name: string,
) {
  try {
    await writer.rest.issues.removeLabel({ ...repo, issue_number: prNumber, name })
  } catch (error) {
    if (!(error && typeof error === 'object' && 'status' in error && error.status === 404))
      throw error
  }
}

async function evaluateDepsGuard({ env, core, runGuard }: Dependencies) {
  const snapshot = parseJson(env.SNAPSHOT ?? '', 'SNAPSHOT') as Snapshot
  const args = [
    '--no-env-file',
    '--config=config/kit/bunfig.gates.toml',
    '--no-install',
    'scripts/kit/check-deps-guard.ts',
    '--pr-evaluate',
    '--repo',
    String(env.REPO),
    '--repository-id',
    String(snapshot.repositoryId),
    '--pull-request-id',
    String(snapshot.pullRequestId),
    '--pr',
    String(snapshot.pullRequest),
    '--head',
    String(snapshot.headSha),
    '--base',
    String(snapshot.baseSha),
    '--base-ref',
    String(snapshot.baseRef),
  ]
  const child = runGuard
    ? await runGuard(args)
    : await (await import('./lib/merge-gate-guard.ts')).runGuardChild(args, env)
  if (child.stderr) writeLogStderr(env, child.stderr)
  if (child.status !== 0) return child.status || 1
  const result = parseJson(child.stdout, 'guard stdout')
  if (!validGuardResult(result, snapshot)) throw new Error('Invalid guard result')
  core.setOutput('result', JSON.stringify(result))
  return 0
}

/** Execute one workflow step. Output and annotation calls are deliberately synchronous. */
export async function dispatchGateCommand(
  command: GateCommand,
  deps: Dependencies,
): Promise<number> {
  if (command === 'deps-evaluate') return evaluateDepsGuard(deps)
  const { env, core } = deps
  if (command === 'deps-config') {
    const enabled = Boolean(env.CI_APP_ID)
    const present = policyPresent(env)
    if (enabled || present) {
      const { policyFromEnv } = await import('./lib/head-authorization.ts')
      policyFromEnv(env)
    } else {
      core.notice('Dependabot capture skipped.', { title: 'kit-ci not configured' })
    }
    core.setOutput('enabled', enabled ? 'true' : 'false')
    if (!enabled && present) {
      core.notice('Dependabot capture skipped; CI App is disabled.', { title: 'CI App disabled' })
    }
    return 0
  }

  const context = required(deps.context, 'runner context')
  if (command === 'preflight') {
    await preflight(context, deps)
    return 0
  }
  if (command === 'deps-publish') {
    await publishDepsVerdict(context, deps)
    return 0
  }
  if (command === 'reconcile-reviewed') {
    await reconcileReviewedHints(context, deps)
    return 0
  }
  if (command === 'deps-capture') {
    await captureDepsAuthorization(context, deps)
    return 0
  }
  await dispatchAuthorizedCommand(command, context, deps)
  return 0
}

async function preflight(context: Context, deps: Dependencies) {
  const { env, core } = deps
  const { eventName } = context
  const payload = context.payload as Payload
  // This defensive no-op must not import even the authorization policy on an ordinary PR.
  if (skipPreflight(eventName, payload)) return
  const enabled = Boolean(env.CI_APP_ID)
  const policy =
    enabled || policyPresent(env)
      ? (await import('./lib/head-authorization.ts')).policyFromEnv(env)
      : undefined
  core.setOutput('enabled', enabled ? 'true' : 'false')
  core.setOutput('policy_ready', policy ? 'true' : 'false')
  if (eventName !== 'issue_comment') {
    core.setOutput('eligible', 'true')
    return
  }
  if (!policy) return
  const { classifyIssuer, PREFIX } = await import('./lib/head-authorization-core.ts')
  const { repo } = context
  const github = required(deps.github, 'read client')
  const issue = payload.issue!
  // A single-comment read can hide the App that wrote a receipt; evaluation reads this list too.
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: issue.number,
    since: payload.comment!.created_at,
    per_page: 100,
  })
  const comment = comments.find(({ id }) => id === payload.comment!.id)
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: issue.number })
  let rejection = ''
  if (!comment || pr.number !== issue.number) rejection = 'comment-not-found'
  else if (!comment.body?.startsWith(PREFIX)) rejection = 'not-a-receipt'
  else if (!classifyIssuer(comment, policy)) rejection = 'untrusted-issuer'
  // Fixed reasons only: never the comment, its author or the payload.
  if (rejection) core.info(`Comment wakeup rejected: ${rejection}`)
  else core.setOutput('eligible', 'true')
}

async function publishDepsVerdict(context: Context, deps: Dependencies) {
  const { env, core } = deps
  const github = required(deps.github, 'read client')
  const { repo, runId } = context
  const authorization = await import('./lib/head-authorization.ts')
  const snapshot = parseJson(env.SNAPSHOT ?? '', 'SNAPSHOT') as Snapshot
  const result = env.RESULT
    ? parseJson(env.RESULT, 'RESULT')
    : {
        ...snapshot,
        verdict: 'WITHHOLD',
        report: fallbackReport,
      }
  if (!validGuardResult(result, snapshot)) throw new Error('Invalid or mismatched guard result')
  const writer = required(deps.writer, 'write client')
  const policy = authorization.policyFromEnv(env)
  if (result.verdict === 'ALLOW') {
    core.setOutput('attempted', 'true')
    await authorization.issueAuthorization({
      github,
      writer,
      repo,
      snapshot,
      policy,
      lane: 'dependabot',
      source: 'dependabot',
      evidence: `actions-run:${runId}`,
      operationId: `deps-grant:${runId}`,
    })
    await writer.rest.issues.addLabels({
      ...repo,
      issue_number: snapshot.pullRequest,
      labels: ['deps-automerge'],
    })
  }
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: snapshot.pullRequest,
    per_page: 100,
  })
  const mine = comments.find(
    (comment) =>
      comment.user?.id === Number(env.HEAD_AUTH_BOT_USER_ID) &&
      comment.body?.startsWith(reportMarker),
  )
  if (result.verdict === 'ALLOW') {
    if (mine) await writer.rest.issues.deleteComment({ ...repo, comment_id: mine.id })
  } else {
    const body = `${reportMarker}\n${result.report}`
    if (mine) await writer.rest.issues.updateComment({ ...repo, comment_id: mine.id, body })
    else
      await writer.rest.issues.createComment({ ...repo, issue_number: snapshot.pullRequest, body })
    core.warning('deps-guard WITHHOLD — see the informational PR comment.')
  }
  core.setOutput('completed', 'true')
}

async function reconcileReviewedHints({ repo }: Context, deps: Dependencies) {
  const { env, core } = deps
  const github = required(deps.github, 'read client')
  const { policyFromEnv } = await import('./lib/head-authorization.ts')
  const { isStaleReviewed } = await import('./lib/merge-gate.ts')
  const policy = policyFromEnv(env)
  const numbers = parseJson(env.REVIEWED_PR_NUMBERS ?? '', 'REVIEWED_PR_NUMBERS')
  if (
    !Array.isArray(numbers) ||
    numbers.some((number) => !Number.isSafeInteger(number) || number <= 0)
  )
    throw new Error('Invalid reviewed hint list')
  let failed = false
  for (const prNumber of new Set<number>(numbers)) {
    try {
      if (!(await isStaleReviewed(github, repo, policy, prNumber))) continue
      await removeLabel(required(deps.writer, 'write client'), repo, prNumber, 'reviewed')
      core.notice(`${repo.owner}/${repo.repo}#${prNumber}: removed stale reviewed hint`)
    } catch (error) {
      failed = true
      const detail = error instanceof Error ? error.message : 'unknown failure'
      core.error(`${repo.owner}/${repo.repo}#${prNumber}: reviewed hint not reconciled: ${detail}`)
    }
  }
  if (failed) core.setFailed('One or more reviewed hints could not be reconciled')
}

async function captureDepsAuthorization(context: Context, deps: Dependencies) {
  if (context.eventName !== 'workflow_run') throw new Error('Expected a CI completion wakeup')
  const { env, core } = deps
  const { repo, runId } = context
  const payload = context.payload as Payload
  const github = required(deps.github, 'read client')
  // Only capture checks out the source-run reader; the other commands use smaller checkouts.
  const { resolveDependabotPull } = await import('./lib/dependabot-run.ts')
  const authorization = await import('./lib/head-authorization.ts')
  const policy = authorization.policyFromEnv(env)
  const sourceRun = required(payload.workflow_run?.id, 'source CI run ID')
  const pr = await resolveDependabotPull(github, repo, sourceRun, 'open', true)
  if (!pr) {
    core.notice('No current Dependabot PR matches the first CI attempt; no authorization written.')
    return
  }
  const prNumber = pr.number
  const input = { github, repo, prNumber, policy }
  const before = await authorization.captureAuthorization(input)
  // The snapshot resolves the live base ref; the pull response can carry a cached base SHA.
  if (
    before.repositoryId !== pr.base.repo.id ||
    before.pullRequestId !== pr.id ||
    before.headSha !== pr.head.sha ||
    before.baseRef !== pr.base.ref ||
    before.authorId !== pr.user.id
  )
    throw new Error('Dependabot head or base changed before capture')
  const writer = required(deps.writer, 'write client')
  const withdrawal = await authorization.withdrawAuthorization({
    ...input,
    writer,
    expected: before,
    operationId: `deps-withdraw:${runId}`,
    reason: 'dependabot_evaluation',
  })
  await removeLabel(writer, repo, prNumber, 'deps-automerge')
  core.setOutput('snapshot', JSON.stringify({ ...before, previous: withdrawal.id }))
}

async function dispatchAuthorizedCommand(
  command: 'evaluate' | 'land' | 'deps-withdraw-failed',
  context: Context,
  deps: Dependencies,
) {
  const { env, core } = deps
  const { runId } = context
  const payload = context.payload as Payload

  const github = required(deps.github, 'read client')
  const { repo } = context
  const authorization = await import('./lib/head-authorization.ts')
  switch (command) {
    case 'evaluate': {
      const { evaluate } = await import('./lib/merge-gate.ts')
      const { toMerge, unreadable, staleReviewed } = await evaluate({
        github,
        repo,
        payload,
        core,
        policy: authorization.policyFromEnv(env),
      })
      core.setOutput('to_merge', JSON.stringify(toMerge))
      core.setOutput('unreadable', JSON.stringify(unreadable))
      if (staleReviewed?.length) core.setOutput('stale_reviewed', JSON.stringify(staleReviewed))
      break
    }
    case 'land': {
      const { land, landingFailure } = await import('./lib/merge-gate.ts')
      const { stale, stacked, unreadable } = await land({
        github,
        merger: required(deps.merger, 'merge client'),
        repo,
        core,
        policy: authorization.policyFromEnv(env),
        queue: parseJson(env.TO_MERGE || '[]', 'TO_MERGE') as Parameters<typeof land>[0]['queue'],
      })
      core.setOutput('unreadable', JSON.stringify(unreadable))
      const failure = landingFailure({ stale, stacked })
      if (failure) core.setFailed(failure)
      break
    }
    case 'deps-withdraw-failed': {
      const snapshot = parseJson(env.SNAPSHOT ?? '', 'SNAPSHOT') as Snapshot
      const withdrawal = await authorization.withdrawFailedDependabotPublication({
        github,
        writer: required(deps.writer, 'write client'),
        repo,
        policy: authorization.policyFromEnv(env),
        snapshot,
        runId,
      })
      if (!withdrawal)
        core.notice(
          `${repo.owner}/${repo.repo}#${snapshot.pullRequest}: failed Dependabot publication is not the current receipt for the captured scope; no withdrawal written.`,
        )
      break
    }
  }
}

function readEventPayload(path: string | undefined): unknown {
  if (!path) return {}
  try {
    return parseJson(readFileSync(path, 'utf8'), 'GITHUB_EVENT_PATH')
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
      throw error
    return {}
  }
}

function runnerContext(env: Env): Context {
  const payload = readEventPayload(env.GITHUB_EVENT_PATH)
  const hosted = env.GITHUB_ACTIONS === 'true'
  const eventName = hosted
    ? required(env.GITHUB_EVENT_NAME, 'GITHUB_EVENT_NAME')
    : (env.GITHUB_EVENT_NAME ?? '')
  const runId = Number(env.GITHUB_RUN_ID)
  if (hosted && !(Number.isSafeInteger(runId) && runId > 0))
    throw new Error('Invalid GITHUB_RUN_ID')
  if (hosted) required(env.GITHUB_REPOSITORY, 'GITHUB_REPOSITORY')
  return {
    payload,
    eventName,
    runId,
    sha: env.GITHUB_SHA,
    ref: env.GITHUB_REF,
    get repo() {
      if (env.GITHUB_REPOSITORY) {
        const [owner, repo, extra] = env.GITHUB_REPOSITORY.split('/')
        if (owner && repo && extra === undefined) return { owner, repo }
        throw new Error('Invalid GITHUB_REPOSITORY')
      }
      const repository = (payload as Payload)?.repository
      if (repository?.owner?.login && repository.name)
        return { owner: repository.owner.login, repo: repository.name }
      throw new Error('Missing repository context')
    },
  }
}

const escapeData = (text: string) =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

const SHORT_ESCAPES: Record<string, string> = { '\r': '\\r', '\n': '\\n', '\t': '\\t' }

/**
 * The one form of every text the gate writes to the step log. Text read from the GitHub API (check
 * names, error messages) passes through here: control, format, default-ignorable and line or
 * paragraph separator characters become escapes, so a message stays on its line and no invisible
 * character can join a marker, and `::` and `##[` are broken up, so no line of it reads as a
 * workflow command. Idempotent; backslashes are kept as written.
 */
export function logText(text: string): string {
  return text
    .replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
      (char) => SHORT_ESCAPES[char] ?? `\\u{${char.codePointAt(0)?.toString(16)}}`,
    )
    .replace(/:(?=:)/g, ':\\')
    .replace(/#(?=#\[)/g, '#\\')
}

function redact(env: Env, message: string): string {
  let redacted = message
  for (const token of [env.GITHUB_TOKEN, env.WRITE_TOKEN, env.MERGE_TOKEN]) {
    if (token) redacted = redacted.replaceAll(token, '***')
  }
  return redacted
}

/**
 * Forward stderr as one log text. Only its final line break stays: a child's own line breaks cannot
 * be told from breaks inside API text it prints, so a diagnostic never splits into forged lines.
 */
function writeLogStderr(env: Env, text: string) {
  const end = text.endsWith('\n') ? '\n' : ''
  process.stderr.write(`${logText(redact(env, text.slice(0, text.length - end.length)))}${end}`)
}

export function writeGateOutput(file: string, name: string, value: string) {
  if (!existsSync(file)) throw new Error(`Missing file at path: ${file}`)
  const delimiter = `ghadelimiter_${randomUUID()}`
  if (name.includes(delimiter) || value.includes(delimiter))
    throw new Error('GitHub output contains its delimiter')
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`)
}

export function runnerCore(env: Env, command: GateCommand | undefined): Core {
  const line = (message: string) => logText(redact(env, message))
  const annotate = (level: string, message: string, properties?: Annotation) => {
    const title = properties?.title
    const property = title
      ? ` title=${escapeData(line(title)).replaceAll(':', '%3A').replaceAll(',', '%2C')}`
      : ''
    process.stdout.write(`::${level}${property}::${escapeData(line(message))}\n`)
  }
  return {
    setOutput(name, value) {
      const file = env.GITHUB_OUTPUT
      if (command === 'deps-evaluate') {
        appendFileSync(required(file, 'GITHUB_OUTPUT'), `${name}=${value}\n`)
        return
      }
      writeGateOutput(required(file, 'GITHUB_OUTPUT'), name, value)
    },
    info: (message) => process.stdout.write(`${line(message)}\n`),
    notice: (message, properties) => annotate('notice', message, properties),
    warning: (message, properties) => annotate('warning', message, properties),
    error: (message, properties) => annotate('error', message, properties),
    setFailed(message) {
      process.exitCode = 1
      annotate('error', message)
    },
  }
}

async function main(command: GateCommand, env: Env, core: Core) {
  const deps: Dependencies = { env, core }
  if (command !== 'deps-evaluate') {
    const context = runnerContext(env)
    deps.context = context
    const noOp =
      command === 'preflight' && skipPreflight(context.eventName, context.payload as Payload)
    if (!noOp && command !== 'deps-config') {
      const { createGateReader, createGateWriter, createGateMerger } = await import(
        './lib/merge-gate-github.ts'
      )
      const options = { baseUrl: env.GITHUB_API_URL, orchestrationId: env.ACTIONS_ORCHESTRATION_ID }
      // Resolve clients only when the step first uses each role; no repository write token can supply reads.
      Object.defineProperties(deps, {
        github: {
          get: () => createGateReader(required(env.GITHUB_TOKEN, 'GITHUB_TOKEN'), options),
        },
        writer: { get: () => createGateWriter(required(env.WRITE_TOKEN, 'WRITE_TOKEN'), options) },
        merger: { get: () => createGateMerger(required(env.MERGE_TOKEN, 'MERGE_TOKEN'), options) },
      })
    }
  }
  const status = await dispatchGateCommand(command, deps)
  if (status) process.exitCode = status
}

if (import.meta.main) {
  const env = process.env
  const command = commands.find((command) => command === process.argv[2])
  const core = runnerCore(env, command)
  try {
    if (!command) throw new Error('Unknown merge gate command')
    await main(command, env, core)
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : 'Unknown failure'
    if (command === 'deps-evaluate') {
      writeLogStderr(env, `${detail}\n`)
      process.exitCode = 1
    } else {
      core.setFailed(`Unhandled error: ${detail}`)
    }
  }
}
