#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'
import { type GitHubPort, productHold } from './lib/merge-gate'
import { dispatchGateCommand, logText, runnerCore } from './merge-gate-cli'
import { assertGuardJournalIsolation, outputsFrom, runGuard } from './merge-gate-guard.test-support'
import externalReceipts from './merge-gate-omp-build.fixture.json'
import {
  depsWorkflow as DEPS_WORKFLOW,
  implementation,
  literalGateCommand,
  stepCore,
  temporaryDirectory,
  mergeWorkflow as WORKFLOW,
} from './merge-gate-test-harness'
import {
  assertMediaType,
  graphqlData,
  paginatePages,
  responseData,
  transportDecisionFailures,
} from './merge-gate-transport.test-support'
import {
  checkPinnedProxy,
  checkWireReplay,
  runLiteralWorkflow,
  wireServer,
} from './merge-gate-wire.test-support'

if (process.argv.length > 2) {
  console.error(`test-merge-gate: unknown arguments: ${process.argv.slice(2).join(' ')}`)
  process.exit(1)
}

type Queue = { number: number; sha: string; receipt: { id: number; body: string } }
type EventPayload = Parameters<typeof evaluate>[0]['payload']
type Check = {
  id?: number
  name: string
  status: string
  conclusion: string | null
  app?: { slug: string } | null
  check_suite?: { id: number }
}
type Workflow = {
  id: number
  path: string
  status: string
  conclusion: string | null
  run_attempt: number
  head_sha: string
  workflow_id?: number
  check_suite_id?: number
  event?: string
  head_branch?: string
  head_repository?: { id: number }
  pull_requests?: Array<{
    id: number
    number: number
    head: { ref: string; sha: string; repo: { id: number } }
    base: { ref: string; sha: string; repo: { id: number } }
  }>
}
type Job = { id?: number; name: string; status: string; conclusion: string | null }
type Pull = {
  number: number
  id: number
  state: string
  mergeable: boolean
  draft: boolean
  merged: boolean
  base: { ref: string; sha: string }
  head: { sha: string; ref: string; repo: { id: number; owner: { login: string } } }
  labels: Array<{ name: string }>
  user: { login: string; id: number }
  stack?: { number: number } | null
}

const HEAD = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const BASE_A = '1'.repeat(40)
const BASE_B = '2'.repeat(40)
const STALE_BASE = '3'.repeat(40)
const GATE = 'config/product/deploy-gate.json'
const MARKER = 'config/product/inheritance.json'
const CI = '.github/workflows/product-ci.yml'
const E2E = '.github/workflows/product-e2e.yml'
const repo = { owner: 'kit', repo: 'fixture' }
const policy = { repositoryId: 1, operatorIds: [10], appId: 20, botUserId: 21 }
type Comment = {
  id: number
  node_id: string
  body: string
  created_at: string
  user: { id: number; type: string }
  performed_via_github_app: { id: number } | null
}
const ROOT = join(import.meta.dirname, '../..')
const current = implementation(ROOT)
const active = current
const { PREFIX, render } = current.receipt
const { evaluate, land } = current.gate
const { captureAuthorization, readAuthorization, issueAuthorization, withdrawAuthorization } =
  current.authorization

const core = () => {
  const lines: string[] = []
  const notices: string[] = []
  const warnings: string[] = []
  return {
    lines,
    notices,
    warnings,
    info: (line: string) => {
      return lines.push(line)
    },
    notice: (line: string) => {
      lines.push(line)
      notices.push(line)
    },
    warning: (line: string) => {
      lines.push(line)
      warnings.push(line)
    },
    error: (line: string) => {
      lines.push(line)
    },
  }
}
const tree = (gate?: string[], marker = true) => ({
  ...(marker ? { [MARKER]: '{}' } : {}),
  ...(gate === undefined ? {} : { [GATE]: JSON.stringify({ workflows: gate }) }),
})
const run = (
  id: number,
  path = CI,
  status = 'completed',
  conclusion: string | null = 'success',
  attempt = 1,
  head_sha = HEAD,
): Workflow => ({
  id,
  path,
  status,
  conclusion: status === 'completed' ? conclusion : null,
  run_attempt: attempt,
  head_sha,
})
const job = (name = 'test', status = 'completed', conclusion: string | null = 'success'): Job => ({
  name,
  status,
  conclusion: status === 'completed' ? conclusion : null,
})
function strictNamespace<T extends object>(name: string, methods: T): T {
  return new Proxy(methods, {
    get(target, key, receiver) {
      if (typeof key === 'string' && !(key in target)) throw new Error(`unmodeled ${name}.${key}`)
      return Reflect.get(target, key, receiver)
    },
  })
}

class Fake {
  branches: Record<string, string>
  trees: Record<string, Record<string, string>>
  prs: Record<number, Pull>
  checks: Record<string, Check[]>
  statuses: Record<string, { total_count: number; state: string }>
  runs: Record<string, Workflow[]>
  jobs: Record<number, Record<number, Job[]>> = {}
  afterJobs?: () => void
  afterCheckRead?: () => Promise<void>
  switchAfterFirstBaseRead?: () => void
  beforeContent?: (ref: string, path: string) => Promise<void> | undefined
  baseReads = 0
  merges: Array<{ number: number; sha: string }> = []
  calls: string[] = []
  errors: Record<string, number | Error> = {}
  graphqlErrors?: Array<{ message: string }>
  mergeStatuses: Record<number, number> = {}
  commitAsObject = false
  baseEvents = 0
  baseEventType = 'BaseRefChangedEvent'
  reviewedHistory: string[] = []
  commitBodies: Record<string, unknown> = {}
  comments: Record<number, Comment[]> = {}
  edited = new Set<number>()
  nextComment = 1
  writerIdentity: 'operator' | 'machine' = 'operator'
  commentTime = '2026-01-01T00:00:00Z'
  addComment(number: number, body: string, identity = this.writerIdentity) {
    const id = this.nextComment++
    const comment: Comment = {
      id,
      node_id: `node${id}`,
      body,
      created_at: this.commentTime,
      user: identity === 'operator' ? { id: 10, type: 'User' } : { id: 21, type: 'Bot' },
      performed_via_github_app: identity === 'operator' ? null : { id: 20 },
    }
    this.comments[number] ??= []
    this.comments[number].push(comment)
    return comment
  }
  constructor(options: Partial<Fake> = {}) {
    this.branches = options.branches ?? { main: BASE_A }
    this.trees = options.trees ?? {
      [BASE_A]: tree(undefined, false),
      [HEAD]: tree(undefined, false),
    }
    this.prs = options.prs ?? { 7: this.pr(7, HEAD) }
    this.checks = options.checks ?? { [HEAD]: this.greenChecks() }
    this.statuses = options.statuses ?? { [HEAD]: { total_count: 0, state: 'success' } }
    this.runs = options.runs ?? { [HEAD]: [] }
    this.github.rest = strictNamespace('github.rest', {
      pulls: strictNamespace('github.rest.pulls', this.github.rest.pulls),
      checks: strictNamespace('github.rest.checks', this.github.rest.checks),
      repos: strictNamespace('github.rest.repos', this.github.rest.repos),
      issues: strictNamespace('github.rest.issues', this.github.rest.issues),
      actions: strictNamespace('github.rest.actions', this.github.rest.actions),
    })
    this.merger.rest = strictNamespace('App.rest', {
      pulls: strictNamespace('App.rest.pulls', this.merger.rest.pulls),
    })
  }
  pr(number: number, sha: string, baseSha = STALE_BASE) {
    const id = number + 1000
    this.addComment(
      number,
      render({
        version: 1,
        kind: 'grant',
        operationId: `fixture-${number}`,
        repositoryId: 1,
        pullRequestId: id,
        pullRequest: number,
        headSha: sha,
        baseRef: 'main',
        baseSha: this.branches.main,
        lane: 'reviewed',
        source: 'manual',
        previous: null,
        evidence: 'fixture review',
      }),
    )
    return {
      number,
      id,
      state: 'open',
      mergeable: true,
      draft: false,
      merged: false,
      base: { ref: 'main', sha: baseSha },
      head: {
        sha,
        ref: sha === HEAD ? 'feature' : 'other',
        repo: { id: 1, owner: { login: 'kit' } },
      },
      labels: [{ name: 'reviewed' }],
      user: { login: 'human', id: 10 },
    }
  }
  greenChecks() {
    return [
      { name: 'CI', status: 'completed', conclusion: 'success', app: null },
      { name: 'Secret scan', status: 'completed', conclusion: 'success', app: null },
    ]
  }
  resolve(ref: string) {
    return this.branches[ref.replace('refs/heads/', '')] ?? ref
  }
  fail(key: string) {
    const status = this.errors[key]
    if (status instanceof Error) throw status
    if (status !== undefined) throw Object.assign(new Error(key), { status })
  }
  assertRepo(params: { owner?: string; repo?: string }) {
    assert.equal(params.owner, repo.owner)
    assert.equal(params.repo, repo.repo)
  }

  page<T>(items: T[], page = 1, perPage = 30) {
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('invalid page')
    if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) {
      throw new Error('invalid page size')
    }
    const start = (page - 1) * perPage
    const end = start + perPage
    return {
      data: structuredClone(items.slice(start, end)),
      headers: {
        link:
          end < items.length ? `<https://api.github.com/items?page=${page + 1}>; rel="next"` : '',
      },
    }
  }

  github = {
    graphql: (async (query: string, { ids, number }: { ids?: string[]; number?: number }) => {
      if (/\bquery MergeGateReviewedHistory\b/.test(query)) {
        assert.ok(number)
        this.fail(`reviewed-history:${number}`)
        return reviewedHistory(this.prs[number], this.reviewedHistory)
      }
      if (number !== undefined) {
        this.fail(`timeline:${number}`)
        return graphqlData({
          errors: this.graphqlErrors,
          data: {
            nodes: [],
            repository: {
              pullRequest: {
                number,
                baseRefName: this.prs[number].base.ref,
                headRefName: this.prs[number].head.ref,
                headRefOid: this.prs[number].head.sha,
                headRepository: { databaseId: this.prs[number].head.repo.id },
                timelineItems: {
                  totalCount: 8,
                  nodes: this.baseEvents ? [{ __typename: this.baseEventType }] : [],
                  pageInfo: { hasNextPage: this.baseEvents > 1 },
                },
              },
            },
          },
        })
      }
      assert.ok(ids, 'missing fixture comment node IDs')
      return graphqlData({
        errors: this.graphqlErrors,
        data: {
          nodes: ids.map((id) => {
            for (const [number, comments] of Object.entries(this.comments)) {
              const comment = comments.find((entry) => entry.node_id === id)
              if (comment)
                return {
                  __typename: 'IssueComment',
                  id,
                  fullDatabaseId: String(comment.id),
                  lastEditedAt: this.edited.has(comment.id) ? '2026-01-01T00:00:00Z' : null,
                  repository: { fullDatabaseId: '1' },
                  pullRequest: {
                    fullDatabaseId: String(this.prs[Number(number)].id),
                    number: Number(number),
                  },
                }
            }
            return null
          }),
        },
      })
    }) as GitHubPort['graphql'],
    paginate: paginatePages,
    rest: {
      issues: {
        listComments: async ({
          issue_number,
          since = '',
          page = 1,
          per_page = 100,
        }: {
          issue_number: number
          since?: string
          page?: number
          per_page?: number
        }) => {
          this.fail(`comments:${issue_number}:${page}`)
          const items = (this.comments[issue_number] ?? []).filter(
            ({ created_at = '' }) => created_at >= since,
          )
          const result = this.page(items, page, per_page)
          return {
            data: result.data,
            headers: result.headers,
          }
        },
      },
      pulls: {
        list: async ({
          owner,
          repo: repoName,
          head,
          state,
          page,
          per_page,
        }: {
          owner: string
          repo: string
          head?: string
          state?: string
          page?: number
          per_page?: number
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.fail(`pulls.list:${page ?? 1}`)
          const pulls = Object.values(this.prs).filter(
            (pr) =>
              ((state ?? 'open') === 'all' || pr.state === (state ?? 'open')) &&
              (!head || `${pr.head.repo.owner.login}:${pr.head.ref}` === head),
          )
          return this.page(pulls, page, per_page)
        },
        get: async ({
          owner,
          repo: repoName,
          pull_number,
        }: {
          owner: string
          repo: string
          pull_number: number
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.calls.push(`pulls.get:${pull_number}`)
          this.fail(`pulls.get:${pull_number}`)
          return { data: structuredClone(this.prs[pull_number]) }
        },
      },
      checks: {
        listForRef: async ({
          owner,
          repo: repoName,
          ref,
          page,
          per_page,
        }: {
          owner: string
          repo: string
          ref: string
          page?: number
          per_page?: number
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.calls.push(`checks:${ref}`)
          this.fail(`checks:${ref}`)
          const items = this.checks[ref] ?? []
          const { data, headers } = this.page(items, page, per_page)
          await this.afterCheckRead?.()
          return { data: { total_count: items.length, check_runs: data }, headers }
        },
      },
      repos: {
        get: async () => ({ data: { id: 1 } }),
        getCommit: async ({
          owner,
          repo: repoName,
          ref,
          mediaType,
        }: {
          owner: string
          repo: string
          ref: string
          mediaType?: { format?: string }
        }) => {
          this.assertRepo({ owner, repo: repoName })
          assertMediaType('sha', mediaType)
          this.fail(`commit:${ref}`)
          const sha = this.resolve(ref)
          if (!(/^[a-f0-9]{40}$/i.test(sha) && this.trees[sha])) {
            throw Object.assign(new Error('unknown ref'), { status: 422 })
          }
          this.calls.push(`commit:${ref}:${sha}`)
          return { data: this.commitBodies[ref] ?? (this.commitAsObject ? { sha } : sha) }
        },
        getContent: async ({
          owner,
          repo: repoName,
          ref = 'refs/heads/main',
          path,
          mediaType,
        }: {
          owner: string
          repo: string
          ref?: string
          path: string
          mediaType?: { format?: string }
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.fail(`content:${ref}`)
          const sha = this.resolve(ref)
          this.calls.push(`content:${ref}:${path}:${sha}`)
          if (ref === 'refs/heads/main' && ++this.baseReads === 1) this.switchAfterFirstBaseRead?.()
          const value = this.trees[sha]?.[path]
          const barrier = this.beforeContent?.(ref, path)
          if (barrier !== undefined) await barrier
          if (value === undefined) throw Object.assign(new Error('missing'), { status: 404 })
          assertMediaType('raw', mediaType)
          return { data: responseData('text/plain', value) }
        },
        getCombinedStatusForRef: async ({
          owner,
          repo: repoName,
          ref,
        }: {
          owner: string
          repo: string
          ref: string
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.fail(`status:${ref}`)
          return { data: structuredClone(this.statuses[ref]) }
        },
      },
      actions: {
        listWorkflowRunsForRepo: async ({
          owner,
          repo: repoName,
          head_sha,
          page,
          per_page,
        }: {
          owner: string
          repo: string
          head_sha: string
          page?: number
          per_page?: number
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.fail(`runs:${head_sha}`)
          const items = this.runs[head_sha] ?? []
          const { data, headers } = this.page(items, page, per_page)
          return { data: { total_count: items.length, workflow_runs: data }, headers }
        },
        listJobsForWorkflowRunAttempt: async ({
          owner,
          repo: repoName,
          run_id,
          attempt_number,
          page,
          per_page,
        }: {
          owner: string
          repo: string
          run_id: number
          attempt_number: number
          page?: number
          per_page?: number
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.fail(`jobs:${run_id}`)
          const jobs = this.jobs[run_id]?.[attempt_number]
          if (!jobs) throw Object.assign(new Error('unknown attempt'), { status: 404 })
          const { data, headers } = this.page(jobs, page, per_page)
          this.afterJobs?.()
          return { data: { total_count: jobs.length, jobs: data }, headers }
        },
        getWorkflowRun: async ({
          owner,
          repo: repoName,
          run_id,
        }: {
          owner: string
          repo: string
          run_id: number
        }) => {
          this.assertRepo({ owner, repo: repoName })
          this.fail(`run:${run_id}`)
          const value = Object.values(this.runs)
            .flat()
            .find((item) => item.id === run_id)
          if (!value) throw Object.assign(new Error('unknown run'), { status: 404 })
          return { data: structuredClone(value) }
        },
      },
    },
  }
  writer = {
    rest: {
      issues: {
        createComment: async ({ issue_number, body }: { issue_number: number; body: string }) => {
          this.fail(`write:${issue_number}`)
          return { data: this.addComment(issue_number, body) }
        },
        removeLabel: async ({ issue_number, name }: { issue_number: number; name: string }) => {
          this.fail(`remove-label:${issue_number}`)
          this.prs[issue_number].labels = this.prs[issue_number].labels.filter(
            (label) => label.name !== name,
          )
        },
        addLabels: async ({ issue_number, labels }: { issue_number: number; labels: string[] }) => {
          this.fail(`add-labels:${issue_number}`)
          this.prs[issue_number].labels.push(...labels.map((name) => ({ name })))
          return { data: structuredClone(this.prs[issue_number].labels) }
        },
        deleteComment: async ({ comment_id }: { comment_id: number }) => {
          const comments = Object.values(this.comments).find((entries) =>
            entries.some(({ id }) => id === comment_id),
          )
          assert.ok(comments, 'unknown report comment')
          comments.splice(
            comments.findIndex(({ id }) => id === comment_id),
            1,
          )
        },
        updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
          const comment = Object.values(this.comments)
            .flat()
            .find(({ id }) => id === comment_id)
          assert.ok(comment, 'unknown report comment')
          comment.body = body
          this.edited.add(comment_id)
          return { data: structuredClone(comment) }
        },
      },
    },
  }
  merger = {
    rest: {
      pulls: {
        merge: async ({
          owner,
          repo: repoName,
          pull_number,
          sha,
          merge_method = 'merge',
        }: {
          owner: string
          repo: string
          pull_number: number
          sha: string
          merge_method?: string
        }) => {
          this.assertRepo({ owner, repo: repoName })
          if (merge_method !== 'merge') throw new Error('non-merge method')
          this.fail(`merge:${pull_number}`)
          const status = this.mergeStatuses[pull_number]
          if (status !== undefined) throw Object.assign(new Error('merge failed'), { status })
          if (this.prs[pull_number].head.sha !== sha)
            throw Object.assign(new Error('moved'), { status: 409 })
          this.merges.push({ number: pull_number, sha })
          const prior = this.branches.main
          const next = (this.merges.length + 7).toString(16).padStart(40, '0')
          this.trees[next] = { ...this.trees[prior], ...this.trees[sha] }
          this.branches.main = next
        },
      },
    },
  }
}
const evaluateFake = (fake: Fake) =>
  evaluate({ github: fake.github, repo, payload: { inputs: { pr: '7' } }, core: core(), policy })
const landFake = (
  fake: Fake,
  queue: Array<{ number: number; sha?: string; receipt?: { id: number; body: string } }>,
) => land({ github: fake.github, merger: fake.merger, repo, queue, core: core(), policy })

// Two reviewed, green PRs (7 on HEAD, 8 on OTHER). `declared` makes every tree a Product tree.
const pair = (declared?: string[]) => {
  const marker = declared !== undefined
  const fake = new Fake({
    trees: {
      [BASE_A]: tree(declared, marker),
      [HEAD]: tree(declared, marker),
      [OTHER]: tree(declared, marker),
    },
    prs: {},
    checks: {},
    statuses: {
      [HEAD]: { total_count: 0, state: 'success' },
      [OTHER]: { total_count: 0, state: 'success' },
    },
    runs: { [HEAD]: [], [OTHER]: [] },
  })
  fake.prs[7] = fake.pr(7, HEAD)
  fake.prs[8] = fake.pr(8, OTHER)
  fake.checks[HEAD] = fake.greenChecks()
  fake.checks[OTHER] = fake.greenChecks()
  return fake
}

type Step = {
  id?: string
  name?: string
  run?: string
  with?: Record<string, string | number | boolean | undefined> & {
    script?: string
    ref?: string
    retries?: number | string
    'github-token'?: string
    'sparse-checkout'?: string
  }
}
const shippedSteps = () => workflowJobs(WORKFLOW)['merge-on-green'].steps

function stepSource(step: Step | undefined) {
  return step?.run && literalGateCommand(step.run) ? step.run : undefined
}

function workflowScript(source: string, role: 'writer' | 'merger' = 'writer') {
  const literal = literalGateCommand(source)
  assert.ok(literal, 'expected literal Bun gate command')
  type Inputs = Parameters<typeof dispatchGateCommand>[1]
  return async (
    github: unknown,
    context: unknown,
    commands: { failures?: string[] },
    getOctokit?: (token: unknown) => unknown,
    workflowContext: ExprContext = { vars: VALID_POLICY },
  ) => {
    const { file, job, step, definition, bindings } = shippedScriptBinding(source)
    assert.equal(fixtureCredential(file, job, step, 'read'), readerCredential)
    if (bindings[role] !== undefined)
      assert.equal(
        bindings[role],
        'steps.app.outputs.token',
        `${job}/${step}: ${role} credential source`,
      )
    const env = workflowEnv(file, workflowJobs(file)[job], definition, workflowContext)
    assert.equal(
      await dispatchGateCommand(literal.command, {
        context: context as Inputs['context'],
        env,
        core: commands as Inputs['core'],
        github: github as Inputs['github'],
        get writer() {
          return role === 'writer' && getOctokit
            ? (getOctokit(env.WRITE_TOKEN) as Inputs['writer'])
            : undefined
        },
        get merger() {
          return role === 'merger' && getOctokit
            ? (getOctokit(env.MERGE_TOKEN) as Inputs['merger'])
            : undefined
        },
      }),
      0,
    )
  }
}

async function runEvaluateWrapper(fake: Fake, outputFile: string) {
  const step = shippedSteps().find(({ id }) => id === 'evaluate')
  assert.ok(step)
  const source = stepSource(step)
  assert.ok(source)
  const { job, context } = mergeDispatchContext()
  assert.equal(guardOpen(job.if, context), true)
  assert.equal(guardOpen(step.if, context), true)
  assertTrustedCheckout(job, context, BASE_A)
  const commands = { ...core(), ...stepCore(outputFile) }
  await workflowScript(source)(
    fake.github,
    { repo, payload: { inputs: { pr: '7' } } },
    commands,
    undefined,
    context,
  )
  return outputsFrom(outputFile)
}

async function runMergeWrapper(
  fake: Fake,
  queue: Queue[] | Record<string, string>,
  outputFile?: string,
) {
  const step = shippedSteps().find((step) => step.id === 'merge')
  const source = stepSource(step)
  assert.ok(step && source)
  const appCredential = 'fixture-app-merger'
  const { job, context: dispatch } = mergeDispatchContext()
  const context = {
    ...dispatch,
    steps: {
      evaluate: { outputs: Array.isArray(queue) ? { to_merge: JSON.stringify(queue) } : queue },
      app: { outcome: 'success', outputs: { token: appCredential } },
    },
    secrets: { GITHUB_TOKEN: readerCredential },
  }
  assert.equal(guardOpen(job.if, context), true)
  assert.ok(
    step.if && guardOpen(step.if, context),
    'Merge must run with the App token and a nonempty queue',
  )
  const commands = { ...core(), ...stepCore(outputFile) }
  await workflowScript(source, 'merger')(
    fake.github,
    { repo, payload: {} },
    commands,
    (credential) => {
      assert.equal(credential, appCredential, 'Merge step must use the App credential')
      return fake.merger
    },
    context,
  )
  return commands
}

function runFinalStep(evaluateUnreadable: string[], mergeUnreadable: string | undefined) {
  const step = shippedSteps().find((step) => step.name === 'Fail on unreadable merge gate')
  assert.ok(step?.run)
  const steps = {
    evaluate: { outputs: { unreadable: JSON.stringify(evaluateUnreadable) } },
    merge: { outputs: { unreadable: mergeUnreadable ?? '' } },
  }
  const result = Bun.spawnSync(['bash', '-e', '-c', step.run], { env: stepEnv(step, { steps }) })
  return result
}

function runSummary(
  steps: ExprContext,
  appEnabled: boolean,
  cancelled = false,
  priorFailed = false,
) {
  const step = shippedSteps().find(({ name }) => name === 'Summary')
  assert.ok(step?.run && step.if, 'missing always() merge summary')
  assert.equal(workflowValue(step.if, { steps }, cancelled, true, priorFailed), 'true')
  const job = workflowJobs(WORKFLOW)['merge-on-green']
  const context = completionContext({ ...VALID_POLICY, CI_APP_ID: appEnabled ? '12345' : '' })
  const directory = temporaryDirectory('kit-merge-summary-')
  try {
    const summaryFile = join(directory.path, 'summary')
    const result = Bun.spawnSync(['bash', '-e', '-c', step.run], {
      env: {
        ...workflowEnv(WORKFLOW, job, step, { ...context, steps }),
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    })
    assert.equal(result.exitCode, 0, result.stderr.toString())
    const summary = readFileSync(summaryFile, 'utf8')
    return summary
  } finally {
    directory.dispose()
  }
}

const cases: Array<[string, () => Promise<void>]> = []
const test = (name: string, run: () => Promise<void>) => cases.push([name, run])
const candidateCases: typeof cases = []
const candidateTest = (name: string, run: () => Promise<void>) => candidateCases.push([name, run])

candidateTest('completion skips preflight; retained direct wakeups still require it', async () => {
  const jobs = workflowJobs(WORKFLOW)
  const gate = jobs['merge-on-green']
  const checkout = gate.steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  const checkoutRef = checkout?.with?.ref
  assert.ok(checkoutRef)
  const completed = completionContext()
  assert.equal(guardOpen(jobs.preflight.if, completed), false)
  assert.equal(guardOpen(gate.if, completed), true)
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'neutral', 'timed_out', null]) {
    const unsuccessful = {
      ...completed,
      github: {
        ...completed.github,
        event: {
          ...completed.github.event,
          workflow_run: { ...completed.github.event.workflow_run, conclusion },
        },
      },
    }
    assert.equal(guardOpen(gate.if, unsuccessful), false, String(conclusion))
  }
  assert.equal(guardOpen(gate.if, completed, true), false)
  const forkCompletion = {
    ...completed,
    github: {
      ...completed.github,
      event: {
        ...completed.github.event,
        repository: { id: '1', default_branch: 'main' },
        workflow_run: {
          conclusion: 'success',
          event: 'pull_request',
          head_repository: { id: '2', full_name: 'fork/fixture' },
          head_sha: BASE_A,
          pull_requests: [],
        },
      },
    },
  }
  assert.equal(guardOpen(gate.if, forkCompletion), true)
  assert.equal(workflowValue(checkoutRef, forkCompletion), 'refs/heads/main')
  for (const github of [
    { ...completed.github, ref: 'refs/tags/main' },
    { ...completed.github, ref: 'refs/heads/feature' },
  ]) {
    assert.equal(guardOpen(gate.if, { ...completed, github }), false)
  }

  for (const [event, action, ref, expected] of [
    ['workflow_dispatch', '', 'refs/heads/main', true],
    ['workflow_dispatch', '', 'refs/heads/feature', false],
    ['push', '', 'refs/heads/staging', true],
    ['status', '', 'refs/heads/main', true],
    ['issue_comment', 'created', 'refs/heads/main', true],
  ] as const) {
    const github = {
      ...completed.github,
      event_name: event,
      ref,
      event: {
        action,
        issue: { pull_request: { url: 'pr' } },
        repository: { default_branch: 'main' },
      },
    }
    for (const [result, eligible, trusted_sha, approved] of [
      ['success', 'true', BASE_B, true],
      ['success', '', BASE_B, false],
      ['success', 'true', '', false],
      ['skipped', 'true', BASE_B, false],
      ['failure', 'true', BASE_B, false],
      ['cancelled', 'true', BASE_B, false],
    ] as const) {
      const context = {
        github,
        needs: { preflight: { result, outputs: { eligible, trusted_sha } } },
      }
      assert.equal(guardOpen(gate.if, context), expected && approved, `${event}/${result}`)
      assert.equal(guardOpen(jobs.preflight.if, context), expected, event)
      if (expected && approved) assert.equal(workflowValue(checkoutRef, context), BASE_B)
    }
  }
})

candidateTest(
  'same-repository PR completion wakes without association on the default branch only',
  async () => {
    const jobs = workflowJobs(WORKFLOW)
    const base = completionContext()
    const completion = (workflow_run: ExprContext) => ({
      ...base,
      github: {
        ...base.github,
        event: { ...base.github.event, workflow_run: { conclusion: 'success', ...workflow_run } },
      },
    })
    const same = { id: 1 }
    for (const [name, run, wakes] of [
      [
        'PR run',
        {
          event: 'pull_request',
          head_branch: 'feat',
          head_repository: same,
          pull_requests: [{ number: 7 }],
        },
        true,
      ],
      [
        'same-repository PR run without an association',
        {
          event: 'pull_request',
          head_branch: 'feature',
          head_repository: same,
          pull_requests: [],
        },
        true,
      ],
      [
        'dispatch on a PR branch',
        {
          event: 'workflow_dispatch',
          head_branch: 'feat',
          head_repository: same,
          pull_requests: [{ number: 7 }],
        },
        true,
      ],
      [
        'dispatch on a tag at a PR head, which GitHub does not associate',
        {
          event: 'workflow_dispatch',
          head_branch: 'v1.2.3',
          head_repository: same,
          pull_requests: [],
        },
        true,
      ],
      [
        'push run listing only a PR of another repository',
        {
          event: 'push',
          head_branch: 'main',
          head_repository: same,
          pull_requests: [{ number: 3, base: { repo: { id: 2 } } }],
        },
        true,
      ],
      [
        'push run on a branch with an open PR, such as staging promotion',
        {
          event: 'push',
          head_branch: 'staging',
          head_repository: same,
          pull_requests: [{ number: 9 }],
        },
        true,
      ],
      [
        'fork PR run, which GitHub never associates',
        {
          event: 'pull_request',
          head_branch: 'feat',
          head_repository: { id: 2 },
          pull_requests: [],
        },
        true,
      ],
      [
        'run without a head repository',
        { event: 'pull_request', head_branch: 'feat', head_repository: null, pull_requests: [] },
        true,
      ],
      [
        'run without an association list',
        { event: 'push', head_branch: 'main', head_repository: same },
        true,
      ],
      [
        'push run on the default branch',
        { event: 'push', head_branch: 'main', head_repository: same, pull_requests: [] },
        false,
      ],
      [
        'completion-triggered run such as Deploy gate',
        { event: 'workflow_run', head_branch: 'main', head_repository: same, pull_requests: [] },
        false,
      ],
      [
        'scheduled run on the default branch',
        { event: 'schedule', head_branch: 'main', head_repository: same, pull_requests: [] },
        false,
      ],
      [
        'Dependabot version update run, whose event is dynamic',
        { event: 'dynamic', head_branch: 'main', head_repository: same, pull_requests: [] },
        false,
      ],
    ] as Array<[string, ExprContext, boolean]>) {
      const context = completion(run)
      assert.equal(guardOpen(jobs['merge-on-green'].if, context), wakes, name)
      assert.equal(guardOpen(jobs.preflight.if, context), false, name)
      assert.equal(
        guardOpen(jobs['merge-on-green'].if, {
          ...context,
          github: { ...context.github, ref: 'refs/heads/feature' },
        }),
        false,
        `${name}: receiver must be on the default branch`,
      )
    }
  },
)

test('a bootstrap head declaration is judged by its own run and holds when that run is missing', async () => {
  const api = {
    resolveCommit: async (ref: string) => ref,
    readFiles: async (ref: string) =>
      ref === BASE_A
        ? [JSON.stringify({ workflows: [CI] }), null]
        : [JSON.stringify({ workflows: [E2E] }), JSON.stringify({ workflows: [E2E] })],
    listWorkflowRuns: async () => [run(1, CI), run(2, E2E)],
    listJobs: async () => [job()],
    getWorkflowRun: async (id: number) => (id === 1 ? run(1, CI) : run(2, E2E)),
  }
  assert.deepEqual(await productHold(api, { base: BASE_A, head: HEAD }), [])
  assert.match(
    (
      await productHold({ ...api, listWorkflowRuns: async () => [] }, { base: BASE_A, head: HEAD })
    )[0],
    /missing/,
  )
})

test('missing, skipped, failed, pending, empty, attempt-changed and post-read Product evidence holds', async () => {
  for (const [name, runs, jobs, mutate] of [
    ['missing', [], [], undefined],
    ['skipped', [run(1, CI, 'completed', 'skipped')], [], undefined],
    ['failed', [run(1, CI, 'completed', 'failure')], [], undefined],
    ['queued', [run(1, CI, 'queued')], [], undefined],
    ['empty', [run(1)], [], undefined],
    ['job pending', [run(1)], [job('x', 'in_progress')], undefined],
    ['attempt changed', [run(1)], [job()], () => run(1, CI, 'completed', 'success', 2)],
  ] as Array<[string, Workflow[], Job[], (() => Workflow) | undefined]>) {
    const api = {
      resolveCommit: async (x: string) => x,
      readFiles: async () => ['{}', JSON.stringify({ workflows: [CI] })],
      listWorkflowRuns: async () => runs,
      listJobs: async () => jobs,
      getWorkflowRun: async () => mutate?.() ?? runs[0] ?? assert.fail('unknown run'),
    }
    assert.ok((await productHold(api, { base: BASE_A, head: HEAD })).length, name)
  }
})

test('coherent immutable base reads hold both mixed A/B schedules and ignore stale PR base.sha', async () => {
  for (const [first, second] of [
    [BASE_A, BASE_B],
    [BASE_B, BASE_A],
  ]) {
    const fake = new Fake({
      branches: { main: first },
      trees: {
        [BASE_A]: tree([CI], false),
        [BASE_B]: tree(undefined, true),
        [STALE_BASE]: tree(),
        [HEAD]: tree(undefined, false),
      },
    })
    fake.switchAfterFirstBaseRead = () => {
      fake.branches.main = second
    }
    assert.deepEqual((await evaluateFake(fake)).toMerge, [])
    assert.ok(fake.calls.some((call) => call === `commit:refs/heads/main:${first}`))
    assert.ok(!fake.calls.some((call) => call.includes(STALE_BASE)))
  }
})

test('coherent green Product control merges and malformed resolved SHA is unreadable', async () => {
  const green = new Fake({
    trees: { [BASE_A]: tree([CI]), [HEAD]: tree([CI]) },
    runs: { [HEAD]: [run(1)] },
  })
  green.jobs[1] = { 1: [job()] }
  const selected = await evaluateFake(green)
  await landFake(green, selected.toMerge)
  assert.deepEqual(green.merges, [{ number: 7, sha: HEAD }])
  const malformed = new Fake()
  malformed.commitBodies['refs/heads/main'] = { sha: 'not-a-sha' }
  const refused = await evaluateFake(malformed)
  assert.deepEqual(refused.toMerge, [])
  assert.equal(refused.unreadable.length, 1)
})

test('final complete verdict blocks current red checks, in-progress rerun and failed combined status', async () => {
  for (const change of [
    (f: Fake) => {
      f.checks[HEAD][0].conclusion = 'failure'
    },
    (f: Fake) => {
      f.checks[HEAD][0].status = 'in_progress'
      f.checks[HEAD][0].conclusion = null
    },
    (f: Fake) => {
      f.statuses[HEAD] = { total_count: 1, state: 'failure' }
    },
  ]) {
    const fake = new Fake()
    const selected = await evaluateFake(fake)
    change(fake)
    const landed = await landFake(fake, selected.toMerge)
    assert.equal(fake.merges.length, 0)
    assert.deepEqual(landed.unreadable, [])
  }
})

test('losing a label does not revoke an authorized candidate', async () => {
  const fake = new Fake({
    trees: {
      [BASE_A]: tree(undefined, false),
      [HEAD]: tree(undefined, false),
      [OTHER]: tree(undefined, false),
    },
    prs: {},
  })
  fake.prs[7] = fake.pr(7, HEAD)
  fake.prs[8] = fake.pr(8, OTHER)
  fake.checks[HEAD] = fake.greenChecks()
  fake.checks[OTHER] = fake.greenChecks()
  fake.statuses[OTHER] = { total_count: 0, state: 'success' }
  const selected = await evaluateFake(fake)
  fake.prs[7].labels = []
  await landFake(fake, selected.toMerge)
  assert.deepEqual(fake.merges, [
    { number: 7, sha: HEAD },
    { number: 8, sha: OTHER },
  ])
  assert.notEqual(fake.branches.main, BASE_A)
})

test('the second sequential candidate re-resolves the immutable base after the first merge', async () => {
  const fake = new Fake({
    trees: {
      [BASE_A]: tree(undefined, false),
      [HEAD]: tree([CI]),
      [OTHER]: tree(undefined, false),
    },
    prs: {},
    checks: { [HEAD]: [], [OTHER]: [] },
    statuses: {
      [HEAD]: { total_count: 0, state: 'success' },
      [OTHER]: { total_count: 0, state: 'success' },
    },
    runs: { [HEAD]: [run(1)], [OTHER]: [] },
  })
  fake.jobs[1] = { 1: [job()] }
  fake.prs[7] = fake.pr(7, HEAD)
  fake.prs[8] = fake.pr(8, OTHER)
  fake.checks[HEAD] = fake.greenChecks()
  fake.checks[OTHER] = fake.greenChecks()
  const selected = await evaluateFake(fake)
  await landFake(fake, selected.toMerge)
  assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
  assert.notEqual(fake.branches.main, BASE_A)
})

test('Kit trees use no Product Actions calls; removed and invalid declarations hold with no write', async () => {
  let actions = 0
  const kit = {
    resolveCommit: async (ref: string) => ref,
    readFiles: async () => [null, null],
    listWorkflowRuns: async () => {
      actions++
      return []
    },
    listJobs: async () => {
      actions++
      return []
    },
    getWorkflowRun: async () => {
      actions++
      return run(1)
    },
  }
  assert.deepEqual(await productHold(kit, { base: BASE_A, head: HEAD }), [])
  assert.equal(actions, 0)

  for (const headTree of [tree(undefined, false), { [MARKER]: '{}', [GATE]: '{' }]) {
    const fake = new Fake({
      trees: { [BASE_A]: tree([CI]), [HEAD]: headTree },
      statuses: { [HEAD]: { total_count: 0, state: 'success' } },
    })
    fake.checks[HEAD] = fake.greenChecks()
    const selected = await evaluateFake(fake)
    await landFake(fake, selected.toMerge)
    assert.deepEqual(selected.toMerge, [])
    assert.deepEqual(fake.merges, [])
  }
})

test('a head moved after evaluation is refused as stale and never merged unassessed', async () => {
  const fake = new Fake()
  const selected = await evaluateFake(fake)
  fake.prs[7].head.sha = OTHER
  fake.trees[OTHER] = tree()
  fake.checks[OTHER] = fake.greenChecks()
  fake.statuses[OTHER] = { total_count: 0, state: 'success' }
  const landed = await landFake(fake, selected.toMerge)
  assert.equal(landed.stale.length, 1)
  assert.equal(fake.merges.length, 0)
})

test('latest Product run, exact rerun jobs, every job, and post-job reread all fail closed', async () => {
  const declaration = JSON.stringify({ workflows: [CI] })
  for (const [runs, jobs, current, expected] of [
    [[], [], undefined, 'missing'],
    [[run(2, CI, 'completed', 'failure'), run(1)], [], undefined, 'failure'],
    [[run(1, CI, 'completed', 'skipped')], [], undefined, 'skipped'],
    [[run(1, CI, 'in_progress')], [], undefined, 'in_progress'],
    [[run(1)], [], undefined, 'no jobs'],
    [[run(1)], [job('build', 'skipped')], undefined, 'build=skipped'],
    [[run(1)], [job('build')], run(1, CI, 'completed', 'success', 2), 'attempt changed'],
  ] as Array<[Workflow[], Job[], Workflow | undefined, string]>) {
    const api = {
      resolveCommit: async (ref: string) => ref,
      readFiles: async () => ['{}', declaration],
      listWorkflowRuns: async () => runs,
      listJobs: async () => jobs,
      getWorkflowRun: async () => current ?? runs[0] ?? assert.fail('unknown run'),
    }
    assert.match(
      (await productHold(api, { base: BASE_A, head: HEAD }))[0] ?? '',
      new RegExp(expected),
    )
  }
})

test('base and head declaration union retains removals, admits bootstrap, and requires additions', async () => {
  const declaration = (workflows: string[]) => JSON.stringify({ workflows })
  const api = (base: string | null, head: string | null, runs: Workflow[]) => ({
    resolveCommit: async (ref: string) => ref,
    readFiles: async (ref: string) => (ref === BASE_A ? ['{}', base] : ['{}', head]),
    listWorkflowRuns: async () => runs,
    listJobs: async () => [job()],
    getWorkflowRun: async (id: number) =>
      runs.find((candidate) => candidate.id === id) ?? assert.fail('unknown run'),
  })
  assert.match(
    (
      await productHold(api(declaration([CI]), declaration([]), []), { base: BASE_A, head: HEAD })
    )[0] ?? '',
    /product-ci\.yml=missing/,
  )
  assert.deepEqual(
    await productHold(api(null, declaration([CI]), [run(1)]), { base: BASE_A, head: HEAD }),
    [],
  )
  assert.match(
    (
      await productHold(
        api(declaration([CI]), declaration([CI, E2E]), [
          run(1),
          run(2, E2E, 'completed', 'failure'),
        ]),
        { base: BASE_A, head: HEAD },
      )
    )[0] ?? '',
    /product-e2e\.yml=failure/,
  )
})

test('selected Product evidence is bound to the assessed head, workflow path, and post-job run identity', async () => {
  const declaration = JSON.stringify({ workflows: [CI] })
  for (const current of [run(1, CI, 'completed', 'success', 1, OTHER), run(1, E2E), run(2, CI)]) {
    const api = {
      resolveCommit: async (ref: string) => ref,
      readFiles: async () => ['{}', declaration],
      listWorkflowRuns: async () => [run(1)],
      listJobs: async () => [job()],
      getWorkflowRun: async () => current,
    }
    assert.match((await productHold(api, { base: BASE_A, head: HEAD }))[0] ?? '', /run changed/)
  }
  const wrongHead = {
    resolveCommit: async (ref: string) => ref,
    readFiles: async () => ['{}', declaration],
    listWorkflowRuns: async () => [run(1, CI, 'completed', 'success', 1, OTHER)],
    listJobs: async () => [job()],
    getWorkflowRun: async () => run(1),
  }
  assert.match((await productHold(wrongHead, { base: BASE_A, head: HEAD }))[0] ?? '', /wrong head/)
})
test('strict API fixture aggregates paginated workflow runs and exact-attempt jobs before judging', async () => {
  const fake = new Fake({ trees: { [BASE_A]: tree([CI]), [HEAD]: tree([CI]) } })
  fake.runs[HEAD] = Array.from({ length: 100 }, (_, id) => run(id + 1, E2E))
  fake.runs[HEAD].push(run(101, CI, 'completed', 'failure'))
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  fake.runs[HEAD][100] = run(101, CI)
  fake.jobs[101] = {
    1: [...Array.from({ length: 100 }, (_, id) => job(`shard-${id}`)), job('last', 'skipped')],
  }
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
})
test('the shipped Evaluate wrapper executes against the strict fake and returns its behavioral queue', async () => {
  const source = stepSource(shippedSteps().find((step) => step.id === 'evaluate'))
  assert.ok(source)
  const fake = new Fake()
  const commands = { ...core(), ...stepCore() }
  await workflowScript(source)(
    fake.github,
    { repo, payload: { inputs: { pr: '7' } } },
    commands,
    undefined,
    mergeDispatchContext().context,
  )
  const { outputs } = commands
  const queue = JSON.parse(outputs.to_merge ?? '[]') as Queue[]
  assert.equal(queue.length, 1)
  assert.equal(queue[0].number, 7)
  assert.equal(queue[0].sha, HEAD)
  assert.equal(queue[0].receipt.id, fake.comments[7][0].id)
  assert.equal(queue[0].receipt.body, fake.comments[7][0].body)
  assert.deepEqual(JSON.parse(outputs.unreadable ?? '[]'), [])
})
test('the shipped Merge wrapper executes a fresh complete verdict and uses only the supplied merger', async () => {
  const fake = new Fake()
  const { outputs } = await runMergeWrapper(fake, (await evaluateFake(fake)).toMerge)
  assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
  assert.deepEqual(JSON.parse(outputs.unreadable ?? '[]'), [])
})
test('strict fixture keeps unreadable candidate failures isolated and preserves event fallback', async () => {
  for (const key of [
    'pulls.get:7',
    `checks:${HEAD}`,
    `status:${HEAD}`,
    `commit:${HEAD}`,
    `content:${HEAD}`,
  ]) {
    const fake = new Fake({
      trees: {
        [BASE_A]: tree(undefined, false),
        [HEAD]: tree(undefined, false),
        [OTHER]: tree(undefined, false),
      },
      prs: {},
      checks: { [HEAD]: [], [OTHER]: [] },
      statuses: {
        [HEAD]: { total_count: 0, state: 'success' },
        [OTHER]: { total_count: 0, state: 'success' },
      },
      runs: { [HEAD]: [], [OTHER]: [] },
    })
    fake.prs[7] = fake.pr(7, HEAD)
    fake.prs[8] = fake.pr(8, OTHER)
    fake.checks[HEAD] = fake.greenChecks()
    fake.checks[OTHER] = fake.greenChecks()
    fake.errors[key] = 502
    const result = await evaluateFake(fake)
    assert.deepEqual(
      result.toMerge.map(({ number, sha }) => ({ number, sha })),
      [{ number: 8, sha: OTHER }],
      key,
    )
    assert.equal(result.unreadable.length, 1, key)
  }
  const fallback = new Fake()
  fallback.errors['pulls.list:1'] = 502
  assert.deepEqual(
    (await evaluateFake(fallback)).toMerge.map(({ number, sha }) => ({ number, sha })),
    [{ number: 7, sha: HEAD }],
  )
})

test('the shipped final step goes red for a real unreadable Evaluate output', async () => {
  const fake = pair()
  fake.errors['pulls.get:7'] = 502
  const selected = await evaluateFake(fake)
  assert.deepEqual(
    selected.toMerge.map(({ number, sha }) => ({ number, sha })),
    [{ number: 8, sha: OTHER }],
  )
  assert.equal(selected.unreadable.length, 1)
  assert.equal(runFinalStep(selected.unreadable, '[]').exitCode, 1)
})
test('a non-409 App merge error is unreadable for that candidate, the next merges, and the shipped final step goes red', async () => {
  const clean = pair()
  const cleanSelected = await evaluateFake(clean)
  const cleanRun = await runMergeWrapper(clean, cleanSelected.toMerge)
  assert.equal(clean.merges.length, 2)
  assert.deepEqual(JSON.parse(cleanRun.outputs.unreadable ?? '[]'), [])

  const fake = pair()
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 2)
  fake.mergeStatuses[7] = 403
  const { outputs, failures } = await runMergeWrapper(fake, selected.toMerge)
  assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
  const unreadable = JSON.parse(outputs.unreadable ?? '[]') as string[]
  assert.equal(unreadable.length, 1)
  assert.deepEqual(failures, [])
  const final = runFinalStep(selected.unreadable, outputs.unreadable)
  assert.equal(final.exitCode, 1)
  assert.ok(final.stdout.toString().includes(unreadable[0]))
})
test('fresh landing read errors hold one queued candidate, merge the next, and leave unreadable evidence', async () => {
  for (const key of [
    'pulls.get:7',
    `checks:${HEAD}`,
    `status:${HEAD}`,
    `commit:${HEAD}`,
    `content:${HEAD}`,
  ]) {
    const fake = new Fake({
      trees: {
        [BASE_A]: tree(undefined, false),
        [HEAD]: tree(undefined, false),
        [OTHER]: tree(undefined, false),
      },
      prs: {},
      checks: { [HEAD]: [], [OTHER]: [] },
      statuses: {
        [HEAD]: { total_count: 0, state: 'success' },
        [OTHER]: { total_count: 0, state: 'success' },
      },
      runs: { [HEAD]: [], [OTHER]: [] },
    })
    fake.prs[7] = fake.pr(7, HEAD)
    fake.prs[8] = fake.pr(8, OTHER)
    fake.checks[HEAD] = fake.greenChecks()
    fake.checks[OTHER] = fake.greenChecks()
    const selected = await evaluateFake(fake)
    fake.errors[key] = 502
    const landed = await landFake(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }], key)
    assert.equal(landed.unreadable.length, 1, key)
  }
})
test('a pinned merge 409 is stale evidence for that candidate and does not starve the next', async () => {
  const fake = new Fake({
    trees: {
      [BASE_A]: tree(undefined, false),
      [HEAD]: tree(undefined, false),
      [OTHER]: tree(undefined, false),
    },
    prs: {},
    checks: { [HEAD]: [], [OTHER]: [] },
    statuses: {
      [HEAD]: { total_count: 0, state: 'success' },
      [OTHER]: { total_count: 0, state: 'success' },
    },
    runs: { [HEAD]: [], [OTHER]: [] },
  })
  fake.prs[7] = fake.pr(7, HEAD)
  fake.prs[8] = fake.pr(8, OTHER)
  fake.checks[HEAD] = fake.greenChecks()
  fake.checks[OTHER] = fake.greenChecks()
  const selected = await evaluateFake(fake)
  const merge = fake.merger.rest.pulls.merge
  let first = true
  fake.merger.rest.pulls.merge = async (params: {
    owner: string
    repo: string
    pull_number: number
    sha: string
    merge_method?: string
  }) => {
    if (first) {
      first = false
      throw Object.assign(new Error('head moved'), { status: 409 })
    }
    return merge(params)
  }
  const landed = await landFake(fake, selected.toMerge)
  assert.equal(landed.stale.length, 1)
  assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
})
test('a granted PR in a GitHub stack is held with its stack number and unstack step, never merged or unreadable', async () => {
  for (const variant of ['stack on PR read', 'stack only on list', 'stack unreadable'] as const) {
    const fake = pair()
    const selected = await evaluateFake(fake)
    assert.equal(selected.toMerge.length, 2, variant)
    if (variant !== 'stack unreadable') fake.prs[7].stack = { number: 50 }
    const get = fake.github.rest.pulls.get
    const merge = fake.merger.rest.pulls.merge
    const merged: number[] = []
    if (variant !== 'stack on PR read') {
      fake.github.rest.pulls.get = async (params: Parameters<typeof get>[0]) => {
        const { data } = await get(params)
        delete data.stack
        return { data }
      }
    }
    fake.merger.rest.pulls.merge = async (params: Parameters<typeof merge>[0]) => {
      merged.push(params.pull_number)
      if (params.pull_number === 7)
        throw Object.assign(
          new Error(
            'Merging stacked PRs via this endpoint is not supported. Use the asynchronous merge endpoint instead.',
          ),
          { status: 403 },
        )
      return merge(params)
    }
    const { outputs, failures, warnings } = await runMergeWrapper(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }], variant)
    assert.deepEqual(merged, variant === 'stack on PR read' ? [8] : [7, 8], variant)
    assert.deepEqual(JSON.parse(outputs.unreadable ?? '[]'), [], variant)
    assert.deepEqual(selected.unreadable, [], variant)
    assert.equal(failures?.length, 1, variant)
    const [warning] = warnings.filter((line) => line.startsWith('PR #7: held, GitHub stack')) // qualified-refs:ignore
    assert.ok(warning, variant)
    assert.ok(failures?.[0].includes('PR #7'), variant) // qualified-refs:ignore
    if (variant === 'stack unreadable') {
      assert.ok(warning.includes('stack number unreadable'), variant)
      assert.ok(warning.includes('stacks?pull_request=7'), variant)
      assert.ok(warning.includes('gh stack unstack <stack-number>'), variant)
    } else {
      assert.ok(failures?.[0].includes('stack #50'), variant) // qualified-refs:ignore
      assert.ok(warning.includes('gh stack unstack 50'), variant)
    }
    assert.ok(warning.includes('re-dispatch Merge on Green on the default branch'), variant)
  }
})
test('a stacked PR whose head moved is still refused as stale before the stack hold', async () => {
  const fake = new Fake()
  const selected = await evaluateFake(fake)
  fake.prs[7].stack = { number: 50 }
  fake.prs[7].head.sha = OTHER
  fake.trees[OTHER] = tree()
  fake.checks[OTHER] = fake.greenChecks()
  fake.statuses[OTHER] = { total_count: 0, state: 'success' }
  const landed = await landFake(fake, selected.toMerge)
  assert.equal(landed.stale.length, 1)
  assert.deepEqual(landed.stacked, [])
  assert.equal(fake.merges.length, 0)
})
test('Product Actions run, exact-attempt job, and post-job reads remain candidate-isolated at landing', async () => {
  for (const [name, fault] of [
    [
      'run list',
      (fake: Fake) => {
        fake.errors[`runs:${HEAD}`] = 502
      },
    ],
    [
      'missing exact-attempt jobs',
      (fake: Fake) => {
        delete fake.jobs[1]
      },
    ],
    [
      'run missing after its jobs were read',
      (fake: Fake) => {
        fake.afterJobs = () => {
          fake.runs[HEAD] = fake.runs[HEAD].filter((candidate) => candidate.id !== 1)
        }
      },
    ],
  ] as Array<[string, (fake: Fake) => void]>) {
    const fake = pair([CI])
    fake.runs[HEAD] = [run(1)]
    fake.runs[OTHER] = [run(2, CI, 'completed', 'success', 1, OTHER)]
    fake.jobs[1] = { 1: [job()] }
    fake.jobs[2] = { 1: [job()] }
    const selected = await evaluateFake(fake)
    assert.equal(selected.toMerge.length, 2, name)
    fault(fake)
    const landed = await landFake(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }], name)
    assert.equal(landed.unreadable.length, 1, name)
  }
})
test('final eligibility rechecks Dependabot identity', async () => {
  const fake = new Fake()
  fake.comments[7] = []
  fake.prs[7].user = { login: 'dependabot[bot]', id: 49699333 }
  fake.writerIdentity = 'machine'
  const snapshot = await captureAuthorization({ github: fake.github, repo, prNumber: 7, policy })
  await issueAuthorization({
    github: fake.github,
    writer: fake.writer,
    repo,
    snapshot,
    policy,
    lane: 'dependabot',
    source: 'dependabot',
    evidence: 'guard',
    operationId: 'machine',
  })
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 1)
  fake.prs[7].user = { login: 'human', id: 10 }
  await landFake(fake, selected.toMerge)
  assert.deepEqual(fake.merges, [])
})
test('Product run outcomes and invalid or absent attempts hold before exact-attempt jobs are read', async () => {
  for (const [status, conclusion, attempt] of [
    ['completed', 'neutral', 1],
    ['completed', 'cancelled', 1],
    ['completed', 'timed_out', 1],
    ['in_progress', null, 1],
    ['completed', 'success', 'absent'],
    ['completed', 'success', Number.NaN],
    ['completed', 'success', 0],
    ['completed', 'success', -1],
    ['completed', 'success', 1.5],
  ] as Array<[string, string | null, number | 'absent']>) {
    let jobCalls = 0
    const selected = run(1, CI, status, conclusion, attempt === 'absent' ? 1 : attempt)
    if (attempt === 'absent') Reflect.deleteProperty(selected, 'run_attempt')
    assert.equal('run_attempt' in selected, attempt !== 'absent')
    const api = {
      resolveCommit: async (ref: string) => ref,
      readFiles: async () => ['{}', JSON.stringify({ workflows: [CI] })],
      listWorkflowRuns: async () => [selected],
      listJobs: async () => {
        jobCalls++
        return [job()]
      },
      getWorkflowRun: async () => selected,
    }
    assert.equal((await productHold(api, { base: BASE_A, head: HEAD })).length, 1)
    assert.equal(jobCalls, 0)
  }
})

test('attempt selection, latest-id order, two workflows, and page-two green Product evidence merge', async () => {
  for (const [attempt, first, second, expected] of [
    [2, 'failure', 'success', true],
    [2, 'success', 'skipped', false],
  ] as Array<[number, string, string, boolean]>) {
    const fake = new Fake({
      trees: { [BASE_A]: tree([CI]), [HEAD]: tree([CI]) },
      runs: { [HEAD]: [run(1, CI, 'completed', 'success', attempt)] },
    })
    fake.jobs[1] = { 1: [job('build', 'completed', first)], 2: [job('build', 'completed', second)] }
    assert.equal((await evaluateFake(fake)).toMerge.length === 1, expected)
  }
  for (const [runs, expected] of [
    [[run(2, CI, 'completed', 'failure'), run(1)], []],
    [[run(1), run(2, CI, 'completed', 'failure')], []],
    [[run(2), run(1, CI, 'completed', 'failure')], [{ number: 7, sha: HEAD }]],
    [[run(1, CI, 'completed', 'failure'), run(2)], [{ number: 7, sha: HEAD }]],
  ] as Array<[Workflow[], Array<{ number: number; sha: string }>]>) {
    const fake = new Fake({
      trees: { [BASE_A]: tree([CI]), [HEAD]: tree([CI]) },
      runs: { [HEAD]: runs },
    })
    fake.jobs[1] = { 1: [job()] }
    fake.jobs[2] = { 1: [job()] }
    assert.deepEqual(
      (await evaluateFake(fake)).toMerge.map(({ number, sha }) => ({ number, sha })),
      expected,
    )
  }
  const paged = new Fake({ trees: { [BASE_A]: tree([CI, E2E]), [HEAD]: tree([CI, E2E]) } })
  paged.runs[HEAD] = Array.from({ length: 100 }, (_, index) => run(index + 1, E2E))
  paged.runs[HEAD].push(run(101, CI), run(102, E2E))
  paged.jobs[101] = { 1: [job('ci')] }
  paged.jobs[102] = { 1: [job('e2e')] }
  assert.deepEqual(
    (await evaluateFake(paged)).toMerge.map(({ number, sha }) => ({ number, sha })),
    [{ number: 7, sha: HEAD }],
  )
  for (const [ciJob, e2eJob, expected] of [
    ['success', 'success', true],
    ['success', 'failure', false],
    ['failure', 'success', false],
  ] as Array<[string, string, boolean]>) {
    const both = new Fake({
      trees: { [BASE_A]: tree([CI, E2E]), [HEAD]: tree([CI, E2E]) },
      runs: { [HEAD]: [run(1, CI), run(2, E2E)] },
    })
    both.jobs[1] = { 1: [job('ci', 'completed', ciJob)] }
    both.jobs[2] = { 1: [job('e2e', 'completed', e2eJob)] }
    assert.equal((await evaluateFake(both)).toMerge.length === 1, expected, `${ciJob}/${e2eJob}`)
  }
})

test('retained event shapes prioritize their named PR and scan eligible page-two PRs exactly once', async () => {
  for (const [payload, expected] of [
    [{ inputs: { pr: '1000' } }, [1000, 7]],
    [{ pull_request: { number: 1000 } }, [1000, 7]],
    [{ workflow_run: { pull_requests: [{ number: 1000 }] } }, [1000, 7]],
    [{ inputs: { pr: '' } }, [7, 1000]],
  ] as Array<[EventPayload, number[]]>) {
    const fake = new Fake({
      trees: {
        [BASE_A]: tree(undefined, false),
        [HEAD]: tree(undefined, false),
        [OTHER]: tree(undefined, false),
      },
      prs: {},
      checks: { [HEAD]: [], [OTHER]: [] },
      statuses: {
        [HEAD]: { total_count: 0, state: 'success' },
        [OTHER]: { total_count: 0, state: 'success' },
      },
      runs: { [HEAD]: [], [OTHER]: [] },
    })
    fake.prs[7] = fake.pr(7, HEAD)
    for (let number = 100; number < 199; number++) {
      fake.prs[number] = { ...fake.pr(number, HEAD), labels: [] }
      fake.comments[number] = []
    }
    fake.prs[1000] = fake.pr(1000, OTHER)
    fake.checks[HEAD] = fake.greenChecks()
    fake.checks[OTHER] = fake.greenChecks()
    const result = await evaluate({ github: fake.github, repo, payload, core: core(), policy })
    const numbers = result.toMerge.map((entry) => entry.number)
    assert.deepEqual(numbers, expected)
    assert.equal(new Set(numbers).size, 2)
  }
})

test('canonical dispatch priorities lead once; absent and invalid strings scan every eligible PR', async () => {
  const fixture = () => {
    const fake = pair()
    delete fake.prs[7]
    fake.prs[1000] = fake.pr(1000, OTHER)
    return fake
  }
  const assess = async (payload: EventPayload) => {
    const fake = fixture()
    const reporter = core()
    const result = await evaluate({ github: fake.github, repo, payload, core: reporter, policy })
    return { fake, reporter, result }
  }

  const priority = await assess({ inputs: { pr: '1000' } })
  assert.deepEqual(
    priority.result.toMerge.map((candidate) => candidate.number),
    [1000, 8],
  )
  assert.deepEqual(priority.result.unreadable, [])
  assert.deepEqual(
    priority.fake.calls.filter((call) => call.startsWith('pulls.get:')),
    ['pulls.get:1000', 'pulls.get:1000', 'pulls.get:8', 'pulls.get:8'],
  )

  for (const payload of [{}, { inputs: { pr: '' } }]) {
    const ordinary = await assess(payload)
    assert.deepEqual(
      ordinary.result.toMerge.map((candidate) => candidate.number),
      [8, 1000],
    )
    assert.deepEqual(ordinary.result.unreadable, [])
  }

  for (const input of [
    '7x',
    '07',
    ' 7',
    '+7',
    '7e3',
    '0',
    '-7',
    '9007199254740992',
    'not-a-pr',
    '7\r\n::error::forged',
  ]) {
    const invalid = await assess({ inputs: { pr: input } })
    assert.deepEqual(
      invalid.result.toMerge.map((candidate) => candidate.number),
      [8, 1000],
      input,
    )
    assert.deepEqual(invalid.result.unreadable, [], input)
    assert.deepEqual(
      invalid.fake.calls.filter((call) => call.startsWith('pulls.get:')),
      ['pulls.get:8', 'pulls.get:8', 'pulls.get:1000', 'pulls.get:1000'],
      input,
    )
    const diagnostics = [...invalid.reporter.warnings, ...invalid.reporter.notices]
    assert.ok(
      diagnostics.some((line) => /invalid|dispatch|priority/i.test(line)),
      input,
    )
    assert.ok(
      diagnostics.some((line) => line.includes(JSON.stringify(input))),
      input,
    )
    assert.ok(
      diagnostics.every((line) => !/[\r\n]/.test(line)),
      input,
    )
  }
})

test('check names with CRLF are escaped in both evaluate and land decision logs', async () => {
  const fake = new Fake()
  const selected = await evaluateFake(fake)
  fake.checks[HEAD] = [
    ...fake.greenChecks(),
    { name: 'lint\r\n::error::forged', status: 'in_progress', conclusion: null },
  ]
  const evaluated = core()
  await evaluate({
    github: fake.github,
    repo,
    payload: { inputs: { pr: '7' } },
    core: evaluated,
    policy,
  })
  const landed = core()
  await land({
    github: fake.github,
    merger: fake.merger,
    repo,
    queue: selected.toMerge,
    policy,
    core: landed,
  })
  for (const output of [evaluated, landed]) {
    assert.ok(output.lines.some((line) => line.includes('lint\\r\\n::error::forged')))
    assert.ok(output.lines.every((line) => !/[\r\n]/.test(line)))
  }
  assert.deepEqual(fake.merges, [])
})

test('land rechecks draft, closed, retargeted, conflicted and still-computing candidates without starving the next', async () => {
  const realTimeout = globalThis.setTimeout
  const delays: Array<number | undefined> = []
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    delays.push(delay)
    queueMicrotask(callback)
  }) as unknown as typeof setTimeout
  try {
    for (const change of [
      { draft: true },
      { state: 'closed' },
      { base: { ref: 'feature', sha: STALE_BASE } },
      { mergeable: false },
      { mergeable: null },
    ]) {
      const fake = pair()
      fake.branches.feature = BASE_A
      const selected = await evaluateFake(fake)
      assert.equal(selected.toMerge.length, 2)
      Object.assign(fake.prs[7], change)
      const landed = await landFake(fake, selected.toMerge)
      assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }], JSON.stringify(change))
      assert.deepEqual(landed.unreadable, [], JSON.stringify(change))
      assert.deepEqual(landed.stale, [], JSON.stringify(change))
    }
    assert.deepEqual(delays, Array(5).fill(3_000), 'six mergeability reads separated by 3 s')
  } finally {
    globalThis.setTimeout = realTimeout
  }
})
test('land refuses a missing, empty or malformed queued head pin while the next candidate merges', async () => {
  for (const pin of [undefined, '', 'bad']) {
    const fake = pair()
    const selected = await evaluateFake(fake)
    const landed = await landFake(fake, [{ ...selected.toMerge[0], sha: pin }, selected.toMerge[1]])
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }], String(pin))
    assert.equal(landed.unreadable.length, 1, String(pin))
    assert.deepEqual(landed.stale, [], String(pin))
  }
})
test('invalid JSON object workflow entries produce a structured Product hold', async () => {
  const api = {
    resolveCommit: async (ref: string) => ref,
    readFiles: async () => ['{}', '{"workflows":[{"toString":1}]}'],
    listWorkflowRuns: async () => [],
    listJobs: async () => [],
    getWorkflowRun: async () => run(1),
  }
  const holds = await productHold(api, { base: BASE_A, head: HEAD })
  assert.equal(holds.length, 2)
})

test('strict commit fixture accepts GitHub raw-SHA and object-SHA response representations', async () => {
  for (const objectResponse of [false, true]) {
    const fake = new Fake()
    fake.commitAsObject = objectResponse
    assert.deepEqual(
      (await evaluateFake(fake)).toMerge.map(({ number, sha }) => ({ number, sha })),
      [{ number: 7, sha: HEAD }],
    )
  }
})

test('deep compound declaration entries remain structured refusals', async () => {
  const deep = `[${'['.repeat(10000)}0${']'.repeat(10000)}]`
  const api = {
    resolveCommit: async (ref: string) => ref,
    readFiles: async () => ['{}', `{"workflows":${deep}}`],
    listWorkflowRuns: async () => [],
    listJobs: async () => [],
    getWorkflowRun: async () => run(1),
  }
  assert.equal((await productHold(api, { base: BASE_A, head: HEAD })).length, 2)
})

test('authorization adapter fences stale work, conflict, reissue and edited records', async () => {
  const policy = { repositoryId: 1, operatorIds: [10], appId: 20, botUserId: 21 }
  const snapshot = {
    repositoryId: 1,
    pullRequestId: 2,
    pullRequest: 7,
    headSha: HEAD,
    baseRef: 'main',
    baseSha: BASE_A,
    authorId: 10,
  }
  const comments: Array<{
    id: number
    node_id: string
    body: string
    user: { id: number; type: string }
    performed_via_github_app: null
  }> = []
  const edited = new Set<number>()
  let failPage = false
  for (let id = 1; id <= 110; id++)
    comments.push({
      id,
      node_id: `node${id}`,
      body: 'ordinary',
      user: { id: 10, type: 'User' },
      performed_via_github_app: null,
    })
  const github = {
    rest: {
      repos: {
        get: async () => ({ data: { id: 1 } }),
        getCommit: async () => ({ data: snapshot.baseSha }),
      },
      pulls: {
        get: async () => ({
          data: {
            id: 2,
            number: 7,
            head: { sha: snapshot.headSha },
            base: { ref: snapshot.baseRef, sha: snapshot.baseSha },
            user: { id: snapshot.authorId },
          },
        }),
      },
      issues: {
        listComments: async ({ page }: { page?: number }) => {
          assert.ok(page, 'receipt reads must include an explicit page')
          if (failPage && page === 2) throw new Error('page two unavailable')
          const data = comments.slice((page - 1) * 100, page * 100)
          const link =
            page * 100 < comments.length
              ? `<https://api.github.com/comments?page=${page + 1}>; rel="next"`
              : ''
          return { data, headers: { link } }
        },
      },
    },
    graphql: async (_query: string, { ids }: { ids: string[] }) => ({
      nodes: ids.map((id: string) => {
        const comment = comments.find((c) => c.node_id === id)!
        return {
          __typename: 'IssueComment',
          id,
          fullDatabaseId: String(comment.id),
          lastEditedAt: edited.has(comment.id) ? '2026-01-01' : null,
          repository: { fullDatabaseId: '1' },
          pullRequest: { fullDatabaseId: '2', number: 7 },
        }
      }),
    }),
  }
  const writer = {
    rest: {
      issues: {
        createComment: async ({ body }: { body: string }) => {
          const id = comments.length + 1
          comments.push({
            id,
            node_id: `node${id}`,
            body,
            user: { id: 10, type: 'User' },
            performed_via_github_app: null,
          })
        },
      },
    },
  }
  const input = { github, repo, prNumber: 7, policy }
  const captured = await captureAuthorization(input)
  const grant = (operationId: string, previous = captured) =>
    issueAuthorization({
      github,
      writer,
      repo,
      snapshot: previous,
      policy,
      lane: 'reviewed',
      source: 'manual',
      evidence: 'review',
      operationId,
    })
  const first = await grant('first')
  assert.equal((await readAuthorization(input)).allowed, true)
  failPage = true
  await assert.rejects(readAuthorization(input))
  failPage = false
  snapshot.headSha = OTHER
  assert.equal((await readAuthorization(input)).allowed, false)
  snapshot.headSha = HEAD
  await withdrawAuthorization({ ...input, writer, operationId: 'withdraw', reason: 'stop' })
  await assert.rejects(grant('late'))
  const staleRecord = { ...JSON.parse(first.body.split('\n')[1]), operationId: 'crossing' }
  await writer.rest.issues.createComment({ body: render(staleRecord) })
  assert.equal((await readAuthorization(input)).allowed, false)
  const newSnapshot = await captureAuthorization(input)
  await grant('reissue', newSnapshot)
  assert.equal((await readAuthorization(input)).allowed, true)
  const latest = comments.at(-1)!
  edited.add(latest.id)
  assert.equal((await readAuthorization(input)).allowed, false)
  edited.clear()
  const conflicting = {
    ...JSON.parse(latest.body.split('\n')[1]),
    operationId: 'conflict',
    previous: newSnapshot.previous,
  }
  await writer.rest.issues.createComment({ body: render(conflicting) })
  assert.equal((await readAuthorization(input)).allowed, false)
  await grant('recover', await captureAuthorization(input))
  assert.equal((await readAuthorization(input)).allowed, true)
  const untrustedId = comments.length + 1
  comments.push({
    id: untrustedId,
    node_id: `node${untrustedId}`,
    body: first.body,
    user: { id: 999, type: 'User' },
    performed_via_github_app: null,
  })
  assert.equal((await readAuthorization(input)).allowed, true)
  await writer.rest.issues.createComment({ body: '<!-- kit-head-authorization:v1 -->\n{}' })
  assert.equal((await readAuthorization(input)).allowed, false)
  await grant('after-malformed', await captureAuthorization(input))
  assert.equal((await readAuthorization(input)).allowed, true)
})

test('writer receipts authorize both lanes without labels and bind the machine baseline', async () => {
  for (const lane of ['reviewed', 'dependabot'] as const) {
    const fake = new Fake()
    fake.comments[7] = []
    fake.prs[7].labels = []
    if (lane === 'dependabot') {
      fake.prs[7].user = { id: 49699333, login: 'dependabot[bot]' }
      fake.writerIdentity = 'machine'
    }
    const input = { github: fake.github, repo, prNumber: 7, policy }
    const snapshot = await captureAuthorization(input)
    const receipt = await issueAuthorization({
      ...input,
      writer: fake.writer,
      snapshot,
      lane,
      source: lane === 'reviewed' ? 'manual' : 'dependabot',
      operationId: `positive-${lane}`,
      evidence: 'admission',
    })
    assert.ok(receipt)
    const selected = await evaluateFake(fake)
    assert.equal(selected.toMerge.length, 1)
    assert.equal(selected.toMerge[0].receipt.id, receipt.id)
    assert.equal(selected.toMerge[0].receipt.body, receipt.body)
    // The Dependabot lane has a new final fence, exercised by its dedicated
    // late-change case. Keep the pinned admission comparison for both lanes.
    if (lane === 'reviewed') {
      await landFake(fake, selected.toMerge)
      assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
    }
  }
  for (const lane of ['reviewed', 'dependabot'] as const) {
    const fake = new Fake()
    fake.comments[7] = []
    if (lane === 'dependabot') {
      fake.prs[7].user = { id: 49699333, login: 'dependabot[bot]' }
      fake.writerIdentity = 'machine'
    }
    const input = { github: fake.github, repo, prNumber: 7, policy }
    const snapshot = await captureAuthorization(input)
    await issueAuthorization({
      ...input,
      writer: fake.writer,
      snapshot,
      lane,
      source: lane === 'reviewed' ? 'manual' : 'dependabot',
      operationId: `base-${lane}`,
      evidence: 'admission',
    })
    fake.branches.main = BASE_B
    fake.trees[BASE_B] = tree(undefined, false)
    assert.equal(
      (await evaluateFake(fake)).toMerge.length,
      lane === 'reviewed' ? 1 : 0,
      `${lane}: current base advanced since receipt issuance`,
    )
  }
})

test('stale labels and failed withdrawal cannot authorize a changed head', async () => {
  const fake = new Fake()
  fake.prs[7].head.sha = OTHER
  fake.trees[OTHER] = tree(undefined, false)
  fake.checks[OTHER] = fake.greenChecks()
  fake.statuses[OTHER] = { total_count: 0, state: 'success' }
  fake.errors['write:7'] = 403
  await assert.rejects(
    withdrawAuthorization({
      github: fake.github,
      writer: fake.writer,
      repo,
      prNumber: 7,
      policy,
      operationId: 'failed-withdraw',
      reason: 'push',
    }),
  )
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  fake.comments[7] = []
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
})

test('current malformed, foreign and edited authenticated records cannot authorize', async () => {
  type AuthorizationRecord = Parameters<typeof render>[0]
  for (const change of [
    (record: AuthorizationRecord) => {
      record.repositoryId = 99
    },
    (record: AuthorizationRecord) => {
      record.pullRequestId = 99
    },
    (record: AuthorizationRecord) => {
      record.pullRequest = 99
    },
    (record: AuthorizationRecord) => {
      record.headSha = OTHER
    },
    (record: AuthorizationRecord) => {
      record.lane = 'dependabot'
      record.source = 'dependabot'
    },
  ]) {
    const fake = new Fake()
    const existing = fake.comments[7][0]
    const record: AuthorizationRecord = JSON.parse(existing.body.slice(PREFIX.length))
    change(record)
    existing.body = render(record)
    assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  }
  for (const variant of ['edited', 'malformed', 'foreign issuer', 'incomplete issuer'] as const) {
    const fake = new Fake()
    const comment = fake.comments[7][0]
    if (variant === 'edited') fake.edited.add(comment.id)
    if (variant === 'malformed') comment.body = `${PREFIX}{}`
    if (variant === 'foreign issuer') comment.user.id = 999
    if (variant === 'incomplete issuer') Reflect.deleteProperty(comment, 'performed_via_github_app')
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [], variant)
  }
})

test('withdrawal or replacement after evaluation holds only that candidate', async () => {
  for (const replacement of [false, true]) {
    const fake = pair()
    const selected = await evaluateFake(fake)
    const input = { github: fake.github, repo, prNumber: 7, policy }
    if (replacement) {
      const snapshot = await captureAuthorization(input)
      await issueAuthorization({
        ...input,
        writer: fake.writer,
        snapshot,
        lane: 'reviewed',
        source: 'manual',
        evidence: 'new review',
        operationId: 'replacement',
      })
    } else {
      await withdrawAuthorization({
        ...input,
        writer: fake.writer,
        operationId: 'withdraw-final',
        reason: 'stop',
      })
    }
    await landFake(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
  }
})

test('comment preflight validates the freshly fetched issuer and PR association', async () => {
  const source = stepSource(
    workflowJobs(WORKFLOW).preflight.steps.find((step) => step.id === 'validate'),
  )
  assert.ok(source)
  const execute = workflowScript(source)
  const user = { id: 21, type: 'Bot' }
  const cases: [string, string | null, Partial<Comment>][] = [
    ['operator', null, {}],
    ['machine', null, { user, performed_via_github_app: { id: 20 } }],
    ['foreign App', 'untrusted-issuer', { user, performed_via_github_app: { id: 999 } }],
    ['hidden App', 'untrusted-issuer', { user }],
    ['foreign user', 'untrusted-issuer', { user: { id: 999, type: 'User' } }],
    ['ordinary', 'not-a-receipt', { body: 'ordinary private text' }],
    ['wrong issue', 'comment-not-found', {}],
    ['not PR', '', {}],
  ]
  for (const [variant, rejection, change] of cases) {
    const fake = new Fake()
    const comment = Object.assign(fake.comments[7][0], change)
    if (variant === 'wrong issue') fake.comments = { 7: [], 8: [comment] }
    const commands = { ...core(), ...stepCore() }
    await execute(
      fake.github,
      {
        eventName: 'issue_comment',
        repo,
        payload: {
          issue: {
            number: 7,
            url: 'https://api.github.com/repos/kit/fixture/issues/7',
            ...(variant === 'not PR' ? {} : { pull_request: { url: 'pr' } }),
          },
          comment: { id: comment.id, created_at: comment.created_at },
        },
      },
      commands,
    )
    assert.equal(commands.outputs.eligible === 'true', rejection === null, variant)
    assert.deepEqual(
      commands.lines,
      rejection ? [`Comment wakeup rejected: ${rejection}`] : [],
      variant,
    )
  }
})

test('later comment pages include withdrawal and page failure cannot fall back to an old grant', async () => {
  const fake = new Fake()
  for (let i = 0; i < 105; i++) fake.addComment(7, 'ordinary')
  const input = { github: fake.github, repo, prNumber: 7, policy }
  await withdrawAuthorization({
    ...input,
    writer: fake.writer,
    operationId: 'paged-withdraw',
    reason: 'stop',
  })
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  fake.errors['comments:7:2'] = 502
  const result = await evaluateFake(fake)
  assert.deepEqual(result.toMerge, [])
  assert.equal(result.unreadable.length, 1)
})

test('concurrent captured grants conflict until a fresh explicit reissue', async () => {
  const fake = new Fake()
  const input = { github: fake.github, repo, prNumber: 7, policy }
  const snapshot = await captureAuthorization(input)
  const { promise: bothPosted, resolve: release } = Promise.withResolvers<void>()
  let writes = 0
  const writer = {
    rest: {
      issues: {
        createComment: async ({ issue_number, body }: { issue_number: number; body: string }) => {
          if (++writes === 2) release()
          await bothPosted
          const comment = fake.addComment(issue_number, body)
          return { data: comment }
        },
      },
    },
  }
  await Promise.allSettled(
    ['concurrent-one', 'concurrent-two'].map((operationId) =>
      issueAuthorization({
        ...input,
        writer,
        snapshot,
        lane: 'reviewed',
        source: 'manual',
        evidence: 'review',
        operationId,
      }),
    ),
  )
  assert.equal((await readAuthorization(input)).allowed, false)
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  const fresh = await captureAuthorization(input)
  await issueAuthorization({
    ...input,
    writer: fake.writer,
    snapshot: fresh,
    lane: 'reviewed',
    source: 'manual',
    evidence: 'new admission',
    operationId: 'explicit-reissue',
  })
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 1)
  await landFake(fake, selected.toMerge)
  assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
})

test('incomplete and inconsistent GraphQL proof cannot authorize', async () => {
  for (const variant of ['missing', 'repository', 'pull request', 'number', 'node'] as const) {
    const fake = new Fake()
    const original = fake.github.graphql
    fake.github.graphql = (async (
      query: string,
      variables: { ids: string[] } | (typeof repo & { number: number }),
    ) => {
      if ('number' in variables) return original(query, variables)
      const result = await original(query, variables)
      const node = result.nodes[0]
      if (variant === 'missing') {
        result.nodes[0] = null
        return result
      }
      assert.ok(node)
      assert.ok(node.repository && node.pullRequest)
      switch (variant) {
        case 'repository':
          node.repository.fullDatabaseId = '999'
          break
        case 'pull request':
          node.pullRequest.fullDatabaseId = '999'
          break
        case 'number':
          node.pullRequest.number = 99
          break
        case 'node':
          node.id = 'other'
          break
      }
      return result
    }) as typeof original
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [], variant)
    assert.equal(result.unreadable.length, 1, variant)
  }
})

test('ambiguous comment ordering and forged machine issuer fail closed', async () => {
  for (const variant of [
    'duplicate id',
    'unsafe id',
    'wrong app',
    'wrong bot',
    'wrong author',
  ] as const) {
    const fake = new Fake()
    fake.comments[7] = []
    fake.prs[7].user = { login: 'dependabot[bot]', id: 49699333 }
    fake.writerIdentity = 'machine'
    const input = { github: fake.github, repo, prNumber: 7, policy }
    const snapshot = await captureAuthorization(input)
    await issueAuthorization({
      ...input,
      writer: fake.writer,
      snapshot,
      lane: 'dependabot',
      source: 'dependabot',
      evidence: 'guard',
      operationId: 'machine-identity',
    })
    const comment = fake.comments[7][0]
    if (variant === 'duplicate id') fake.comments[7].push({ ...comment })
    if (variant === 'unsafe id') comment.id = Number.MAX_SAFE_INTEGER + 1
    if (variant === 'wrong app') comment.performed_via_github_app = { id: 999 }
    if (variant === 'wrong bot') comment.user.id = 999
    if (variant === 'wrong author') fake.prs[7].user.id = 999
    assert.deepEqual((await evaluateFake(fake)).toMerge, [], variant)
  }
})

test('replayed operation IDs hold grants and withdrawals until a fresh issuance', async () => {
  for (const kind of ['grant', 'withdraw'] as const) {
    const fake = new Fake()
    const input = { github: fake.github, repo, prNumber: 7, policy }
    const first = fake.comments[7][0]
    const record = JSON.parse(first.body.slice(PREFIX.length))
    const withdrawal = await withdrawAuthorization({
      ...input,
      writer: fake.writer,
      operationId: 'intervening-withdrawal',
      reason: 'stop',
    })
    assert.ok(withdrawal)
    if (kind === 'withdraw') {
      record.kind = 'withdraw'
      record.lane = 'all'
      record.source = 'revoke'
    }
    record.previous = withdrawal.id
    fake.addComment(7, render(record))
    const state = await readAuthorization(input)
    assert.equal(state.allowed, false, kind)
    const held = await evaluateFake(fake)
    assert.deepEqual(held.toMerge, [], kind)
    await landFake(fake, held.toMerge)
    assert.deepEqual(fake.merges, [], kind)
    const snapshot = await captureAuthorization(input)
    await issueAuthorization({
      ...input,
      writer: fake.writer,
      snapshot,
      lane: 'reviewed',
      source: 'manual',
      operationId: `fresh-${kind}`,
      evidence: 'new admission',
    })
    const selected = await evaluateFake(fake)
    assert.equal(selected.toMerge.length, 1, kind)
    await landFake(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }], kind)
  }
})

const EMPTY_AUTH = {
  CI_APP_ID: '',
  HEAD_AUTH_REPOSITORY_ID: '',
  HEAD_AUTH_OPERATOR_IDS: '',
  HEAD_AUTH_APP_ID: '',
  HEAD_AUTH_BOT_USER_ID: '',
}
const VALID_POLICY = {
  CI_APP_ID: '',
  HEAD_AUTH_REPOSITORY_ID: '1',
  HEAD_AUTH_OPERATOR_IDS: '[10]',
  HEAD_AUTH_APP_ID: '20',
  HEAD_AUTH_BOT_USER_ID: '21',
}
type GateStep = Step & { if?: string; uses?: string; env?: Record<string, string> }
type GateJob = {
  if?: string
  needs?: string | string[]
  permissions?: Permissions
  env?: Record<string, string>
  outputs?: Record<string, string>
  'continue-on-error'?: boolean
  steps: GateStep[]
}
type ExprNode = string | number | null | ExprNode[] | ExprContext
type ExprContext = { [key: string]: ExprNode }

type Permissions = Record<string, string> | 'read-all' | 'write-all'
type Triggers = string | string[] | Record<string, Record<string, ExprNode> | null>
type GateWorkflow = {
  on?: Triggers
  env?: Record<string, string>
  permissions?: Permissions
  jobs: Record<string, GateJob>
}
const workflows = new WeakMap<typeof current, Map<string, GateWorkflow>>()

function workflow(file: string) {
  let files = workflows.get(active)
  if (!files) {
    files = new Map()
    workflows.set(active, files)
  }
  let parsed = files.get(file)
  if (!parsed) {
    parsed = Bun.YAML.parse(active.source(file)) as GateWorkflow
    files.set(file, parsed)
  }
  return parsed
}

function workflowJobs(file: string) {
  return workflow(file).jobs
}

function dependencyNames(job: GateJob): string[] {
  return typeof job.needs === 'string' ? [job.needs] : (job.needs ?? [])
}

function declaredNeeds(job: GateJob, available: ExprContext): ExprContext {
  return Object.fromEntries(
    dependencyNames(job)
      .filter((name) => name in available)
      .map((name) => [name, available[name]]),
  )
}

function mergeDispatchContext() {
  const job = workflowJobs(WORKFLOW)['merge-on-green']
  const context = {
    github: {
      event_name: 'workflow_dispatch',
      ref: 'refs/heads/main',
      event: { repository: { default_branch: 'main' } },
    },
    needs: declaredNeeds(job, {
      preflight: {
        result: 'success',
        outputs: { eligible: 'true', policy_ready: 'true', trusted_sha: BASE_A, enabled: 'true' },
      },
    }),
    vars: VALID_POLICY,
  }
  return { job, context: { ...context, env: jobEnv(job, context) } }
}

function assertTrustedCheckout(job: GateJob, context: ExprContext, expected: string) {
  const checkout = job.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'))
  assert.ok(checkout?.with?.ref, 'trusted checkout missing')
  assert.equal(checkout.with['persist-credentials'], false)
  assert.equal(
    workflowValue(checkout.with.ref, context),
    expected,
    'checkout must use the trusted ref',
  )
}

function expressionBody(value: unknown) {
  return typeof value === 'string'
    ? value
        .trim()
        .replace(/^\$\{\{\s*/, '')
        .replace(/\s*\}\}$/, '')
        .replace(/'(?:[^']|'')*'|\s+/g, (part) => (part.startsWith("'") ? part : ' '))
    : undefined
}

function roleBindings(step: GateStep) {
  const literal = step.run && literalGateCommand(step.run)
  const guard = step.id === 'guard'
  return {
    read: step.uses?.startsWith('actions/github-script@')
      ? expressionBody(step.with?.['github-token'])
      : literal && !guard
        ? expressionBody(step.env?.GITHUB_TOKEN)
        : undefined,
    writer: expressionBody(step.env?.WRITE_TOKEN),
    merger: expressionBody(step.env?.MERGE_TOKEN),
    guard: guard ? expressionBody(step.env?.GITHUB_TOKEN) : undefined,
  }
}

function effectivePermissions(file: string, job: GateJob) {
  return job.permissions ?? workflow(file).permissions
}

const readerCredential = String(31)
function fixtureCredential(
  file: string,
  jobName: string,
  stepName: string,
  role: 'read' | 'guard',
) {
  const job = workflowJobs(file)[jobName]
  const step = job.steps.find((step) => stepKey(step) === stepName)
  assert.ok(step, `${jobName}/${stepName}: step absent`)
  const source = roleBindings(step)[role]
  assert.equal(source, 'secrets.GITHUB_TOKEN', `${jobName}/${stepName}: ${role} credential source`)
  const names =
    file === WORKFLOW
      ? ['contents', 'pull-requests', 'checks', 'actions', 'statuses', 'issues']
      : ['contents', 'pull-requests', 'issues']
  if (file === DEPS_WORKFLOW) names.push('actions')
  assert.deepEqual(
    effectivePermissions(file, job),
    Object.fromEntries(names.map((name) => [name, 'read'])),
    `${jobName}/${stepName}: read permission scope`,
  )
  return workflowValue(source, { secrets: { GITHUB_TOKEN: readerCredential } })
}

function stepKey(step: GateStep) {
  return step.id ?? step.name ?? step.uses?.split('@', 1)[0] ?? '(unnamed run)'
}

function shippedScriptBinding(source: string) {
  for (const file of [WORKFLOW, DEPS_WORKFLOW])
    for (const [job, definition] of Object.entries(workflowJobs(file)))
      for (const step of definition.steps)
        if (stepSource(step) === source)
          return { file, job, step: stepKey(step), definition: step, bindings: roleBindings(step) }
  throw new Error('script did not come from a shipped workflow step')
}

const setupBunPin = 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6'
const setupNodePin = 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1'
const runtimeSetup = (step: GateStep) => step.uses === setupBunPin || step.uses === setupNodePin

function assertRuntimeSetup(job: GateJob) {
  const setup = job.steps.filter(runtimeSetup)
  const gates = job.steps.filter((step) => stepSource(step))
  assert.equal(setup.length, 1, 'one pinned Bun setup for each gate job')
  assert.equal(setup[0].uses, setupBunPin)
  assert.equal(setup[0].with?.['bun-version-file'], 'package.json')
  assert.equal(
    setup[0].with?.['no-cache'],
    true,
    'credentialed gate jobs must not restore a cached Bun',
  )
  for (const gate of gates) assert.ok(job.steps.indexOf(setup[0]) < job.steps.indexOf(gate))
  // The runtime has precisely the condition of the first effective gate step.
  assert.equal(expressionBody(setup[0].if), expressionBody(gates[0]?.if))
}

function checkoutScope(step: GateStep) {
  if (!step.uses?.startsWith('actions/checkout@')) return
  const sparse = String(step.with?.['sparse-checkout'] ?? '').trim() !== ''
  return {
    ref: expressionBody(step.with?.ref),
    // Runtime-specific paths are proven by the actual Bun sparse launch case.
    mode: sparse ? 'sparse' : 'full',
    persistCredentials: step.with?.['persist-credentials'],
    coneMode: step.with?.['sparse-checkout-cone-mode'],
  }
}

function triggerInventory(on: Triggers | undefined): Record<string, Record<string, ExprNode>> {
  if (on === undefined) return {}
  if (typeof on === 'string' || Array.isArray(on))
    return Object.fromEntries((typeof on === 'string' ? [on] : on).map((event) => [event, {}]))
  // Options include types, branch/workflow patterns and dispatch inputs. Never
  // sort the option lists: exclusion patterns are sensitive to their position.
  return Object.fromEntries(Object.entries(on).map(([event, options]) => [event, options ?? {}]))
}

function envInventory(env: Record<string, string> | undefined) {
  return Object.fromEntries(
    Object.entries(env ?? {}).map(([key, value]) => [
      key,
      value.trimStart().startsWith('${{') ? { expression: expressionBody(value) } : value,
    ]),
  )
}

function jobBindingInventory(file: string, job: GateJob) {
  const steps = job.steps.filter((step) => !runtimeSetup(step))
  return {
    permissions: effectivePermissions(file, job),
    needs: [...dependencyNames(job)].sort(),
    condition: expressionBody(job.if),
    continueOnError: job['continue-on-error'] ?? false,
    env: envInventory(job.env),
    outputs: Object.fromEntries(
      Object.entries(job.outputs ?? {}).map(([key, value]) => [key, expressionBody(value)]),
    ),
    actionPins: steps
      .filter(({ uses }) => uses && !uses.startsWith('actions/github-script@'))
      .map((step) => [stepKey(step), step.uses]),
    steps: steps.map((step) => ({
      step: stepKey(step),
      condition: expressionBody(step.if),
      credentials: roleBindings(step),
      env: envInventory(stepEnvironment(step)),
      runtime: stepSource(step) || step.id === 'guard' ? 'gate' : step.run ? 'shell' : undefined,
      checkout: checkoutScope(step),
      appScope: step.uses?.startsWith('actions/create-github-app-token@')
        ? Object.fromEntries(
            Object.entries(step.with ?? {})
              .filter(
                ([key]) =>
                  key.startsWith('permission-') || key === 'owner' || key === 'repositories',
              )
              .map(([key, value]) => [key, expressionBody(value) ?? value]),
          )
        : undefined,
    })),
  }
}
function exprData(item: ExprNode): data.ExpressionData {
  if (item === null) return new data.Null()
  if (typeof item === 'string') return new data.StringData(item)
  if (typeof item === 'number') return new data.NumberData(item)
  if (Array.isArray(item)) return new data.Array(...item.map(exprData))
  return exprDictionary(item)
}
function exprDictionary(value: ExprContext): data.Dictionary {
  return new data.Dictionary(
    ...Object.entries(value).map(([key, item]): { key: string; value: data.ExpressionData } => ({
      key,
      value: exprData(item),
    })),
  )
}
function workflowValue(
  expression: string,
  context: ExprContext,
  cancelled = false,
  guard = false,
  priorFailed = false,
) {
  const body = expressionBody(expression) ?? ''
  const source = guard ? `!!(${body})` : body
  const names = ['cancelled', 'success', 'always']
  const parsed = new Parser(
    new Lexer(source).lex().tokens,
    ['github', 'needs', 'steps', 'vars', 'env', 'secrets'],
    names.map((name) => ({ name, minArgs: 0, maxArgs: 0 })),
  ).parse()
  const result = new Evaluator(
    parsed,
    exprDictionary(context),
    new Map(
      names.map((name) => [
        name,
        {
          name,
          minArgs: 0,
          maxArgs: 0,
          call: () =>
            new data.BooleanData(
              name === 'always' || (name === 'cancelled' ? cancelled : !(cancelled || priorFailed)),
            ),
        },
      ]),
    ),
  )
    .evaluate()
    .coerceString()
  return result
}

function resolveEnv(bindings: Record<string, string> | undefined, context: ExprContext) {
  return Object.fromEntries(
    Object.entries(bindings ?? {}).map(([name, binding]) => [
      name,
      binding.trimStart().startsWith('${{') ? workflowValue(binding, context) : binding,
    ]),
  )
}

function stepEnvironment(step: GateStep) {
  const token = step.with?.['github-token']
  return token === undefined ? step.env : { GITHUB_TOKEN: token, ...step.env }
}

function stepEnv(step: GateStep, context: ExprContext) {
  return resolveEnv(stepEnvironment(step), context)
}

function workflowEnv(file: string, job: GateJob, step: GateStep, context: ExprContext) {
  return resolveEnv(
    { ...workflow(file).env, ...job.env, ...stepEnvironment(step) },
    {
      secrets: { GITHUB_TOKEN: readerCredential },
      ...context,
    },
  )
}
function guardOpen(
  expression: string | undefined,
  context: ExprContext,
  cancelled = false,
  priorFailed = false,
) {
  if (!expression?.trim()) return true
  return workflowValue(expression, context, cancelled, true, priorFailed) === 'true'
}
function jobEnv(job: GateJob, context: ExprContext): Record<string, string> {
  return resolveEnv(job.env, context)
}
function completionContext(vars: Record<string, string> = EMPTY_AUTH) {
  return {
    github: {
      event_name: 'workflow_run',
      actor: 'operator',
      ref: 'refs/heads/main',
      sha: BASE_A,
      repository: 'kit/fixture',
      event: {
        action: 'completed',
        repository: { id: 1, default_branch: 'main' },
        workflow_run: {
          conclusion: 'success',
          event: 'pull_request',
          head_branch: 'feature',
          head_sha: HEAD,
          head_repository: { id: 1 },
          pull_requests: [{ number: 7 }],
        },
      },
    },
    needs: { preflight: { result: 'skipped', outputs: {} } },
    vars,
  }
}
function prComment(fake = new Fake()) {
  const comment = fake.comments[7].at(-1)
  assert.ok(comment)
  const { listComments } = fake.github.rest.issues
  const reads: string[] = []
  return {
    reads,
    payload: {
      issue: {
        number: 7,
        url: 'https://api.github.com/repos/kit/fixture/issues/7',
        pull_request: { url: 'pr' },
      },
      comment: { id: comment.id, created_at: comment.created_at },
    },
    github: {
      paginate: fake.github.paginate,
      rest: {
        issues: {
          listComments: async (input: Parameters<typeof listComments>[0]) => {
            reads.push('listComments')
            return listComments(input)
          },
        },
        pulls: {
          get: async () => {
            reads.push('pulls.get')
            return { data: structuredClone(fake.prs[7]) }
          },
        },
      },
    },
  }
}
async function runShipped(
  source: string,
  workflowContext: ExprContext,
  input: {
    eventName: string
    payload: Record<string, unknown>
    github?: unknown
    writer?: (token: unknown) => unknown
    role?: 'writer' | 'merger'
    outputFile?: string
  },
) {
  const commands = { ...core(), ...stepCore(input.outputFile) }
  await workflowScript(source, input.role)(
    input.github ?? {
      rest: {
        issues: {
          listComments: async () => {
            throw new Error('unprivileged read')
          },
        },
        pulls: {
          get: async () => {
            throw new Error('unprivileged read')
          },
        },
      },
    },
    { eventName: input.eventName, repo, runId: 99, payload: input.payload },
    commands,
    input.writer,
    workflowContext,
  )
  return commands
}

const prAuthorization = (fake: Fake) => ({ github: fake.github, repo, prNumber: 7, policy })

candidateTest(
  'inactive workflow_run, comments, and Dependabot capture do not mint or write',
  async () => {
    const merge = workflowJobs(WORKFLOW)
    const validate = stepSource(merge.preflight.steps.find((step) => step.id === 'validate'))
    assert.ok(validate)
    const completed = completionContext()
    const mergeJob = merge['merge-on-green']
    const skipped = {
      ...completed,
      env: jobEnv(mergeJob, completed),
      steps: {
        app: { outcome: 'skipped' },
        evaluate: { outputs: { to_merge: '', unreadable: '' } },
        merge: { outputs: { unreadable: '' } },
      },
    }
    assert.equal(
      guardOpen(mergeJob.steps.find((step) => step.name === 'Report inactive kit-ci')?.if, skipped),
      true,
    )
    assert.equal(
      guardOpen(mergeJob.steps.find((step) => step.id === 'evaluate')?.if, skipped),
      false,
    )
    for (const id of ['app', 'hints_app', 'reconcile']) {
      const step = mergeJob.steps.find((step) => step.id === id)
      assert.ok(step)
      assert.equal(guardOpen(step.if, skipped), false)
    }
    assert.equal(guardOpen(mergeJob.steps.find((step) => step.id === 'merge')?.if, skipped), false)
    assert.equal(
      guardOpen(
        mergeJob.steps.find((step) => step.name === 'Fail on unreadable merge gate')?.if,
        skipped,
      ),
      false,
    )
    const wake = prComment()
    const commented = await runShipped(
      validate,
      { vars: EMPTY_AUTH },
      {
        eventName: 'issue_comment',
        payload: wake.payload,
        github: wake.github,
      },
    )
    assert.notEqual(commented.outputs.eligible, 'true')
    assert.deepEqual(wake.reads, [])
    const deps = workflowJobs(DEPS_WORKFLOW)
    const captureSource = stepSource(deps.capture.steps.find((step) => step.id === 'cfg'))
    assert.ok(captureSource)
    const capture = await runShipped(
      captureSource,
      { vars: EMPTY_AUTH },
      {
        eventName: 'workflow_run',
        payload: depsCompletionEvent(),
      },
    )
    const depsContext = {
      needs: {
        capture: { result: 'success', outputs: capture.outputs },
        evaluate: { result: 'skipped' },
      },
      steps: { cfg: { outputs: capture.outputs } },
    }
    assert.equal(
      guardOpen(deps.capture.steps.find((step) => step.id === 'app')?.if, depsContext),
      false,
    )
    assert.equal(
      guardOpen(deps.capture.steps.find((step) => step.id === 'capture')?.if, depsContext),
      false,
    )
    assert.equal(guardOpen(deps.evaluate.if, depsContext), false)
    assert.equal(guardOpen(deps.publish.if, depsContext), false)
  },
)

candidateTest(
  'valid policy with the App disabled queues a receipt and stays red when Evaluate is unreadable',
  async () => {
    const merge = workflowJobs(WORKFLOW)
    const mergeJob = merge['merge-on-green']
    const validate = stepSource(merge.preflight.steps.find((step) => step.id === 'validate'))
    const evaluateStep = mergeJob.steps.find((step) => step.id === 'evaluate')
    const evaluateScript = stepSource(evaluateStep)
    const failStep = mergeJob.steps.find((step) => step.name === 'Fail on unreadable merge gate')
    assert.ok(validate)
    assert.ok(evaluateScript)
    assert.ok(evaluateStep?.if)
    assert.ok(failStep?.if)
    const completed = completionContext(VALID_POLICY)
    const env = jobEnv(mergeJob, completed)
    assert.equal(guardOpen(evaluateStep.if, { ...completed, env }), true)
    const fake = new Fake()
    const selected = await runShipped(evaluateScript, completed, {
      eventName: 'workflow_run',
      payload: completed.github.event,
      github: fake.github,
    })
    const queue = JSON.parse(selected.outputs.to_merge) as Queue[]
    assert.equal(queue.length, 1)
    assert.equal(queue[0].number, 7)
    assert.equal(queue[0].sha, HEAD)
    assert.equal(queue[0].receipt.id, fake.comments[7][0].id)
    assert.equal(queue[0].receipt.body, fake.comments[7][0].body)
    assert.deepEqual(JSON.parse(selected.outputs.unreadable), [])
    const held = {
      ...completed,
      env,
      steps: {
        app: { outcome: 'skipped' },
        evaluate: {
          outputs: { to_merge: selected.outputs.to_merge, unreadable: selected.outputs.unreadable },
        },
        merge: { outputs: { unreadable: '' } },
      },
    }
    assert.equal(guardOpen(mergeJob.steps.find((step) => step.id === 'app')?.if, held), false)
    assert.equal(
      guardOpen(merge['merge-on-green'].steps.find((step) => step.id === 'merge')?.if, held),
      false,
    )
    assert.equal(guardOpen(failStep.if, held), false)
    const blocked = new Fake()
    blocked.errors['pulls.get:7'] = 502
    const unreadable = await runShipped(evaluateScript, completed, {
      eventName: 'workflow_run',
      payload: completed.github.event,
      github: blocked.github,
    })
    const heldOpen = JSON.parse(unreadable.outputs.unreadable) as string[]
    assert.equal(
      guardOpen(failStep.if, {
        steps: {
          evaluate: { outputs: { unreadable: unreadable.outputs.unreadable } },
          merge: { outputs: { unreadable: '' } },
        },
      }),
      true,
    )
    assert.notEqual(runFinalStep(heldOpen, '[]').exitCode, 0)
    const wake = prComment()
    const admitted = await runShipped(
      validate,
      { vars: VALID_POLICY },
      {
        eventName: 'issue_comment',
        payload: wake.payload,
        github: wake.github,
      },
    )
    assert.equal(admitted.outputs.eligible, 'true')
    const deps = workflowJobs(DEPS_WORKFLOW)
    const captureSource = stepSource(deps.capture.steps.find((step) => step.id === 'cfg'))
    assert.ok(captureSource)
    const capture = await runShipped(
      captureSource,
      { vars: VALID_POLICY },
      {
        eventName: 'workflow_run',
        payload: depsCompletionEvent(),
      },
    )
    const depsContext = {
      needs: {
        capture: { result: 'success', outputs: capture.outputs },
        evaluate: { result: 'skipped' },
      },
      steps: { cfg: { outputs: capture.outputs } },
    }
    assert.equal(
      guardOpen(deps.capture.steps.find((step) => step.id === 'app')?.if, depsContext),
      false,
    )
    assert.equal(
      guardOpen(deps.capture.steps.find((step) => step.id === 'capture')?.if, depsContext),
      false,
    )
    assert.equal(guardOpen(deps.evaluate.if, depsContext), false)
    assert.equal(guardOpen(deps.publish.if, depsContext), false)
  },
)

candidateTest(
  'partial, malformed, and App-without-policy reject while an active App still schedules mint',
  async () => {
    const validate = stepSource(
      workflowJobs(WORKFLOW).preflight.steps.find((step) => step.id === 'validate'),
    )
    const capture = stepSource(
      workflowJobs(DEPS_WORKFLOW).capture.steps.find((step) => step.id === 'cfg'),
    )
    assert.ok(validate)
    assert.ok(capture)
    const wake = prComment()
    const mergeJob = workflowJobs(WORKFLOW)['merge-on-green']
    const evaluate = mergeJob.steps.find((step) => step.id === 'evaluate')
    const mint = mergeJob.steps.find((step) => step.id === 'app')?.if
    const evaluateScript = stepSource(evaluate)
    assert.ok(evaluateScript)
    assert.ok(evaluate?.if)
    for (const vars of [
      { ...EMPTY_AUTH, HEAD_AUTH_OPERATOR_IDS: '[10]' },
      { ...EMPTY_AUTH, HEAD_AUTH_OPERATOR_IDS: 'not-json' },
      { ...EMPTY_AUTH, CI_APP_ID: '12345' },
    ]) {
      const completed = completionContext(vars)
      const env = jobEnv(mergeJob, completed)
      assert.equal(guardOpen(evaluate.if, { ...completed, env }), true)
      await assert.rejects(
        () =>
          runShipped(evaluateScript, completed, {
            eventName: completed.github.event_name,
            payload: completed.github.event,
          }),
        /invalid (HEAD_AUTH_OPERATOR_IDS|head authorization policy)/,
      )
      assert.equal(
        guardOpen(mint, { ...completed, env, steps: { evaluate: { outputs: { to_merge: '' } } } }),
        false,
      )
    }
    await assert.rejects(() =>
      runShipped(
        validate,
        { vars: { ...EMPTY_AUTH, HEAD_AUTH_OPERATOR_IDS: 'not-json' } },
        {
          eventName: 'push',
          payload: {},
        },
      ),
    )
    await assert.rejects(() =>
      runShipped(
        validate,
        { vars: { ...EMPTY_AUTH, CI_APP_ID: '12345' } },
        {
          eventName: 'issue_comment',
          payload: wake.payload,
          github: wake.github,
        },
      ),
    )
    await assert.rejects(() =>
      runShipped(
        capture,
        { vars: { ...EMPTY_AUTH, HEAD_AUTH_APP_ID: '20' } },
        {
          eventName: 'workflow_run',
          payload: depsCompletionEvent(),
        },
      ),
    )
    await assert.rejects(() =>
      runShipped(
        capture,
        { vars: { ...EMPTY_AUTH, CI_APP_ID: '12345' } },
        {
          eventName: 'workflow_run',
          payload: depsCompletionEvent(),
        },
      ),
    )
    const vars = { ...VALID_POLICY, CI_APP_ID: '12345' }
    const active = await runShipped(validate, { vars }, { eventName: 'push', payload: {} })
    const dispatch = {
      github: { event_name: 'workflow_dispatch' },
      needs: { preflight: { outputs: active.outputs } },
      vars,
      steps: { evaluate: { outputs: { to_merge: '[]' } } },
    }
    assert.equal(guardOpen(mint, { ...dispatch, env: jobEnv(mergeJob, dispatch) }), true)
    assert.equal(active.outputs.enabled, 'true')
    const completed = completionContext(vars)
    const env = jobEnv(mergeJob, completed)
    for (const [queue, expected] of [
      ['[]', false],
      ['', false],
      ['[{"number":7}]', true],
    ] as const) {
      assert.equal(
        guardOpen(mint, {
          ...completed,
          env,
          steps: { evaluate: { outputs: { to_merge: queue } } },
        }),
        expected,
      )
    }
    const depsReady = await runShipped(
      capture,
      { vars: { ...VALID_POLICY, CI_APP_ID: '12345' } },
      {
        eventName: 'workflow_run',
        payload: depsCompletionEvent(),
      },
    )
    assert.equal(
      guardOpen(workflowJobs(DEPS_WORKFLOW).capture.steps.find((step) => step.id === 'app')?.if, {
        steps: { cfg: { outputs: depsReady.outputs } },
      }),
      true,
    )
  },
)

const actionsCheck = (
  name: string,
  suite: number,
  conclusion: string | null = 'success',
): Check => ({
  id: suite * 1000,
  name,
  status: 'completed',
  conclusion,
  app: { slug: 'github-actions' },
  check_suite: { id: suite },
})
const actionsRun = (id: number, workflow: number, suite: number, attempt = 1): Workflow => ({
  ...run(
    id,
    workflow === 10 ? CI : `.github/workflows/fixture-${workflow}.yml`,
    'completed',
    'success',
    attempt,
  ),
  workflow_id: workflow,
  check_suite_id: suite,
  event: 'pull_request',
  head_branch: 'feature',
  head_repository: { id: 1 },
  pull_requests: [
    {
      id: 1007,
      number: 7,
      head: { ref: 'feature', sha: HEAD, repo: { id: 1 } },
      base: { ref: 'main', sha: BASE_A, repo: { id: 1 } },
    },
  ],
})
const actionsJob = (id: number, name: string, conclusion: string | null = 'success'): Job => ({
  id,
  name,
  status: 'completed',
  conclusion,
})

const freshnessFixture = () => {
  const fake = new Fake()
  fake.checks[HEAD] = [actionsCheck('CI', 11, 'skipped'), ...fake.greenChecks().slice(1)]
  fake.runs[HEAD] = [actionsRun(1, 10, 11), actionsRun(2, 10, 12)]
  fake.jobs[1] = { 1: [actionsJob(11000, 'CI', 'skipped')] }
  fake.jobs[2] = { 1: [actionsJob(12000, 'CI')] }
  return fake
}

test('independent runs vote only once their own checks are listed', async () => {
  for (const state of ['queued', 'action_required', 'failure']) {
    const fake = freshnessFixture()
    const independent = actionsRun(3, 10, 13)
    independent.head_repository = { id: 2 }
    independent.status = state === 'queued' ? 'queued' : 'completed'
    independent.conclusion = state === 'queued' ? null : state
    fake.runs[HEAD].push(independent)
    const selected = await evaluateFake(fake)
    assert.equal(selected.toMerge.length, 1, state)
    assert.deepEqual(selected.unreadable, [], state)
    await landFake(fake, selected.toMerge)
    assert.equal(fake.merges.length, 1, state)
  }
  for (const state of ['pending', 'skipped', 'failure']) {
    const fake = freshnessFixture()
    const independent = actionsRun(3, 10, 13)
    independent.head_branch = 'other'
    const check = actionsCheck('CI', 13, state === 'pending' ? null : state)
    if (state === 'pending') {
      independent.status = 'queued'
      independent.conclusion = null
      check.status = 'queued'
    } else {
      fake.jobs[3] = { 1: [actionsJob(13000, 'CI', state)] }
    }
    fake.runs[HEAD].push(independent)
    fake.checks[HEAD].push(check)
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [], state)
    assert.deepEqual(result.unreadable, [], state)
  }
})

test('proven own queued producer holds even before its checks register', async () => {
  for (const foreignOnly of [false, true]) {
    const fake = freshnessFixture()
    fake.runs[HEAD][1].status = 'queued'
    fake.runs[HEAD][1].conclusion = null
    if (foreignOnly) {
      const foreign = actionsRun(3, 10, 13)
      foreign.head_repository = { id: 2 }
      fake.runs[HEAD].push(foreign)
      fake.jobs[3] = { 1: [actionsJob(13000, 'CI')] }
      fake.checks[HEAD][0] = actionsCheck('CI', 13)
    }
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [], String(foreignOnly))
    assert.deepEqual(result.unreadable, [], String(foreignOnly))
  }
})

test('proven own jobs can supply required CI without a registered own suite', async () => {
  for (const outcome of ['success', 'failure', 'queued', 'unproven']) {
    const fake = freshnessFixture()
    const foreign = actionsRun(3, 10, 13)
    foreign.head_repository = { id: 2 }
    fake.runs[HEAD].push(foreign)
    fake.jobs[3] = { 1: [actionsJob(13000, 'optional')] }
    fake.checks[HEAD][0] = actionsCheck('optional', 13)
    if (outcome === 'failure') fake.jobs[2][1] = [actionsJob(12000, 'CI', 'failure')]
    if (outcome === 'queued') {
      fake.runs[HEAD][1].status = 'queued'
      fake.runs[HEAD][1].conclusion = null
    }
    if (outcome === 'unproven') {
      fake.prs[8] = fake.pr(8, HEAD)
      fake.prs[8].state = 'closed'
    }
    const result = await evaluateFake(fake)
    assert.equal(result.toMerge.length, outcome === 'success' ? 1 : 0, outcome)
    assert.deepEqual(result.unreadable, [], outcome)
  }
})

test('unproven context counts only listed checks and cannot replace old evidence', async () => {
  const fake = freshnessFixture()
  fake.prs[8] = fake.pr(8, HEAD)
  fake.prs[8].state = 'closed'
  fake.checks[HEAD][0].conclusion = 'success'
  fake.jobs[1][1] = [actionsJob(11000, 'CI')]
  fake.runs[HEAD][1].status = 'queued'
  fake.runs[HEAD][1].conclusion = null
  assert.equal((await evaluateFake(fake)).toMerge.length, 1)
  const pending = actionsCheck('CI', 12, null)
  pending.status = 'queued'
  fake.checks[HEAD].push(pending)
  const held = await evaluateFake(fake)
  assert.deepEqual(held.toMerge, [])
  assert.deepEqual(held.unreadable, [])
  fake.runs[HEAD][1].status = 'completed'
  fake.runs[HEAD][1].conclusion = 'success'
  pending.status = 'completed'
  pending.conclusion = 'success'
  fake.checks[HEAD][0].conclusion = 'skipped'
  fake.jobs[1][1] = [actionsJob(11000, 'CI', 'skipped')]
  const oldSkipped = await evaluateFake(fake)
  assert.deepEqual(oldSkipped.toMerge, [])
  assert.deepEqual(oldSkipped.unreadable, [])
})

test('listed independent reruns and changing unlisted runs hold fresh assessment', async () => {
  const fake = freshnessFixture()
  const independent = actionsRun(3, 10, 13, 2)
  independent.head_branch = 'other'
  independent.status = 'queued'
  independent.conclusion = null
  fake.runs[HEAD].push(independent)
  const staticResult = await evaluateFake(fake)
  assert.equal(staticResult.toMerge.length, 1)
  fake.afterJobs = () => {
    independent.status = 'in_progress'
  }
  const changed = await evaluateFake(fake)
  assert.deepEqual(changed.toMerge, [])
  assert.deepEqual(changed.unreadable, [])
  fake.afterJobs = undefined
  fake.checks[HEAD].push(actionsCheck('CI', 13))
  const listed = await evaluateFake(fake)
  assert.deepEqual(listed.toMerge, [])
  assert.deepEqual(listed.unreadable, [])
})

test('distinct Actions execution contexts cannot supersede a PR run', async () => {
  for (const variant of [
    'push',
    'pull_request_target',
    'workflow_dispatch',
    'schedule',
    'unknown',
    'branch',
    'repo',
  ]) {
    const fake = freshnessFixture()
    const latest = fake.runs[HEAD][1]
    if (
      ['push', 'pull_request_target', 'workflow_dispatch', 'schedule', 'unknown'].includes(variant)
    )
      latest.event = variant
    if (variant === 'branch') latest.head_branch = 'other'
    if (variant === 'repo') latest.head_repository!.id = 2
    fake.checks[HEAD].push(actionsCheck('CI', 12))
    for (const reverse of [false, true]) {
      if (reverse) {
        fake.checks[HEAD][0].conclusion = 'success'
        fake.checks[HEAD][2].conclusion = 'skipped'
        fake.jobs[1][1] = [actionsJob(11000, 'CI')]
        fake.jobs[2][1] = [actionsJob(12000, 'CI', 'skipped')]
      }
      const result = await evaluateFake(fake)
      assert.deepEqual(result.toMerge, [], `${variant}/${reverse}`)
      assert.deepEqual(result.unreadable, [], `${variant}/${reverse}`)
    }
  }
})

test('association snapshots are ignored and unique head with unchanged base permits refresh', async () => {
  const fake = freshnessFixture()
  fake.runs[HEAD][0].pull_requests = []
  fake.runs[HEAD][1].pull_requests = []
  assert.equal((await evaluateFake(fake)).toMerge.length, 1)
})

test('another historical PR or a base retarget prevents cross-run replacement', async () => {
  for (const variant of [
    'another-pr',
    'BaseRefChangedEvent',
    'BaseRefDeletedEvent',
    'AutomaticBaseChangeSucceededEvent',
  ]) {
    const fake = freshnessFixture()
    if (variant !== 'another-pr') {
      fake.baseEvents = 1
      fake.baseEventType = variant
    } else {
      assert.equal((await evaluateFake(fake)).toMerge.length, 1)
      fake.prs[8] = fake.pr(8, HEAD)
      fake.prs[8].state = 'closed'
    }
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [], variant)
    assert.deepEqual(result.unreadable, [], variant)
  }
})

test('unreadable base history does not fall back to coalescing', async () => {
  const fake = freshnessFixture()
  fake.errors['timeline:7'] = 403
  const result = await evaluateFake(fake)
  assert.deepEqual(result.toMerge, [])
  assert.equal(result.unreadable.length, 1)
})

test('ordinary Actions holds remain readable on evaluation and landing', async () => {
  for (const variant of ['pending', 'red', 'changed']) {
    const fake = freshnessFixture()
    const selected = await evaluateFake(fake)
    if (variant === 'pending') {
      fake.runs[HEAD][1].status = 'queued'
      fake.runs[HEAD][1].conclusion = null
    }
    if (variant === 'red') fake.runs[HEAD][1].conclusion = 'failure'
    if (variant === 'changed')
      fake.afterJobs = () => {
        fake.runs[HEAD][1].run_attempt = 2
      }
    const evaluated = await evaluateFake(fake)
    assert.deepEqual(evaluated.toMerge, [], variant)
    assert.deepEqual(evaluated.unreadable, [], variant)
    if (variant === 'changed') {
      fake.runs[HEAD][1].run_attempt = 1
    }
    const landed = await landFake(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [], variant)
    assert.deepEqual(landed.unreadable, [], variant)
  }
})

test('Actions freshness replaces old suite evidence only with the latest exact attempt', async () => {
  const green = freshnessFixture()
  const selected = await evaluateFake(green)
  assert.equal(selected.toMerge.length, 1)
  await landFake(green, selected.toMerge)
  assert.equal(green.merges.length, 1)
  for (const conclusion of ['skipped', 'neutral', 'failure']) {
    const fake = freshnessFixture()
    fake.checks[HEAD][0].conclusion = 'success'
    fake.jobs[2][1] = [actionsJob(12000, 'CI', conclusion)]
    assert.deepEqual((await evaluateFake(fake)).toMerge, [], conclusion)
  }
  const attempt = freshnessFixture()
  attempt.runs[HEAD][1].run_attempt = 2
  attempt.jobs[2] = { 1: [actionsJob(12000, 'CI')], 2: [actionsJob(12001, 'CI', 'failure')] }
  const mergeJob = workflowJobs(WORKFLOW)['merge-on-green']
  const source = stepSource(mergeJob.steps.find((step) => step.id === 'evaluate'))
  assert.ok(source)
  const completed = completionContext(VALID_POLICY)
  const replay = async () => {
    const selected = await runShipped(source, completed, {
      eventName: completed.github.event_name,
      payload: { workflow_run: { run_attempt: 2, conclusion: 'success' } },
      github: attempt.github,
    })
    return JSON.parse(selected.outputs.to_merge) as Queue[]
  }
  assert.deepEqual(await replay(), [])
  attempt.jobs[2][2] = [actionsJob(12001, 'CI')]
  assert.equal((await replay()).length, 1)
  attempt.afterJobs = () => {
    attempt.runs[HEAD][1].run_attempt = 3
  }
  assert.deepEqual(await replay(), [])
})

test('Actions incomplete or conflicting freshness proof holds rather than using old green', async () => {
  for (const mutate of [
    (f: Fake) => {
      f.runs[HEAD][1].status = 'queued'
      f.runs[HEAD][1].conclusion = null
    },
    (f: Fake) => {
      f.jobs[2][1] = []
    },
    (f: Fake) => {
      f.jobs[2][1] = [actionsJob(12000, 'other')]
    },
    (f: Fake) => {
      f.checks[HEAD][0].check_suite = undefined
    },
    (f: Fake) => {
      f.checks[HEAD][0].check_suite = { id: 99 }
    },
    (f: Fake) => {
      f.runs[HEAD][1].workflow_id = undefined
    },
    (f: Fake) => {
      f.errors[`runs:${HEAD}`] = 403
    },
  ]) {
    const fake = freshnessFixture()
    fake.checks[HEAD][0].conclusion = 'success'
    mutate(fake)
    assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  }
  const duplicate = freshnessFixture()
  duplicate.checks[HEAD].push(actionsCheck('CI', 21))
  duplicate.runs[HEAD].push(actionsRun(3, 20, 21))
  duplicate.jobs[3] = { 1: [actionsJob(21000, 'CI', 'skipped')] }
  assert.deepEqual((await evaluateFake(duplicate)).toMerge, [])
  const foreign = freshnessFixture()
  foreign.checks[HEAD].push({
    name: 'CI',
    status: 'completed',
    conclusion: 'neutral',
    app: { slug: 'external' },
  })
  assert.deepEqual((await evaluateFake(foreign)).toMerge, [])
})

test('each required alias succeeds while optional neutral and skipped checks remain allowed', async () => {
  for (const name of [
    'CI',
    'validate-full',
    'lint-typecheck-test',
    'Secret scan',
    'TruffleHog (nightly)',
  ]) {
    for (const conclusion of ['skipped', 'neutral']) {
      const fake = new Fake()
      const selected = await evaluateFake(fake)
      fake.checks[HEAD].push({ name, status: 'completed', conclusion })
      assert.deepEqual((await evaluateFake(fake)).toMerge, [])
      await landFake(fake, selected.toMerge)
      assert.deepEqual(fake.merges, [])
    }
  }
  const fake = new Fake()
  fake.checks[HEAD].push({ name: 'optional', status: 'completed', conclusion: 'skipped' })
  assert.equal((await evaluateFake(fake)).toMerge.length, 1)
})

test('a surviving completion with unrelated PR data sees the last current check and corrected title', async () => {
  const mergeJob = workflowJobs(WORKFLOW)['merge-on-green']
  const source = stepSource(mergeJob.steps.find((step) => step.id === 'evaluate'))
  assert.ok(source)
  const completed = completionContext(VALID_POLICY)
  const replay = async (fake: Fake) => {
    const selected = await runShipped(source, completed, {
      eventName: completed.github.event_name,
      payload: {
        workflow_run: { head_sha: OTHER, conclusion: 'success', pull_requests: [{ number: 8 }] },
      },
      github: fake.github,
    })
    assert.deepEqual(JSON.parse(selected.outputs.unreadable), [])
    return JSON.parse(selected.outputs.to_merge) as Queue[]
  }
  for (const name of ['CI', 'Secret scan', 'PR Title']) {
    const fake = pair()
    fake.comments[8] = []
    let check = fake.checks[HEAD].find((item) => item.name === name)
    if (check) {
      fake.checks[HEAD] = fake.checks[HEAD].filter((item) => item !== check)
      assert.deepEqual(await replay(fake), [], `missing ${name}`)
      fake.checks[HEAD].push(check)
    }
    if (!check) {
      check = job(name)
      fake.checks[HEAD].push(check)
    }
    check.conclusion = 'failure'
    assert.deepEqual(await replay(fake), [], `failed ${name}`)
    check.status = 'in_progress'
    check.conclusion = null
    assert.deepEqual(await replay(fake), [], `pending ${name}`)
    check.status = 'completed'
    check.conclusion = 'success'
    await landFake(fake, await replay(fake))
    assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }], name)
  }
})

test('green checks still need admission, and a validated comment can wake the gate last', async () => {
  const jobs = workflowJobs(WORKFLOW)
  const mergeJob = jobs['merge-on-green']
  const validate = stepSource(jobs.preflight.steps.find((step) => step.id === 'validate'))
  const evaluateStep = mergeJob.steps.find((step) => step.id === 'evaluate')
  const source = stepSource(evaluateStep)
  assert.ok(validate)
  assert.ok(source)
  assert.ok(evaluateStep?.if)
  const fake = new Fake()
  const comments = fake.comments[7]
  fake.comments[7] = []
  const completed = completionContext(VALID_POLICY)
  const before = await runShipped(source, completed, {
    eventName: completed.github.event_name,
    payload: completed.github.event,
    github: fake.github,
  })
  assert.deepEqual(JSON.parse(before.outputs.to_merge), [])

  fake.comments[7] = comments
  const comment = prComment(fake)
  const admission = await runShipped(
    validate,
    { vars: VALID_POLICY },
    {
      eventName: 'issue_comment',
      payload: comment.payload,
      github: comment.github,
    },
  )
  assert.deepEqual(comment.reads, ['listComments', 'pulls.get'])
  const admitted = {
    ...completed,
    github: {
      ...completed.github,
      event_name: 'issue_comment',
      event: { issue: { pull_request: comment.payload.issue.pull_request } },
    },
    needs: {
      preflight: { result: 'success', outputs: { ...admission.outputs, trusted_sha: BASE_A } },
    },
  }
  const env = jobEnv(mergeJob, admitted)
  assert.equal(guardOpen(mergeJob.if, admitted), true)
  assert.equal(guardOpen(evaluateStep.if, { ...admitted, env }), true)
  const after = await runShipped(source, admitted, {
    eventName: admitted.github.event_name,
    payload: comment.payload,
    github: fake.github,
  })
  await landFake(fake, JSON.parse(after.outputs.to_merge) as Queue[])
  assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
})

test('a machine grant issued after green checks and a withdrawal wakes evaluation by itself', async () => {
  const jobs = workflowJobs(WORKFLOW)
  const mergeJob = jobs['merge-on-green']
  const validate = stepSource(jobs.preflight.steps.find((step) => step.id === 'validate'))
  const evaluateStep = stepSource(mergeJob.steps.find((step) => step.id === 'evaluate'))
  assert.ok(validate && evaluateStep)
  const wake = async (fake: Fake) => {
    const comment = prComment(fake)
    const { outputs } = await runShipped(
      validate,
      { vars: VALID_POLICY },
      { eventName: 'issue_comment', payload: comment.payload, github: comment.github },
    )
    const completed = completionContext(VALID_POLICY)
    const context = {
      ...completed,
      github: { ...completed.github, event_name: 'issue_comment', event: comment.payload },
      needs: { preflight: { result: 'success', outputs: { ...outputs, trusted_sha: BASE_A } } },
    }
    assert.equal(guardOpen(mergeJob.if, context), true)
    const evaluated = await runShipped(evaluateStep, context, {
      eventName: 'issue_comment',
      payload: comment.payload,
      github: fake.github,
    })
    return JSON.parse(evaluated.outputs.to_merge) as Queue[]
  }
  for (const drift of ['none', 'head', 'base', 'withdrawn'] as const) {
    const fake = new Fake()
    configureDepsPull(fake)
    fake.comments[7] = []
    fake.writerIdentity = 'machine'
    const withdraw = (operationId: string) =>
      withdrawAuthorization({
        ...prAuthorization(fake),
        writer: fake.writer,
        operationId,
        reason: 'stop',
      })
    await withdraw('deps-withdraw')
    assert.deepEqual(await wake(fake), [], 'a withdrawal wakes evaluation but holds')
    await grantFixtureDependency(fake, 'deps-grant')
    if (drift === 'head') {
      fake.prs[7].head.sha = OTHER
      fake.checks[OTHER] = fake.greenChecks()
    }
    if (drift === 'base') fake.branches.main = BASE_B
    if (drift === 'withdrawn') await withdraw('deps-withdraw-again')
    const selected = await wake(fake)
    assert.equal(selected.length, drift === 'none' ? 1 : 0, drift)
    if (drift !== 'none') continue
    // The wakeup does not admit: landing rereads the authorization.
    await withdraw('deps-withdraw-late')
    await landFake(fake, selected)
    assert.deepEqual(fake.merges, [])
  }
})

test('a completion evaluates current jobs from the exact attempt of a declared Product workflow', async () => {
  const mergeJob = workflowJobs(WORKFLOW)['merge-on-green']
  const source = stepSource(mergeJob.steps.find((step) => step.id === 'evaluate'))
  assert.ok(source)
  const completed = completionContext(VALID_POLICY)
  const fake = new Fake({ trees: { [BASE_A]: tree([E2E]), [HEAD]: tree([E2E]) } })
  const replay = async () => {
    const selected = await runShipped(source, completed, {
      eventName: completed.github.event_name,
      payload: { workflow_run: { head_sha: HEAD, run_attempt: 2, conclusion: 'success' } },
      github: fake.github,
    })
    assert.deepEqual(JSON.parse(selected.outputs.unreadable), [])
    return JSON.parse(selected.outputs.to_merge) as Queue[]
  }
  assert.deepEqual(await replay(), [])
  fake.runs[HEAD] = [run(1, E2E, 'completed', 'success', 2)]
  fake.jobs[1] = { 1: [job()], 2: [job('e2e', 'completed', 'failure')] }
  assert.deepEqual(await replay(), [])
  fake.jobs[1][2] = [job('e2e')]
  await landFake(fake, await replay())
  assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
})

test('active gate job is ignored without losing other checks from Merge on Green', async () => {
  const fake = freshnessFixture()
  const self = {
    ...actionsRun(3, 30, 31),
    path: '.github/workflows/merge-on-green.yml',
    status: 'in_progress',
    conclusion: null,
  }
  fake.runs[HEAD].push(self)
  const active = actionsCheck('merge-on-green', 31, null)
  active.status = 'in_progress'
  fake.afterJobs = () => {
    fake.runs[HEAD][2].status = 'queued'
  }
  fake.checks[HEAD].push(actionsCheck('preflight', 31), active)
  assert.equal((await evaluateFake(fake)).toMerge.length, 1)
  const old = { ...actionsRun(4, 30, 32), path: self.path }
  fake.runs[HEAD].push(old)
  fake.checks[HEAD].push(actionsCheck('preflight', 32, 'failure'))
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
  fake.checks[HEAD].pop()
  fake.checks[HEAD].push({
    ...actionsCheck('preflight', 32),
    status: 'in_progress',
    conclusion: null,
  })
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
})

test('a new run during jobs invalidates both evaluation and landing', async () => {
  for (const landing of [false, true]) {
    const fake = freshnessFixture()
    const selected = await evaluateFake(fake)
    fake.afterJobs = () => {
      fake.afterJobs = undefined
      fake.runs[HEAD].push(actionsRun(3, 10, 13))
    }
    if (landing) {
      await landFake(fake, selected.toMerge)
      assert.deepEqual(fake.merges, [])
    } else {
      assert.deepEqual((await evaluateFake(fake)).toMerge, [])
    }
  }
})

test('landing rereads Actions evidence after a new run appears', async () => {
  const fake = freshnessFixture()
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 1)
  fake.runs[HEAD].push(actionsRun(3, 10, 13))
  fake.jobs[3] = { 1: [actionsJob(13000, 'CI', 'failure')] }
  await landFake(fake, selected.toMerge)
  assert.deepEqual(fake.merges, [])
})

test('freshness reads later run and job pages before deciding', async () => {
  const fake = freshnessFixture()
  fake.runs[HEAD] = Array.from({ length: 101 }, (_, index) => actionsRun(index + 1, 10, index + 11))
  fake.jobs[101] = {
    1: Array.from({ length: 100 }, (_, index) =>
      actionsJob(111000 + index, `optional ${index}`),
    ).concat(actionsJob(111100, 'CI')),
  }
  assert.equal((await evaluateFake(fake)).toMerge.length, 1)
  fake.jobs[101][1][100].conclusion = 'failure'
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
})
test('unmatched checks in old and latest Actions suites remain authoritative', async () => {
  for (const suite of [11, 12]) {
    for (const app of ['github-actions', 'external']) {
      for (const [name, conclusion] of [
        ['custom', 'failure'],
        ['CI', 'skipped'],
      ]) {
        const fake = freshnessFixture()
        fake.checks[HEAD].push({
          id: suite * 1000 + 999,
          name,
          status: 'completed',
          conclusion,
          app: { slug: app },
          check_suite: { id: suite },
        })
        assert.deepEqual((await evaluateFake(fake)).toMerge, [], `${suite}/${app}/${name}`)
      }
    }
  }
})

test('latest title run replaces failure without masking other producers or external checks', async () => {
  const fake = freshnessFixture()
  fake.checks[HEAD].push(actionsCheck('PR Title', 31, 'failure'))
  fake.runs[HEAD].push(actionsRun(3, 30, 31), actionsRun(4, 30, 32))
  fake.jobs[3] = { 1: [actionsJob(31000, 'PR Title', 'failure')] }
  fake.jobs[4] = { 1: [actionsJob(32000, 'PR Title')] }
  assert.equal((await evaluateFake(fake)).toMerge.length, 1)
  fake.jobs[4][1][0].conclusion = 'failure'
  assert.deepEqual((await evaluateFake(fake)).toMerge, [])
})

test('freshness rejects truncated check, run and exact-attempt job pages', async () => {
  for (const kind of ['checks', 'runs', 'jobs'] as const) {
    const fake = freshnessFixture()
    if (kind === 'checks') {
      const original = fake.github.rest.checks.listForRef
      fake.github.rest.checks.listForRef = async (params) => {
        const response = await original(params)
        response.data.total_count++
        return response
      }
    } else if (kind === 'runs') {
      const original = fake.github.rest.actions.listWorkflowRunsForRepo
      fake.github.rest.actions.listWorkflowRunsForRepo = async (params) => {
        const response = await original(params)
        response.data.total_count++
        return response
      }
    } else {
      const original = fake.github.rest.actions.listJobsForWorkflowRunAttempt
      fake.github.rest.actions.listJobsForWorkflowRunAttempt = async (params) => {
        const response = await original(params)
        response.data.total_count++
        return response
      }
    }
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [], kind)
    assert.equal(result.unreadable.length, 1, kind)
  }
})

test('capped check listing is unreadable without blocking another candidate', async () => {
  const fake = pair()
  fake.checks[HEAD] = Array.from({ length: 1000 }, (_, index) => ({
    name: `optional ${index}`,
    status: 'completed',
    conclusion: 'success',
    app: null,
  }))
  const result = await evaluateFake(fake)
  assert.deepEqual(
    result.toMerge.map((candidate) => candidate.number),
    [8],
  )
  assert.equal(result.unreadable.length, 1)
  await landFake(fake, result.toMerge)
  assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
})

test('unknown app evidence is retained and required checks still must succeed', async () => {
  const fake = freshnessFixture()
  fake.checks[HEAD].push({ name: 'CI', status: 'completed', conclusion: 'skipped', app: null })
  const held = await evaluateFake(fake)
  assert.deepEqual(held.toMerge, [])
  assert.deepEqual(held.unreadable, [])
})

async function assertAuthorizationQuality(
  admitted: boolean,
  quality: 'green' | 'red' | 'unreadable',
) {
  const fake = new Fake()
  if (!admitted) fake.comments[7] = []
  if (quality === 'red') fake.checks[HEAD][0].conclusion = 'failure'
  if (quality === 'unreadable') fake.errors[`checks:${HEAD}`] = 503
  const log = core()
  const result = await evaluate({
    github: fake.github,
    repo,
    payload: { inputs: { pr: '7' } },
    core: log,
    policy,
  })
  assert.equal(
    result.toMerge.length,
    admitted && quality === 'green' ? 1 : 0,
    `${admitted}/${quality}`,
  )
  assert.equal(
    result.unreadable.length,
    admitted && quality === 'unreadable' ? 1 : 0,
    `${admitted}/${quality}`,
  )
  assert.equal(fake.calls.includes(`checks:${HEAD}`), admitted, `${admitted}/${quality}`)
  if (!admitted) assert.ok(log.lines.some((line) => line.includes('authorization held')))
  if (admitted && quality === 'red')
    assert.ok(log.lines.some((line) => line.includes('failed CI=failure')))
}

test('initial evaluation reads authorization before quality with admitted controls', async () => {
  for (const admitted of [false, true]) {
    for (const quality of ['green', 'red', 'unreadable'] as const) {
      await assertAuthorizationQuality(admitted, quality)
    }
  }
  const blocked = new Fake()
  blocked.checks[HEAD][0].conclusion = 'failure'
  blocked.errors['comments:7:1'] = 503
  const result = await evaluateFake(blocked)
  assert.equal(result.unreadable.length, 1)
  assert.ok(!blocked.calls.includes(`checks:${HEAD}`))
})

test('scope changes during authorization hold before quality', async () => {
  for (const field of ['head', 'base']) {
    const fake = new Fake()
    fake.branches.staging = BASE_A
    const original = fake.github.rest.pulls.get
    let reads = 0
    fake.github.rest.pulls.get = async (params) => {
      const response = await original(params)
      if (++reads === 2) {
        if (field === 'head') response.data.head.sha = OTHER
        else response.data.base.ref = 'staging'
      }
      return response
    }
    const log = core()
    const result = await evaluate({
      github: fake.github,
      repo,
      payload: { inputs: { pr: '7' } },
      core: log,
      policy,
    })
    assert.deepEqual(result.toMerge, [], field)
    assert.deepEqual(result.unreadable, [], field)
    assert.ok(!fake.calls.includes(`checks:${HEAD}`), field)
    assert.ok(
      log.lines.some((line) => line.includes('authorization held')),
      field,
    )
  }
})

type QualityAuthChange = 'withdraw' | 'reissue' | 'id-only' | 'body-only'

function armQualityAuthorizationChange(fake: Fake, change: QualityAuthChange) {
  const input = { github: fake.github, repo, prNumber: 7, policy }
  const original = { id: fake.comments[7][0].id, body: fake.comments[7][0].body }
  fake.afterCheckRead = async () => {
    fake.afterCheckRead = undefined
    if (change === 'reissue') {
      const snapshot = await captureAuthorization(input)
      await issueAuthorization({
        ...input,
        writer: fake.writer,
        snapshot,
        lane: 'reviewed',
        source: 'manual',
        evidence: 'new review',
        operationId: 'quality-reissue',
      })
    } else if (change === 'withdraw') {
      await withdrawAuthorization({
        ...input,
        writer: fake.writer,
        operationId: 'quality-withdraw',
        reason: 'stop',
      })
    } else if (change === 'id-only') {
      fake.comments[7][0].id += 100
      fake.comments[7][0].node_id = `node${fake.comments[7][0].id}`
    } else {
      // Deliberately inconsistent stale edit proof: exercise the independent body fence.
      const record = JSON.parse(original.body.slice(PREFIX.length))
      fake.comments[7][0].body = render({ ...record, evidence: 'changed evidence' })
    }
    const current = await readAuthorization(input)
    if (change === 'withdraw') {
      assert.equal(current.allowed, false)
      return
    }
    assert.equal(current.allowed, true)
    if (!current.allowed) throw new Error('expected valid authorization')
    assert.equal(current.receipt.id === original.id, change === 'body-only')
    assert.equal(current.receipt.body === original.body, change === 'id-only')
  }
}

test('authorization changes during quality cannot survive final landing revalidation', async () => {
  const control = new Fake()
  await landFake(control, (await evaluateFake(control)).toMerge)
  assert.deepEqual(control.merges, [{ number: 7, sha: HEAD }])
  for (const phase of ['evaluate', 'land']) {
    for (const change of ['withdraw', 'reissue', 'id-only', 'body-only'] as const) {
      const fake = new Fake()
      if (phase === 'evaluate') armQualityAuthorizationChange(fake, change)
      const selected = await evaluateFake(fake)
      assert.equal(selected.toMerge.length, 1)
      if (phase === 'land') armQualityAuthorizationChange(fake, change)
      const log = core()
      const result = await land({
        github: fake.github,
        merger: fake.merger,
        repo,
        queue: selected.toMerge,
        core: log,
        policy,
      })
      assert.equal(fake.afterCheckRead, undefined, phase)
      assert.deepEqual(fake.merges, [], `${phase}/${change}`)
      assert.deepEqual(result.unreadable, [], `${phase}/${change}`)
      assert.ok(
        log.lines.some((line) => line.includes('authorization changed')),
        `${phase}/${change}`,
      )
    }
  }
})

test('withdrawal during the final Product evidence read refuses landing', async () => {
  const fake = new Fake({ trees: { [BASE_A]: tree([CI]), [HEAD]: tree([CI]) } })
  fake.runs[HEAD] = [run(101, CI)]
  fake.jobs[101] = { 1: [job()] }
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 1)
  const getRun = fake.github.rest.actions.getWorkflowRun
  let finalReads = 0
  fake.github.rest.actions.getWorkflowRun = async (params) => {
    const response = await getRun(params)
    finalReads++
    await withdrawAuthorization({
      github: fake.github,
      repo,
      prNumber: 7,
      policy,
      writer: fake.writer,
      operationId: 'last-product-read-withdrawal',
      reason: 'stop',
    })
    return response
  }
  const result = await landFake(fake, selected.toMerge)
  assert.equal(finalReads, 1)
  assert.deepEqual(result.unreadable, [])
  assert.deepEqual(fake.merges, [])
})

test('prioritized unadmitted dispatch candidate does not hide admitted quality verdicts', async () => {
  const fake = pair()
  fake.comments[7] = []
  fake.checks[HEAD][0].conclusion = 'failure'
  const log = core()
  const result = await evaluate({
    github: fake.github,
    repo,
    payload: { inputs: { pr: '7' } },
    core: log,
    policy,
  })
  assert.deepEqual(
    result.toMerge.map((candidate) => candidate.number),
    [8],
  )
  assert.deepEqual(result.unreadable, [])
  assert.ok(log.lines.some((line) => line.includes('authorization held')))
  assert.equal(
    fake.calls.find((call) => call.startsWith('pulls.get:')),
    'pulls.get:7',
  )
  assert.ok(!fake.calls.includes(`checks:${HEAD}`))
  assert.ok(fake.calls.includes(`checks:${OTHER}`))
})

test('partial GraphQL evidence and direct receipt-page 409 both fail closed before quality', async () => {
  for (const transport of ['graphql partial data', 'direct 409']) {
    const fake = new Fake()
    if (transport === 'graphql partial data') fake.graphqlErrors = [{ message: 'partial data' }]
    else fake.errors['comments:7:1'] = 409
    const result = await evaluateFake(fake)
    assert.deepEqual(result.toMerge, [])
    assert.equal(result.unreadable.length, 1)
    assert.ok(!fake.calls.some((call) => call.startsWith('checks:')))
  }
})

const DEPENDABOT_ID = 49699333
const depsMarker = '<!-- kit-deps-guard -->'
const writerCredential = String(42)
const depsRun = {
  id: 76,
  path: '.github/workflows/ci.yml',
  event: 'pull_request',
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 1,
  head_sha: HEAD,
  head_branch: 'dependabot/fixture',
  actor: { id: DEPENDABOT_ID },
  repository: { id: 1, owner: { login: 'kit' } },
  head_repository: { id: 1 },
  pull_requests: [],
}

function depsCompletionEvent() {
  return {
    action: 'completed',
    repository: { id: 1, default_branch: 'main', name: repo.repo, owner: { login: repo.owner } },
    workflow_run: depsRun,
  }
}

function configureDepsPull(fake: Fake) {
  const pr = fake.prs[7]
  pr.user = { login: 'dependabot[bot]', id: DEPENDABOT_ID }
  pr.head.ref = depsRun.head_branch
  const base = { ref: 'main', sha: BASE_A, repo: { id: 1 } }
  pr.base = base
}

async function grantFixtureDependency(fake: Fake, operationId: string) {
  const input = prAuthorization(fake)
  return issueAuthorization({
    ...input,
    writer: fake.writer,
    snapshot: await captureAuthorization(input),
    lane: 'dependabot',
    source: 'dependabot',
    evidence: 'guard',
    operationId,
  })
}

candidateTest(
  'Dependabot landing reads the PR and live base after proving the receipt',
  async () => {
    for (const change of ['stable', 'head', 'base'] as const) {
      const fake = new Fake()
      configureDepsPull(fake)
      fake.writerIdentity = 'machine'
      fake.comments[7] = []
      fake.trees[BASE_B] = tree(undefined, false)
      const grant = await grantFixtureDependency(fake, 'landing-grant')
      const { toMerge } = await evaluateFake(fake)
      assert.deepEqual(
        toMerge.map(({ receipt }) => receipt.id),
        [grant.id],
        change,
      )

      const proof = fake.github.graphql
      fake.github.graphql = (async (...args: Parameters<typeof proof>) => {
        const result = await proof(...args)
        fake.calls.push('receipt proof')
        if (change === 'head') fake.prs[7].head.sha = OTHER
        if (change === 'base') fake.branches.main = BASE_B
        return result
      }) as typeof proof
      const merge = fake.merger.rest.pulls.merge
      fake.merger.rest.pulls.merge = async (input) => {
        fake.calls.push('merge attempt')
        return merge(input)
      }
      const start = fake.calls.length
      const log = core()
      await land({
        github: fake.github,
        merger: fake.merger,
        repo,
        queue: toMerge,
        core: log,
        policy,
      })
      const calls = fake.calls.slice(start)
      const finalCalls = calls.slice(calls.indexOf('receipt proof'))
      assert.deepEqual(finalCalls.slice(0, 2), ['receipt proof', 'pulls.get:7'], change)
      if (change === 'stable') {
        assert.deepEqual(finalCalls, [
          'receipt proof',
          'pulls.get:7',
          `commit:refs/heads/main:${BASE_A}`,
          'merge attempt',
        ])
        assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }])
      } else {
        if (change === 'base') {
          assert.deepEqual(finalCalls, [
            'receipt proof',
            'pulls.get:7',
            `commit:refs/heads/main:${BASE_B}`,
          ])
        }
        assert.ok(!finalCalls.includes('merge attempt'), change)
        assert.deepEqual(fake.merges, [], change)
        assert.deepEqual(
          log.warnings,
          [`${prTag(7)}: landing scope changed after authorization — merge refused.`],
          change,
        )
      }
    }
  },
)

function reviewedHistory(pr: Pull, timestamps: string[]) {
  return {
    repository: {
      fullDatabaseId: '1',
      pullRequest: {
        fullDatabaseId: String(pr.id),
        number: pr.number,
        headRefOid: pr.head.sha,
        timelineItems: { nodes: timestamps.map((createdAt) => ({ createdAt })) },
      },
    },
  }
}

const depsSnapshot = {
  repositoryId: 1,
  pullRequestId: 1007,
  pullRequest: 7,
  headSha: HEAD,
  baseSha: BASE_A,
  baseRef: 'main',
  authorId: DEPENDABOT_ID,
}

async function depsCase(runCase: (fixture: ReturnType<typeof depsFixture>) => Promise<void>) {
  const directory = temporaryDirectory('kit-deps-publication-')
  try {
    await runCase(depsFixture(directory.path))
  } finally {
    directory.dispose()
  }
}

function depsFixture(directory: string) {
  const fake = new Fake()
  fake.writerIdentity = 'machine'
  configureDepsPull(fake)
  fake.prs[7].labels = [{ name: 'deps-automerge' }]
  const jobs = workflowJobs(DEPS_WORKFLOW)
  const vars = { ...VALID_POLICY, CI_APP_ID: '12345' }
  const path = (id: string) => join(directory, id)
  const steps: ExprContext = { app: { outputs: { token: writerCredential } } }
  function externalStep(job: string, id: string) {
    const step = jobs[job].steps.find((entry) => entry.id === id || entry.name === id)
    assert.ok(step, `missing ${job} step ${id}`)
    return step
  }
  async function script(
    step: GateStep,
    id: string,
    context: ExprContext,
    payload: Record<string, unknown>,
    writer = fake.writer,
  ) {
    const source = stepSource(step)
    assert.ok(source)
    return runShipped(
      source,
      { vars, ...context },
      {
        eventName: 'workflow_run',
        payload,
        github: fake.github,
        outputFile: path(id),
        writer: (token) => {
          assert.equal(token, writerCredential)
          return writer
        },
      },
    )
  }
  // Seed the already-captured downstream boundary for pinned parity. The
  // completion receiver that now produces this snapshot is exercised separately.
  async function capture() {
    const withdrawal = await withdrawAuthorization({
      ...prAuthorization(fake),
      writer: fake.writer,
      operationId: 'deps-withdraw:99',
      reason: 'dependabot_evaluation',
    })
    await fake.writer.rest.issues.removeLabel({ ...repo, issue_number: 7, name: 'deps-automerge' })
    const snapshot = { ...depsSnapshot, previous: withdrawal.id }
    steps.cfg = { outputs: { enabled: 'true' } }
    steps.capture = { outputs: { snapshot: JSON.stringify(snapshot) } }
    return snapshot
  }

  async function captureWorkflowRun(sourceRun = depsRun) {
    fake.runs[HEAD] = [sourceRun]
    const event = depsCompletionEvent()
    const github = {
      event_name: 'workflow_run',
      ref: 'refs/heads/main',
      sha: BASE_A,
      run_attempt: 1,
      event,
    }
    const context = { github, needs: declaredNeeds(jobs.capture, {}) }
    assert.equal(guardOpen(jobs.capture.if, context), true)
    assertTrustedCheckout(jobs.capture, context, BASE_A)
    const cfg = await script(externalStep('capture', 'cfg'), 'cfg', { ...context, steps }, {})
    steps.cfg = { outputs: outputsFrom(path('cfg')) }
    assert.deepEqual(cfg.outputs, { enabled: 'true' })
    const step = externalStep('capture', 'capture')
    assert.equal(guardOpen(step.if, { steps }), true)
    const output = await script(step, 'capture', { ...context, steps }, event)
    steps.capture = { outputs: outputsFrom(path('capture')) }
    assert.deepEqual(output.outputs, outputsFrom(path('capture')))
    return output.outputs
  }
  function jobOutputs(job: string, steps: ExprContext) {
    const wiring = jobs[job].outputs
    assert.ok(wiring)
    return Object.fromEntries(
      Object.entries(wiring).map(([key, expression]) => [
        key,
        workflowValue(expression, { steps }),
      ]),
    )
  }
  function needs(
    job: 'evaluate' | 'publish',
    guardResult?: {
      outputs: Record<string, string>
      exitCode: number | null
    },
  ): ExprContext {
    // Job-level continuation reports success in needs but keeps the guard outcome.
    const outcome =
      guardResult === undefined ? 'skipped' : guardResult.exitCode === 0 ? 'success' : 'failure'
    const result =
      outcome === 'failure' && jobs.evaluate['continue-on-error'] === true ? 'success' : outcome
    return declaredNeeds(jobs[job], {
      capture: { result: 'success', outputs: jobOutputs('capture', steps) },
      evaluate: {
        result,
        outputs: jobOutputs('evaluate', {
          guard: { outputs: guardResult?.outputs ?? {}, outcome },
        }),
      },
    })
  }
  function guard(child: Parameters<typeof runGuard>[4]) {
    const step = externalStep('evaluate', 'guard')
    const context = {
      vars,
      needs: needs('evaluate'),
      github: { repository: 'kit/fixture', sha: BASE_A },
    }
    assert.equal(guardOpen(jobs.evaluate.if, context), true)
    assertTrustedCheckout(jobs.evaluate, context, BASE_A)
    const credential = fixtureCredential(DEPS_WORKFLOW, 'evaluate', 'guard', 'guard')
    const env = workflowEnv(DEPS_WORKFLOW, jobs.evaluate, step, context)
    assert.equal(env.GITHUB_TOKEN, credential)
    assert.ok(env.REPO && env.SNAPSHOT, 'guard needs repository and captured snapshot bindings')
    assert.ok(step.run)
    return runGuard(step.run, active.root, env.REPO, env.SNAPSHOT, child, credential)
  }
  async function publish(
    guardResult: { outputs: Record<string, string>; exitCode: number | null },
    writer = fake.writer,
  ) {
    const step = externalStep('publish', 'publish')
    const dependencies = needs('publish', guardResult)
    const context = {
      needs: dependencies,
      steps,
      github: { event: depsCompletionEvent(), sha: BASE_A },
    }
    assert.equal(guardOpen(jobs.publish.if, context), true)
    assert.equal(guardOpen(jobs.publish.if, context, true), false)
    assertTrustedCheckout(jobs.publish, context, BASE_A)
    assert.equal(
      guardOpen(jobs.publish.if, {
        needs: declaredNeeds(jobs.publish, { ...dependencies, evaluate: { result: 'failure' } }),
        steps,
      }),
      false,
    )
    return script(step, 'publish', context, {}, writer)
  }
  async function compensate() {
    const step = externalStep('publish', 'Withdraw possibly accepted failed publication')
    steps.publish = { outputs: outputsFrom(path('publish')) }
    const context = { steps, needs: needs('publish') }
    const required = guardOpen(step.if, context)
    assert.equal(guardOpen(step.if, context, true), required)
    if (required) await script(step, 'compensate', context, {})
    return required
  }
  return {
    capture,
    captureWorkflowRun,
    guard,
    publish,
    compensate,
    fake,
    output: (id: string) => outputsFrom(path(id)),
  }
}

candidateTest(
  'Dependabot completion captures the live snapshot and withdraws before removing the hint',
  async () => {
    for (const status of [undefined, 404, 403]) {
      await depsCase(async ({ captureWorkflowRun, fake, output }) => {
        const remove = fake.writer.rest.issues.removeLabel
        fake.writer.rest.issues.removeLabel = async (input) => {
          assert.match(fake.comments[7].at(-1)?.body ?? '', /deps-withdraw:99/)
          assert.deepEqual(output('capture'), {})
          await remove(input)
        }
        if (status === 404) fake.prs[7].labels = []
        if (status) fake.errors['remove-label:7'] = status
        if (status === 403) {
          await assert.rejects(captureWorkflowRun(), { status })
          assert.deepEqual(output('capture'), {})
        } else {
          const { snapshot } = await captureWorkflowRun()
          assert.deepEqual(JSON.parse(snapshot), {
            ...depsSnapshot,
            previous: fake.comments[7].at(-1)?.id,
          })
          assert.match(fake.comments[7].at(-1)?.body ?? '', /deps-withdraw:99/)
          assert.deepEqual(fake.prs[7].labels, [])
        }
      })
    }
  },
)

candidateTest(
  'Dependabot capture uses the live base ref even when the REST PR base SHA is stale',
  () =>
    depsCase(async ({ captureWorkflowRun, fake }) => {
      fake.prs[7].base.sha = STALE_BASE
      fake.branches.main = BASE_B
      fake.trees[BASE_B] = tree(undefined, false)
      const { snapshot } = await captureWorkflowRun()
      const withdrawal = await readAuthorization(prAuthorization(fake))
      assert.equal(withdrawal.reason, 'withdrawn')
      assert.equal(withdrawal.receipt?.record?.baseSha, BASE_B)
      assert.deepEqual(JSON.parse(snapshot), {
        ...depsSnapshot,
        baseSha: BASE_B,
        previous: withdrawal.receipt?.id,
      })
    }),
)

candidateTest(
  'Dependabot capture refuses a live base advance before withdrawal without writing',
  () =>
    depsCase(async ({ captureWorkflowRun, fake, output }) => {
      fake.trees[BASE_B] = tree(undefined, false)
      const resolveCommit = fake.github.rest.repos.getCommit
      fake.github.rest.repos.getCommit = async (input) => {
        const response = await resolveCommit(input)
        fake.branches.main = BASE_B
        return response
      }
      const comments = structuredClone(fake.comments[7])
      fake.writer.rest.issues.createComment = async () => assert.fail('unexpected withdrawal')
      await assert.rejects(captureWorkflowRun(), /authorization snapshot or predecessor changed/)
      assert.deepEqual(
        fake.calls.filter((call) => call.startsWith('commit:refs/heads/main:')),
        [`commit:refs/heads/main:${BASE_A}`, `commit:refs/heads/main:${BASE_B}`],
      )
      assert.deepEqual(output('capture'), {})
      assert.deepEqual(fake.comments[7], comments)
      assert.deepEqual(fake.prs[7].labels, [{ name: 'deps-automerge' }])
    }),
)

candidateTest(
  'Dependabot completion does not write or start its guard for an ineligible live PR',
  async () => {
    const mismatches: Record<string, (fake: Fake) => void> = {
      head: (fake) => {
        fake.prs[7].head.sha = OTHER
      },
      'base repository': (fake) => {
        const base = { ref: 'main', sha: BASE_A, repo: { id: 2 } }
        fake.prs[7].base = base
      },
      'head repository': (fake) => {
        fake.prs[7].head.repo.id = 2
      },
      author: (fake) => {
        fake.prs[7].user.id = 10
      },
    }
    for (const mismatch of [...Object.keys(mismatches), 'source attempt']) {
      await depsCase(async ({ captureWorkflowRun, fake, output }) => {
        mismatches[mismatch]?.(fake)
        const before = structuredClone(fake.comments[7])
        const capture = captureWorkflowRun({
          ...depsRun,
          run_attempt: mismatch === 'source attempt' ? 2 : 1,
        })
        if (mismatch === 'base repository') {
          await assert.rejects(capture, /Incomplete Dependabot PR base identity/)
        } else {
          assert.deepEqual(await capture, {}, mismatch)
        }
        assert.deepEqual(output('capture'), {}, mismatch)
        assert.deepEqual(fake.prs[7].labels, [{ name: 'deps-automerge' }], mismatch)
        assert.deepEqual(fake.comments[7], before, mismatch)
        assert.ok(!fake.calls.some((call) => /^(write|remove-label):/.test(call)), mismatch)
        assert.equal(
          guardOpen(workflowJobs(DEPS_WORKFLOW).evaluate.if, {
            needs: { capture: { result: 'success', outputs: { enabled: 'true' } } },
          }),
          false,
          mismatch,
        )
      })
    }
  },
)

test('shipped Dependabot guard passes immutable argv and writes complete result to GITHUB_OUTPUT', () =>
  depsCase(async ({ capture, guard }) => {
    const snapshot = await capture()
    const verdict = { ...snapshot, verdict: 'ALLOW', report: 'line one\nline two=✓' }
    const result = guard({ stdout: JSON.stringify(verdict), stderr: 'child diagnostic\n' })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, '')
    assert.deepEqual(result.outputs, { result: JSON.stringify(verdict) })
    const bytesBase64 = Buffer.from(`result=${JSON.stringify(verdict)}\n`).toString('base64')
    assert.deepEqual(result.journal, [
      { event: 'guard-child', argv: result.argv, reader: readerCredential },
      { event: 'guard-output-write', bytesBase64 },
    ])
    assert.equal(result.outputBytes, bytesBase64)
    assert.equal(result.stderr, 'child diagnostic\n')
    assert.deepEqual(result.argv, [
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '--no-install',
      'scripts/kit/check-deps-guard.ts',
      '--pr-evaluate',
      '--repo',
      'kit/fixture',
      '--repository-id',
      '1',
      '--pull-request-id',
      '1007',
      '--pr',
      '7',
      '--head',
      HEAD,
      '--base',
      BASE_A,
      '--base-ref',
      'main',
    ])
  }))

test('shipped Dependabot guard refuses invalid JSON, verdict, report and all six snapshot identifiers', () =>
  depsCase(async ({ capture, guard }) => {
    const snapshot = await capture()
    const verdict = { ...snapshot, verdict: 'WITHHOLD', report: '' }
    const cases = [
      '{malformed',
      JSON.stringify({ ...verdict, verdict: 'PASS' }),
      JSON.stringify({ ...verdict, report: 24 }),
      JSON.stringify({ ...verdict, report: 'r'.repeat(8001) }),
      ...['repositoryId', 'pullRequestId', 'pullRequest', 'headSha', 'baseSha', 'baseRef'].map(
        (key) => JSON.stringify({ ...verdict, [key]: 'wrong' }),
      ),
    ]
    for (const stdout of cases) {
      const result = guard({ stdout })
      assert.equal(result.exitCode, 1)
      assert.equal(result.stdout, '')
      assert.deepEqual(result.outputs, {})
      assert.match(result.stderr, /SyntaxError|Invalid guard result/)
    }
  }))

test('shipped Dependabot guard propagates nonzero and signalled children and shares a 65536-byte buffer across both streams', () =>
  depsCase(async ({ capture, guard }) => {
    const snapshot = await capture()
    const verdict = JSON.stringify({ ...snapshot, verdict: 'WITHHOLD', report: '✓' })
    const bufferBytes = 65536
    const stderr = 'é'.repeat(100)
    const full = verdict.padEnd(bufferBytes + verdict.length - Buffer.byteLength(verdict), ' ')
    const combined = full.slice(0, -Buffer.byteLength(stderr))
    for (const input of [
      { stdout: full, stderr: '' },
      { stdout: combined, stderr },
    ]) {
      const result = guard(input)
      assert.equal(result.exitCode, 0)
      assert.equal(result.outputs.result, verdict)
      assert.equal(result.stderr, input.stderr)
    }
    for (const [child, status] of [
      [{ stdout: verdict, exit: 37 }, 37],
      [{ stdout: verdict, signal: 'SIGTERM' }, 1],
      [{ stdout: `${full} `, linger: true }, 1],
      [{ stdout: `${combined} `, stderr, linger: true }, 1],
      [{ stderr: `${'é'.repeat(bufferBytes / 2)}!`, linger: true }, 1],
    ] as const) {
      const failed = guard(child)
      assert.equal(failed.exitCode, status)
      assert.deepEqual(failed.outputs, {})
      assert.equal(failed.stderr, 'stderr' in child ? child.stderr : '')
    }
  }))

test('Dependabot ALLOW orders attempted, grant, hint and paginated report cleanup before completed', () =>
  depsCase(async ({ capture, guard, publish, compensate, fake, output }) => {
    const snapshot = await capture()
    const impostor = fake.addComment(7, `${depsMarker}\nimpostor`, 'operator')
    for (let i = 0; i < 100; i++) fake.addComment(7, 'ordinary', 'operator')
    const oldReport = fake.addComment(7, `${depsMarker}\nold report`)
    const result = guard({ stdout: JSON.stringify({ ...snapshot, verdict: 'ALLOW', report: '' }) })
    assert.equal(result.exitCode, 0)
    const issues = fake.writer.rest.issues
    const writer = {
      rest: {
        issues: {
          ...issues,
          createComment: async (params: Parameters<typeof issues.createComment>[0]) => {
            assert.deepEqual(output('publish'), { attempted: 'true' })
            return issues.createComment(params)
          },
          addLabels: async (params: Parameters<typeof issues.addLabels>[0]) => {
            assert.deepEqual(output('publish'), { attempted: 'true' })
            assert.match(fake.comments[7].at(-1)?.body ?? '', /deps-grant:99/)
            return issues.addLabels(params)
          },
          deleteComment: async (params: Parameters<typeof issues.deleteComment>[0]) => {
            assert.deepEqual(output('publish'), { attempted: 'true' })
            assert.deepEqual(fake.prs[7].labels, [{ name: 'deps-automerge' }])
            assert.equal(params.comment_id, oldReport.id)
            return issues.deleteComment(params)
          },
        },
      },
    }
    await publish(result, writer)
    assert.deepEqual(Object.entries(output('publish')), [
      ['attempted', 'true'],
      ['completed', 'true'],
    ])
    assert.ok(fake.comments[7].includes(impostor))
    assert.ok(!fake.comments[7].includes(oldReport))
    assert.equal((await readAuthorization(prAuthorization(fake))).allowed, true)
    assert.equal(await compensate(), false)
  }))

test('Dependabot WITHHOLD updates only its own paginated report and does not attempt a grant', () =>
  depsCase(async ({ capture, guard, publish, compensate, fake, output }) => {
    const snapshot = await capture()
    const impostor = fake.addComment(7, `${depsMarker}\nimpostor`, 'operator')
    for (let i = 0; i < 100; i++) fake.addComment(7, 'ordinary', 'operator')
    const original = fake.addComment(7, `${depsMarker}\nold report`)
    const result = guard({
      stdout: JSON.stringify({ ...snapshot, verdict: 'WITHHOLD', report: 'new report' }),
    })
    assert.equal(result.exitCode, 0)
    const publication = await publish(result)
    assert.equal(fake.comments[7].at(-1)?.id, original.id)
    assert.equal(original.body, `${depsMarker}\nnew report`)
    assert.equal(impostor.body, `${depsMarker}\nimpostor`)
    assert.deepEqual(publication.warnings, [
      'deps-guard WITHHOLD — see the informational PR comment.',
    ])
    assert.deepEqual(output('publish'), { completed: 'true' })
    assert.equal((await readAuthorization(prAuthorization(fake))).reason, 'withdrawn')
    assert.equal(await compensate(), false)
  }))

test('Dependabot missing guard result creates the fallback report, not an authorization', () =>
  depsCase(async ({ capture, guard, publish, compensate, fake, output }) => {
    await capture()
    const impostor = fake.addComment(7, `${depsMarker}\nimpostor`, 'operator')
    const result = guard({ exit: 1 })
    assert.equal(result.exitCode, 1)
    assert.deepEqual(result.outputs, {})
    const publication = await publish(result)
    const report = fake.comments[7].at(-1)
    assert.ok(report?.body.startsWith(`${depsMarker}\n### Dependabot authorization withheld`))
    assert.equal(impostor.body, `${depsMarker}\nimpostor`)
    assert.deepEqual(publication.warnings, [
      'deps-guard WITHHOLD — see the informational PR comment.',
    ])
    assert.deepEqual(output('publish'), { completed: 'true' })
    assert.equal((await readAuthorization(prAuthorization(fake))).reason, 'withdrawn')
    assert.equal(await compensate(), false)
  }))

test('Dependabot publish rejects a mismatched result before attempting any mutation', () =>
  depsCase(async ({ capture, publish, compensate, fake, output }) => {
    const snapshot = await capture()
    const count = fake.comments[7].length
    await assert.rejects(
      publish({
        exitCode: 0,
        outputs: {
          result: JSON.stringify({ ...snapshot, headSha: OTHER, verdict: 'ALLOW', report: '' }),
        },
      }),
      /Invalid or mismatched guard result/,
    )
    assert.equal(fake.comments[7].length, count)
    assert.deepEqual(output('publish'), {})
    assert.equal(await compensate(), false)
  }))

candidateTest(
  'Dependabot compensates its own accepted grant without duplicating a committed withdrawal',
  () =>
    depsCase(async ({ capture, guard, publish, compensate, fake, output }) => {
      const snapshot = await capture()
      fake.errors['add-labels:7'] = 503
      const result = guard({
        stdout: JSON.stringify({ ...snapshot, verdict: 'ALLOW', report: '' }),
      })
      assert.equal(result.exitCode, 0)
      await assert.rejects(publish(result), { status: 503 })
      assert.deepEqual(output('publish'), { attempted: 'true' })
      const grant = await readAuthorization(prAuthorization(fake))
      assert.equal(grant.allowed, true)
      assert.equal(grant.receipt?.operationId, 'deps-grant:99')
      const before = fake.comments[7].length
      fake.errors['comments:7:1'] = 503
      await assert.rejects(compensate(), { status: 503 })
      assert.equal(fake.comments[7].length, before)
      delete fake.errors['comments:7:1']
      const create = fake.writer.rest.issues.createComment
      let attempts = 0
      fake.writer.rest.issues.createComment = async (input) => {
        attempts++
        await create(input)
        throw new Error('lost withdrawal response')
      }
      assert.equal(await compensate(), true)
      assert.deepEqual(output('compensate'), {})
      const state = await readAuthorization(prAuthorization(fake))
      assert.equal(state.reason, 'withdrawn')
      assert.equal(state.receipt?.operationId, 'deps-revoke:publication:99')
      assert.equal(state.receipt?.record?.previous, grant.receipt?.id)
      assert.equal(await compensate(), true)
      assert.equal(attempts, 1)
      assert.equal(fake.comments[7].length, before + 1)
    }),
)

candidateTest(
  'Dependabot compensation does not withdraw a grant from another publication or scope',
  async () => {
    for (const change of ['unaccepted', 'replaced', 'head moved', 'base moved'] as const) {
      await depsCase(async ({ capture, guard, publish, compensate, fake }) => {
        const snapshot = await capture()
        const failureKey = change === 'unaccepted' ? 'write:7' : 'add-labels:7'
        fake.errors[failureKey] = 503
        const result = guard({
          stdout: JSON.stringify({ ...snapshot, verdict: 'ALLOW', report: '' }),
        })
        await assert.rejects(publish(result))
        delete fake.errors[failureKey]

        let laterGrantId: number | undefined
        switch (change) {
          case 'head moved':
            fake.prs[7].head.sha = OTHER
            break
          case 'base moved':
            fake.branches.main = BASE_B
            fake.trees[BASE_B] = tree(undefined, false)
            break
          case 'unaccepted':
          case 'replaced':
            laterGrantId = (await grantFixtureDependency(fake, 'deps-grant:100')).id
            break
        }
        const before = structuredClone(fake.comments[7])
        assert.equal(await compensate(), true, change)
        assert.deepEqual(fake.comments[7], before, change)
        if (laterGrantId !== undefined) {
          const authority = await readAuthorization(prAuthorization(fake))
          assert.equal(authority.allowed, true, change)
          assert.equal(authority.receipt?.id, laterGrantId, change)
        }
      })
    }
  },
)

candidateTest(
  'a delayed Dependabot compensation record does not disarm the newer grant',
  async () => {
    const fake = new Fake()
    configureDepsPull(fake)
    fake.writerIdentity = 'machine'
    fake.comments[7] = []
    const old = await grantFixtureDependency(fake, 'deps-grant:99')
    const replacement = await grantFixtureDependency(fake, 'deps-grant:100')
    assert.ok(old.record && replacement.record)
    assert.equal(replacement.record.previous, old.id)
    fake.addComment(
      7,
      render({
        ...old.record,
        kind: 'withdraw',
        lane: 'all',
        source: 'revoke',
        operationId: 'deps-revoke:publication:99',
        previous: old.id,
        evidence: 'failed_dependabot_publication',
      }),
    )
    const authority = await readAuthorization(prAuthorization(fake))
    assert.equal(authority.allowed, true)
    assert.equal(authority.receipt?.id, replacement.id)
  },
)

test('guard file-command journal preserves repeated writes across the actual process boundary', async () => {
  assertGuardJournalIsolation()
})

test('shipped gate commands replace github-script clients for both workflow roles', async () => {
  const steps = [WORKFLOW, DEPS_WORKFLOW].flatMap((workflow) =>
    Object.values(workflowJobs(workflow)).flatMap(({ steps }) => steps),
  )
  const actions = steps.filter((step) => step.uses?.startsWith('actions/github-script@'))
  assert.deepEqual(actions, [])
  assert.deepEqual(
    steps
      .flatMap(({ run }) =>
        run && literalGateCommand(run) ? [literalGateCommand(run)?.command] : [],
      )
      .sort(),
    [
      'deps-capture',
      'deps-config',
      'deps-evaluate',
      'deps-publish',
      'deps-withdraw-failed',
      'evaluate',
      'land',
      'preflight',
      'reconcile-reviewed',
    ],
  )
})

test('base and head declaration reads overlap before the deferred base response settles', async () => {
  const fake = new Fake()
  const ordering: string[] = []
  fake.beforeContent = (ref, path) => {
    if (path !== MARKER) return
    if (ref === HEAD) {
      ordering.push('head invoked')
      return
    }
    if (ref !== BASE_A) return
    ordering.push('base invoked')
    const { promise, resolve } = Promise.withResolvers<void>()
    queueMicrotask(() => {
      ordering.push('base settled')
      resolve()
    })
    return promise
  }
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 1)
  assert.deepEqual(ordering, ['base invoked', 'head invoked', 'base settled'])
})

test('always merge summary reports real queue and unreadable outputs on success, failure and cancellation', async () => {
  const files = temporaryDirectory('kit-merge-workflow-chain-')
  try {
    const fake = pair()
    const evaluated = await runEvaluateWrapper(fake, join(files.path, 'evaluate'))
    fake.mergeStatuses[7] = 403
    const mergeFile = join(files.path, 'merge')
    await runMergeWrapper(fake, evaluated, mergeFile)
    const merged = outputsFrom(mergeFile)
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
    assert.equal(runFinalStep(JSON.parse(evaluated.unreadable), merged.unreadable).exitCode, 1)
    const steps = {
      evaluate: { outcome: 'success', outputs: evaluated },
      merge: { outputs: merged },
    }
    const configured = `## Merge on Green\n\n- **kit-ci:** App ID configured\n- Candidates: \`${evaluated.to_merge}\`\n- Held, unreadable: evaluate=\`${evaluated.unreadable}\` merge=\`${merged.unreadable}\`\n`
    const hints = '- Reviewed hints: candidates=`[]`, token=not run, reconciliation=not run\n'
    assert.equal(runSummary(steps, true), configured + hints)
    assert.equal(runSummary(steps, true, false, true), configured + hints)
    assert.equal(
      runSummary({ evaluate: { outcome: 'failure' } }, false, true, true),
      '## Merge on Green\n\n- **kit-ci:** **not configured** (auto-merge OFF — operator-authorized merge after normal admission)\n- Setup: `docs/kit/ci-app-setup.md`\n- Evaluation: failure\n- Held, unreadable: evaluate=`[]` merge=`[]`\n' +
        hints,
    )
  } finally {
    files.dispose()
  }
})

function injectFailure(
  fake: Fake,
  failureKey: string,
  failure: (typeof transportDecisionFailures)[number],
) {
  const attempted: string[] = []
  const fail = fake.fail.bind(fake)
  fake.fail = (key) => {
    attempted.push(key)
    fail(key)
  }
  fake.errors[failureKey] = Object.assign(
    new Error(
      `pinned transport ${failure.kind}`,
      failure.kind === 'network' ? { cause: new Error('socket closed') } : undefined,
    ),
    { status: failure.status },
  )
  return attempted
}

const prTag = (number: number) => `PR #${number}`
const afterAttempt = (attempts: string[], key: string) => attempts.slice(attempts.indexOf(key) + 1)

function writeFailure(failure: (typeof transportDecisionFailures)[number], attempts: string[]) {
  const ambiguous = failure.status >= 500
  assert.equal(
    afterAttempt(attempts, 'write:7').filter((attempt) => attempt === 'comments:7:1').length,
    Number(ambiguous),
  )
}

function expectedWriteFailure(error: unknown, failure: (typeof transportDecisionFailures)[number]) {
  return failure.status >= 500
    ? error instanceof Error && error.message === 'ambiguous authorization write'
    : expectedStatus(error, failure.status)
}

function expectedStatus(error: unknown, status: number) {
  return error instanceof Error && 'status' in error && error.status === status
}

test('403, 429, 503 and socket failures during evaluation hold one candidate and do not retry the read', async () => {
  for (const failure of transportDecisionFailures) {
    const fake = pair()
    const key = `checks:${HEAD}`
    const attempted = injectFailure(fake, key, failure)
    const selected = await evaluateFake(fake)
    assert.deepEqual(selected.unreadable, [prTag(7)])
    assert.deepEqual(
      selected.toMerge.map(({ number }) => number),
      [8],
    )
    assert.equal(attempted.filter((value) => value === key).length, 1)
    assert.equal(attempted.includes(`status:${HEAD}`), false)
    assert.deepEqual(fake.merges, [])
  }
})

test('403, 429, 503 and socket failures at App merge hold one candidate without retry or a fresh read', async () => {
  for (const failure of transportDecisionFailures) {
    const fake = pair()
    const selected = await evaluateFake(fake)
    const key = 'merge:7'
    const attempted = injectFailure(fake, key, failure)
    const { outputs } = await runMergeWrapper(fake, selected.toMerge)
    assert.deepEqual(JSON.parse(outputs.unreadable), [prTag(7)])
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
    assert.equal(attempted.filter((value) => value === key).length, 1)
    assert.equal(afterAttempt(attempted, key).includes('pulls.get:7'), false)
  }
})

candidateTest(
  '403, 429, 503 and socket failures at Dependabot grant stop publication without another write',
  async () => {
    for (const failure of transportDecisionFailures) {
      await depsCase(async ({ capture, guard, publish, compensate, fake, output }) => {
        const snapshot = await capture()
        const count = fake.comments[7].length
        const key = 'write:7'
        const attempted = injectFailure(fake, key, failure)
        const result = guard({
          stdout: JSON.stringify({ ...snapshot, verdict: 'ALLOW', report: '' }),
        })
        await assert.rejects(publish(result), (error: unknown) =>
          expectedWriteFailure(error, failure),
        )
        writeFailure(failure, attempted)
        assert.deepEqual(output('publish'), { attempted: 'true' })
        assert.equal(attempted.filter((value) => value === key).length, 1)
        assert.ok(!attempted.includes('add-labels:7'))
        assert.equal(fake.comments[7].length, count)
        assert.deepEqual(fake.prs[7].labels, [])
        delete fake.errors[key]
        assert.equal(await compensate(), true)
        assert.equal(fake.comments[7].length, count)
        assert.equal((await readAuthorization(prAuthorization(fake))).allowed, false)
      })
    }
  },
)

test('Dependabot confirms a committed grant after socket loss without replaying the write', () =>
  depsCase(async ({ capture, guard, publish, compensate, fake, output }) => {
    const snapshot = await capture()
    const result = guard({ stdout: JSON.stringify({ ...snapshot, verdict: 'ALLOW', report: '' }) })
    const failure = transportDecisionFailures.find(({ kind }) => kind === 'network')
    assert.ok(failure)
    const count = fake.comments[7].length
    const key = 'write:7'
    let attempts = 0
    const create = fake.writer.rest.issues.createComment
    fake.writer.rest.issues.createComment = async (params) => {
      attempts++
      await create(params)
      fake.errors[key] = Object.assign(
        new Error('lost response', { cause: new Error('socket closed') }),
        { status: failure.status },
      )
      fake.fail(key)
      throw new Error('socket loss fixture must throw')
    }
    await publish(result)
    assert.equal(attempts, 1)
    assert.equal(fake.comments[7].length, count + 1)
    assert.deepEqual(output('publish'), { attempted: 'true', completed: 'true' })
    assert.equal((await readAuthorization(prAuthorization(fake))).allowed, true)
    assert.equal(await compensate(), false)
  }))

candidateTest(
  'workflow bindings preserve the retained wakeups and trusted checkout, App, and guard scopes',
  async () => {
    for (const file of [WORKFLOW, DEPS_WORKFLOW]) {
      const config = workflow(file)
      const triggers = triggerInventory(config.on)
      assert.deepEqual(
        Object.keys(triggers).sort(),
        file === WORKFLOW
          ? ['issue_comment', 'push', 'status', 'workflow_dispatch', 'workflow_run']
          : ['workflow_run'],
      )
      assert.deepEqual(triggers.workflow_run, {
        workflows: file === WORKFLOW ? ['CI', 'Product CI'] : ['CI'],
        types: ['completed'],
      })
      if (file === WORKFLOW) {
        assert.deepEqual(triggers.push, { branches: ['main', 'staging'] })
        assert.deepEqual(triggers.issue_comment, { types: ['created'] })
        assert.deepEqual(dependencyNames(config.jobs['merge-on-green']), ['preflight'])
      }
      for (const job of Object.values(workflowJobs(file))) {
        assertRuntimeSetup(job)
        const inventory = jobBindingInventory(file, job)
        for (const [, pinnedAction] of inventory.actionPins)
          assert.match(pinnedAction ?? '', /@[a-f0-9]{40}$/, 'workflow action must be pinned')
      }
    }
    const { capture } = workflowJobs(DEPS_WORKFLOW)
    const bot = (
      id: number,
      receiverAttempt: number,
      sourceAttempt: number,
      branch = depsRun.head_branch,
    ) => ({
      github: {
        event_name: 'workflow_run',
        ref: 'refs/heads/main',
        run_attempt: receiverAttempt,
        event: {
          ...depsCompletionEvent(),
          workflow_run: {
            ...depsRun,
            actor: { id },
            run_attempt: sourceAttempt,
            head_branch: branch,
          },
        },
      },
    })
    assert.equal(guardOpen(capture.if, bot(DEPENDABOT_ID, 1, 1)), true)
    assert.equal(guardOpen(capture.if, bot(DEPENDABOT_ID, 2, 1)), false)
    assert.equal(guardOpen(capture.if, bot(DEPENDABOT_ID, 1, 2)), false)
    assert.equal(guardOpen(capture.if, bot(10, 1, 1)), true)
    assert.equal(guardOpen(capture.if, bot(10, 1, 1, 'feature')), false)
  },
)

test('a prioritised conflicted PR logs the initial eligibility reason and does not enter the queue', async () => {
  const fake = new Fake()
  fake.prs[7].mergeable = false
  fake.prs[7].labels = []
  const log = core()
  const result = await evaluate({
    github: fake.github,
    repo,
    payload: { inputs: { pr: '7' } },
    core: log,
    policy,
  })
  assert.deepEqual(result, { toMerge: [], unreadable: [] })
  assert.ok(log.lines.includes(`${prTag(7)}: conflict — skip.`))
  assert.deepEqual(fake.merges, [])
})

test('independently produced omp-build v1 grant lands only while canonical and current', async () => {
  const {
    comments: [grant, withdrawal],
  } = externalReceipts
  for (const variant of ['accepted', 'tampered', 'withdrawn'] as const) {
    const fake = new Fake()
    fake.comments[7] = [structuredClone(grant)]
    // An extra byte keeps the JSON valid but invalidates the canonical body.
    if (variant === 'tampered') fake.comments[7][0].body += ' '
    if (variant === 'withdrawn') fake.comments[7].push(structuredClone(withdrawal))
    const authorization = await readAuthorization(prAuthorization(fake))
    assert.equal(authorization.allowed, variant === 'accepted')
    if (variant === 'withdrawn') assert.equal(authorization.reason, 'withdrawn')
    const { toMerge } = await evaluateFake(fake)
    assert.deepEqual(
      toMerge.map(({ number, sha, receipt: { id, body } }) => ({
        number,
        sha,
        receipt: { id, body },
      })),
      variant === 'accepted'
        ? [{ number: 7, sha: HEAD, receipt: { id: grant.id, body: grant.body } }]
        : [],
    )
    await landFake(fake, toMerge)
    assert.deepEqual(fake.merges, variant === 'accepted' ? [{ number: 7, sha: HEAD }] : [])
  }
})

cases.push(...candidateCases)
test('candidate HTTP client replays pinned github-script wire and refuses cross-origin Link', async () => {
  await checkWireReplay()
})

test(
  'candidate HTTP client follows pinned NO_PROXY rules for real proxy requests',
  checkPinnedProxy,
)

function jsonReply(value: unknown, status = 200) {
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }
}

function commentProof(fake: Fake, body: string) {
  const {
    variables: { ids },
  } = JSON.parse(body) as { variables: { ids: string[] } }
  return jsonReply({
    data: {
      nodes: ids.map((id) => {
        const comment = fake.comments[7].find(({ node_id }) => node_id === id)
        assert.ok(comment)
        return {
          __typename: 'IssueComment',
          id,
          fullDatabaseId: String(comment.id),
          lastEditedAt: null,
          repository: { fullDatabaseId: '1' },
          pullRequest: { fullDatabaseId: '1007', number: 7 },
        }
      }),
    },
  })
}

const reviewedReconciliationCases = [
  'head advanced',
  'no receipt',
  'same-head lifecycle',
  'fresh receipt',
  'label already absent',
] as const

function staleReviewedFixture(variant: (typeof reviewedReconciliationCases)[number]) {
  const fake = new Fake()
  if (variant === 'head advanced' || variant === 'fresh receipt') {
    fake.prs[7].head.sha = OTHER
  } else if (variant === 'no receipt') {
    fake.comments[7] = []
  } else {
    fake.reviewedHistory = ['2026-01-01T00:01:00Z']
  }
  return fake
}

function reviewedProof(fake: Fake, body: string, countHistoryRead: () => void) {
  const { query, variables } = JSON.parse(body)
  if (!/\bquery MergeGateReviewedHistory\b/.test(query)) return commentProof(fake, body)
  assert.deepEqual(variables, { ...repo, number: 7 })
  assert.match(query, /timelineItems\(last: 1,/)
  for (const event of [
    'REOPENED',
    'HEAD_REF_FORCE_PUSHED',
    'HEAD_REF_DELETED',
    'HEAD_REF_RESTORED',
  ]) {
    assert.ok(query.includes(`${event}_EVENT`), event)
  }
  countHistoryRead()
  return jsonReply({ data: reviewedHistory(fake.prs[7], fake.reviewedHistory) })
}

test('literal reconciliation removes only a still-stale reviewed label using its own App token', async () => {
  const job = workflowJobs(WORKFLOW)['merge-on-green']
  const evaluate = job.steps.find(({ id }) => id === 'evaluate')
  const hintsApp = job.steps.find(({ id }) => id === 'hints_app')
  const reconcile = job.steps.find(({ id }) => id === 'reconcile')
  const evaluateSource = stepSource(evaluate)
  const reconcileSource = stepSource(reconcile)
  assert.ok(evaluate && hintsApp && reconcile && evaluateSource && reconcileSource)
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(hintsApp.with ?? {}).filter(([key]) => key.startsWith('permission-')),
    ),
    { 'permission-pull-requests': 'write' },
  )
  const baseContext = completionContext({ ...VALID_POLICY, CI_APP_ID: 'fixture-app' })
  const context = {
    ...baseContext,
    env: jobEnv(job, baseContext),
    secrets: { GITHUB_TOKEN: readerCredential },
  }
  for (const variant of reviewedReconciliationCases) {
    const fake = staleReviewedFixture(variant)
    const pr = fake.prs[7]
    const root = '/repos/kit/fixture'
    const label = `${root}/issues/7/labels/reviewed`
    let historyReads = 0
    const deletes: string[] = []
    const api = await wireServer(({ method, url, headers, body }) => {
      const path = decodeURIComponent(new URL(url).pathname)
      const token = method === 'DELETE' ? writerCredential : readerCredential
      assert.equal(headers.authorization, `token ${token}`)
      if (method === 'POST' && path === '/graphql') {
        return reviewedProof(fake, body, () => {
          historyReads++
        })
      }
      if (method === 'DELETE' && path === label) {
        deletes.push(path)
        pr.labels = []
        return { status: 204 }
      }
      assert.equal(method, 'GET', `unexpected write to ${path}`)
      switch (path) {
        case root:
          return jsonReply({ id: 1 })
        case `${root}/pulls`:
          return jsonReply([pr])
        case `${root}/pulls/7`:
          return jsonReply(pr)
        case `${root}/issues/7/comments`:
          return jsonReply(fake.comments[7])
        case `${root}/commits/refs/heads/main`:
          return jsonReply({ sha: BASE_A })
        case `${root}/commits/${pr.head.sha}`:
          return jsonReply({ sha: pr.head.sha })
        default:
          assert.fail(`unexpected reconciliation API request: ${method} ${path}`)
      }
    })
    try {
      const apiEnv = { GITHUB_API_URL: api.origin }
      const evaluated = await runLiteralWorkflow(
        active.root,
        evaluateSource,
        'workflow_run',
        context.github.event,
        { ...apiEnv, ...workflowEnv(WORKFLOW, job, evaluate, context) },
      )
      api.assertHealthy()
      assert.equal(evaluated.exitCode, 0, evaluated.stdout || evaluated.stderr)
      assert.deepEqual(evaluated.outputs, {
        to_merge: '[]',
        unreadable: '[]',
        stale_reviewed: '[7]',
      })
      if (variant === 'fresh receipt') {
        fake.commentTime = '2026-01-01T00:02:00Z'
        const input = prAuthorization(fake)
        await issueAuthorization({
          ...input,
          writer: fake.writer,
          snapshot: await captureAuthorization(input),
          lane: 'reviewed',
          source: 'manual',
          evidence: 'fresh review',
          operationId: 'fresh-review',
        })
      }
      const before = structuredClone(fake.comments[7])
      if (variant === 'label already absent') pr.labels = []
      const reconcileContext = {
        ...context,
        steps: {
          evaluate: { outputs: evaluated.outputs, outcome: 'success' },
          hints_app: { outputs: { token: writerCredential }, outcome: 'success' },
        },
      }
      assert.equal(guardOpen(hintsApp.if, reconcileContext), true)
      assert.equal(guardOpen(reconcile.if, reconcileContext), true)
      assert.equal(guardOpen(reconcile.if, reconcileContext, true), false)
      const result = await runLiteralWorkflow(
        active.root,
        reconcileSource,
        'workflow_run',
        context.github.event,
        { ...apiEnv, ...workflowEnv(WORKFLOW, job, reconcile, reconcileContext) },
      )
      api.assertHealthy()
      assert.equal(result.exitCode, 0, result.stdout || result.stderr)
      assert.deepEqual(fake.comments[7], before)
      const keep = variant === 'fresh receipt' || variant === 'label already absent'
      assert.deepEqual(deletes, keep ? [] : [label], variant)
      const expectedHistoryReads: Partial<Record<typeof variant, number>> = {
        'same-head lifecycle': 2,
        'fresh receipt': 1,
        'label already absent': 1,
      }
      assert.equal(historyReads, expectedHistoryReads[variant] ?? 0, variant)
    } finally {
      api.dispose()
    }
  }
})

function observeLandingApi() {
  const events: string[] = []
  function invoke(
    object: object,
    method: (...args: never[]) => unknown,
    name: string,
    args: unknown[],
  ) {
    const operation = name === 'read.graphql' ? String(args[0]).match(/\bquery\s+(\w+)/)?.[1] : null
    const label = operation ? `${name}.${operation}` : name
    events.push(`${label}:invoke`)
    let result: unknown
    try {
      result = Reflect.apply(method, object, args)
    } catch (error) {
      events.push(`${label}:settle`)
      throw error
    }
    const settle = (response: unknown) => {
      events.push(`${label}:settle`)
      return response
    }
    return result instanceof Promise
      ? result.then(settle, (error) => {
          events.push(`${label}:settle`)
          throw error
        })
      : settle(result)
  }
  function wrap<T extends object>(target: T, prefix: string): T {
    return new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver)
        if (typeof key !== 'string') return value
        const name = `${prefix}.${key}`
        if (typeof value === 'function')
          return (...args: unknown[]) =>
            invoke(object, value as (...args: never[]) => unknown, name, args)
        return value && typeof value === 'object' ? wrap(value, name) : value
      },
    })
  }
  return { events, wrap }
}

test('reviewed landing rechecks the PR after lifecycle history without reading the base SHA again', async () => {
  for (const retarget of [false, true]) {
    const fake = new Fake()
    const { toMerge } = await evaluateFake(fake)
    assert.deepEqual(
      toMerge.map(({ number, sha }) => [number, sha]),
      [[7, HEAD]],
    )
    const graphql = fake.github.graphql
    fake.github.graphql = (async (...args: Parameters<typeof graphql>) => {
      const response = await graphql(...args)
      if (retarget && /\bquery MergeGateReviewedHistory\b/.test(args[0])) {
        fake.prs[7].base.ref = 'staging'
      }
      return response
    }) as typeof graphql

    const { events, wrap } = observeLandingApi()
    const reader = wrap(fake.github, 'read')
    const merger = wrap(fake.merger, 'merger')
    const log = core()
    const result = await land({
      github: reader,
      merger,
      repo,
      queue: toMerge,
      core: log,
      policy,
    })
    assert.deepEqual(events, [
      'read.rest.pulls.get:invoke',
      'read.rest.pulls.get:settle',
      'read.rest.repos.getCommit:invoke',
      'read.rest.repos.getCommit:settle',
      'read.rest.checks.listForRef:invoke',
      'read.rest.checks.listForRef:settle',
      'read.rest.repos.getCombinedStatusForRef:invoke',
      'read.rest.repos.getCombinedStatusForRef:settle',
      'read.rest.repos.getCommit:invoke',
      'read.rest.repos.getCommit:invoke',
      'read.rest.repos.getCommit:settle',
      'read.rest.repos.getCommit:settle',
      'read.rest.repos.getContent:invoke',
      'read.rest.repos.getContent:invoke',
      'read.rest.repos.getContent:invoke',
      'read.rest.repos.getContent:invoke',
      'read.rest.repos.getContent:settle',
      'read.rest.repos.getContent:settle',
      'read.rest.repos.getContent:settle',
      'read.rest.repos.getContent:settle',
      'read.rest.repos.get:invoke',
      'read.rest.pulls.get:invoke',
      'read.rest.repos.get:settle',
      'read.rest.pulls.get:settle',
      'read.rest.repos.getCommit:invoke',
      'read.rest.repos.getCommit:settle',
      'read.rest.issues.listComments:invoke',
      'read.rest.issues.listComments:settle',
      'read.graphql:invoke',
      'read.graphql:settle',
      'read.graphql.MergeGateReviewedHistory:invoke',
      'read.graphql.MergeGateReviewedHistory:settle',
      'read.rest.pulls.get:invoke',
      'read.rest.pulls.get:settle',
      ...(retarget ? [] : ['merger.rest.pulls.merge:invoke', 'merger.rest.pulls.merge:settle']),
    ])
    assert.deepEqual(result, { stale: [], stacked: [], unreadable: [] })
    assert.deepEqual(fake.merges, retarget ? [] : [{ number: 7, sha: HEAD }])
    assert.deepEqual(
      log.warnings,
      retarget ? [`${prTag(7)}: landing scope changed after authorization — merge refused.`] : [],
    )
  }
})

test('landing uses the validated PR when the stack is dissolved or replaced', async () => {
  for (const stack of [null, { number: 51 }]) {
    const fake = new Fake()
    fake.prs[7].stack = { number: 50 }
    const { toMerge } = await evaluateFake(fake)
    const graphql = fake.github.graphql
    fake.github.graphql = (async (...args: Parameters<typeof graphql>) => {
      const response = await graphql(...args)
      if (/\bquery MergeGateReviewedHistory\b/.test(args[0])) fake.prs[7].stack = stack
      return response
    }) as typeof graphql

    const { outputs, failures, warnings } = await runMergeWrapper(fake, toMerge)
    assert.deepEqual(fake.merges, stack ? [] : [{ number: 7, sha: HEAD }])
    assert.equal(outputs.unreadable, '[]')
    assert.equal(failures.length, stack ? 1 : 0)
    const commands = warnings.flatMap((line) => line.match(/gh stack unstack \d+/g) ?? [])
    assert.deepEqual(commands, stack ? ['gh stack unstack 51'] : [])
  }
})

test('a same-head lifecycle change between evaluate and land refuses the queued reviewed receipt', async () => {
  const fake = new Fake()
  const selected = await evaluateFake(fake)
  assert.equal(selected.toMerge.length, 1)
  assert.equal('staleReviewed' in selected, false)
  fake.reviewedHistory = [fake.comments[7][0].created_at]
  assert.deepEqual(await landFake(fake, selected.toMerge), {
    stale: [],
    stacked: [],
    unreadable: [],
  })
  assert.deepEqual(fake.merges, [])
  assert.deepEqual(await evaluateFake(fake), { toMerge: [], unreadable: [], staleReviewed: [7] })
})

test('unreadable reviewed lifecycle history holds without proposing label removal', async () => {
  const fake = new Fake()
  fake.errors['reviewed-history:7'] = 503
  assert.deepEqual(await evaluateFake(fake), { toMerge: [], unreadable: [prTag(7)] })
  assert.ok(!fake.calls.includes(`checks:${HEAD}`))
})

test('literal eligible preflight records outputs before reading its authenticated comment', async () => {
  const { preflight } = workflowJobs(WORKFLOW)
  const step = preflight.steps.find(({ id }) => id === 'validate')
  const source = stepSource(step)
  assert.ok(step && source)
  for (const identity of ['operator', 'machine'] as const) {
    const fake = new Fake()
    const [{ body }] = fake.comments[7]
    fake.comments[7] = []
    const receipt = fake.addComment(7, body, identity)
    const { payload } = prComment(fake)
    const files = temporaryDirectory('kit-preflight-outputs-')
    const output = join(files.path, 'preflight')
    const api = await wireServer(({ method, url, headers }) => {
      assert.deepEqual(outputsFrom(output), { enabled: 'true', policy_ready: 'true' })
      assert.equal(headers.authorization, `token ${readerCredential}`)
      assert.equal(method, 'GET')
      const { pathname, searchParams } = new URL(url)
      // GitHub can hide the App on a single-comment read while the list exposes it.
      if (pathname === `/repos/kit/fixture/issues/comments/${receipt.id}`)
        return jsonReply({
          ...receipt,
          issue_url: payload.issue.url,
          performed_via_github_app: null,
        })
      if (pathname === '/repos/kit/fixture/issues/7/comments') {
        assert.equal(searchParams.get('since'), receipt.created_at)
        return jsonReply([receipt])
      }
      assert.equal(pathname, '/repos/kit/fixture/pulls/7')
      return jsonReply(fake.prs[7])
    })
    try {
      const context = {
        vars: { ...VALID_POLICY, CI_APP_ID: 'fixture-app' },
        secrets: { GITHUB_TOKEN: readerCredential },
      }
      const result = await runLiteralWorkflow(
        active.root,
        source,
        'issue_comment',
        payload,
        {
          ...workflowEnv(WORKFLOW, preflight, step, context),
          GITHUB_API_URL: api.origin,
        },
        output,
      )
      api.assertHealthy()
      assert.equal(result.exitCode, 0, result.stdout || result.stderr)
      assert.deepEqual(
        result.outputs,
        { enabled: 'true', policy_ready: 'true', eligible: 'true' },
        identity,
      )
      assert.equal(api.requests.length, 2)
    } finally {
      api.dispose()
      files.dispose()
    }
  }
})

test('literal Dependabot configuration emits both enabled and disabled output', async () => {
  const { capture } = workflowJobs(DEPS_WORKFLOW)
  const step = capture.steps.find(({ id }) => id === 'cfg')
  const source = stepSource(step)
  assert.ok(step && source)
  const vars = { ...VALID_POLICY, CI_APP_ID: 'fixture-app' }
  for (const CI_APP_ID of [vars.CI_APP_ID, '']) {
    const result = await runLiteralWorkflow(
      active.root,
      source,
      'workflow_run',
      {},
      workflowEnv(DEPS_WORKFLOW, capture, step, { vars: { ...vars, CI_APP_ID } }),
    )
    assert.equal(result.exitCode, 0, result.stdout || result.stderr)
    assert.deepEqual(result.outputs, { enabled: CI_APP_ID ? 'true' : 'false' })
  }
})

test('runner file command preserves an explicitly empty output and leaves omitted output unset', async () => {
  const files = temporaryDirectory('kit-empty-output-')
  try {
    const output = join(files.path, 'output')
    writeFileSync(output, '')
    // No production command currently emits empty. Exercise the exact CLI writer
    // in a fresh Bun process without adding a test-only workflow subcommand.
    const result = Bun.spawnSync(
      [
        process.execPath,
        '--no-env-file',
        '--config=config/kit/bunfig.gates.toml',
        '--no-install',
        '-e',
        `import { writeGateOutput } from './scripts/kit/merge-gate-cli.ts';
       writeGateOutput(process.env.GITHUB_OUTPUT, 'empty', '');`,
      ],
      { cwd: active.root, env: { GITHUB_OUTPUT: output }, stdout: 'pipe', stderr: 'pipe' },
    )
    assert.equal(result.exitCode, 0, result.stderr.toString())
    assert.deepEqual(outputsFrom(output), { empty: '' })
  } finally {
    files.dispose()
  }
})

function copySparseFiles(paths: readonly string[], directory: string) {
  for (const path of paths) {
    assert.match(path, /^(?:\/[\w.-]+)+$/)
    assert.ok(path.split('/').every((part) => part !== '.' && part !== '..'))
    const target = join(directory, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(active.root, path), target)
  }
}

test('published v0.37.4 sparse checkout can judge and land with newer gate code', async () => {
  // A queued workflow retains its published list at the same time that its checkout pulls
  // newer gate code. This list is shared by three jobs; Dependabot capture also lists dependabot-run.ts.
  const paths = [
    '/package.json',
    '/config/kit/bunfig.gates.toml',
    '/scripts/kit/merge-gate-cli.ts',
    '/scripts/kit/lib/merge-gate.ts',
    '/scripts/kit/lib/merge-gate-github.ts',
    '/scripts/kit/lib/merge-gate-guard.ts',
    '/scripts/kit/lib/head-authorization.ts',
    '/scripts/kit/lib/head-authorization-core.ts',
    '/scripts/kit/lib/product-declaration.ts',
    '/scripts/kit/lib/latest-run.ts',
  ]
  const sparse = temporaryDirectory('merge-gate-published-sparse-')
  try {
    copySparseFiles(paths, sparse.path)
    const gate: typeof current.gate = await import(
      join(sparse.path, 'scripts/kit/lib/merge-gate.ts')
    )
    const fake = pair([CI])
    fake.prs[7].stack = { number: 50 }
    fake.runs[HEAD] = [run(1)]
    fake.runs[OTHER] = [{ ...run(2), head_sha: OTHER }]
    fake.jobs[1] = { 1: [job()] }
    fake.jobs[2] = { 1: [job()] }
    const selected = await gate.evaluate({
      github: fake.github,
      repo,
      payload: { inputs: { pr: '7' } },
      core: core(),
      policy,
    })
    const log = core()
    const landing = { github: fake.github, merger: fake.merger, repo, core: log, policy }
    const landed = await gate.land({ ...landing, queue: selected.toMerge })
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
    assert.deepEqual(landed.unreadable, [])
    assert.deepEqual(landed.stale, [])
    assert.ok(log.warnings.some((warning) => warning.includes('gh stack unstack 50')))
    assert.match(gate.landingFailure(landed) ?? '', /Merge held, GitHub stack/)

    const queued = selected.toMerge.find(({ number }) => number === 7)
    assert.ok(queued)
    delete fake.prs[7].stack
    fake.merger.rest.pulls.merge = async () => {
      throw Object.assign(new Error('Merging stacked PRs via this endpoint is not supported'), {
        status: 409,
      })
    }
    const conflict = await gate.land({ ...landing, queue: [queued] })
    assert.equal(conflict.stale.length, 1)
    assert.deepEqual(conflict.stacked, [])
    const noReceipt = await gate.land({ ...landing, queue: [{ number: 7, sha: HEAD }] })
    assert.deepEqual(noReceipt, { stale: [], stacked: [], unreadable: [] })
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }])
  } finally {
    sparse.dispose()
  }
})

test('literal Merge on Green commands preserve file outputs and stale failure from sparse checkout', async () => {
  const mergeJobs = workflowJobs(WORKFLOW)
  const depsJobs = workflowJobs(DEPS_WORKFLOW)
  const sparsePatterns = (job: GateJob) => {
    const patterns = job.steps.find(({ with: inputs }) => inputs?.['sparse-checkout'])?.with?.[
      'sparse-checkout'
    ]
    assert.ok(patterns, 'missing workflow sparse checkout')
    return patterns.trim().split(/\s+/).sort()
  }
  const paths = sparsePatterns(mergeJobs.preflight)
  for (const job of [mergeJobs['merge-on-green'], depsJobs.publish]) {
    assert.deepEqual(sparsePatterns(job), paths)
  }
  assert.deepEqual(
    sparsePatterns(depsJobs.capture),
    [...paths, '/scripts/kit/lib/dependabot-run.ts'].sort(),
  )

  const steps = shippedSteps()
  const evaluateStep = steps.find(({ id }) => id === 'evaluate')
  const mergeStep = steps.find(({ id }) => id === 'merge')
  const evaluateSource = stepSource(evaluateStep)
  const mergeSource = stepSource(mergeStep)
  assert.ok(evaluateStep && evaluateSource && mergeStep && mergeSource)
  const fake = new Fake()
  fake.prs[7].head.sha = OTHER
  const stale = [{ number: 7, sha: HEAD, receipt: { id: 1, body: fake.comments[7][0].body } }]
  const readCredential = String(41)
  const mergeCredential = String(43)
  const json = { 'content-type': 'application/json' }
  const server = await wireServer(({ method, url, headers }) => {
    assert.equal(method, 'GET')
    assert.equal(headers.authorization, `token ${readCredential}`)
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/repos/kit/fixture/pulls') {
      if (searchParams.get('page') === '2') return { status: 409 }
      const next = new URL(url)
      next.searchParams.set('page', '2')
      return { status: 200, headers: { ...json, link: `<${next}>; rel="next"` }, body: '[]' }
    }
    if (pathname === `/repos/kit/fixture/commits/${OTHER}`) {
      assert.equal(headers.accept, 'application/vnd.github.v3.sha')
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: OTHER }
    }
    assert.equal(pathname, '/repos/kit/fixture/pulls/7')
    return { status: 200, headers: json, body: JSON.stringify(fake.prs[7]) }
  })
  const sparse = temporaryDirectory('merge-gate-sparse-')
  try {
    copySparseFiles(paths, sparse.path)
    const secrets = { GITHUB_TOKEN: readCredential }
    const job = workflowJobs(WORKFLOW)['merge-on-green']
    const context = completionContext({ ...VALID_POLICY, CI_APP_ID: 'fixture-app' })
    const env = { GITHUB_API_URL: server.origin }
    const evaluation = await runLiteralWorkflow(
      sparse.path,
      evaluateSource,
      'workflow_run',
      {},
      {
        ...env,
        ...workflowEnv(WORKFLOW, job, evaluateStep, { ...context, secrets }),
      },
    )
    assert.equal(evaluation.exitCode, 0, evaluation.stderr)
    assert.deepEqual(evaluation.outputs, { to_merge: '[]', unreadable: '[]' })
    const landing = await runLiteralWorkflow(
      sparse.path,
      mergeSource,
      'workflow_dispatch',
      {},
      {
        ...env,
        ...workflowEnv(WORKFLOW, job, mergeStep, {
          ...mergeDispatchContext().context,
          secrets,
          steps: {
            evaluate: { outputs: { to_merge: JSON.stringify(stale) } },
            app: { outputs: { token: mergeCredential } },
          },
        }),
      },
    )
    assert.equal(landing.exitCode, 1, landing.stderr || landing.stdout)
    assert.match(landing.stdout, /::error::Merge refused: evaluated revision is no longer the head/)
    assert.deepEqual(landing.outputs, { unreadable: '[]' })
    server.assertHealthy()
    assert.deepEqual(
      server.requests.map(({ url }) => new URL(url).pathname),
      [
        '/repos/kit/fixture/pulls',
        '/repos/kit/fixture/pulls',
        '/repos/kit/fixture/pulls/7',
        `/repos/kit/fixture/commits/${OTHER}`,
      ],
    )
    const summary = runSummary(
      {
        evaluate: { outputs: evaluation.outputs, outcome: 'success' },
        merge: { outputs: landing.outputs, outcome: 'failure' },
      },
      true,
      false,
      true,
    )
    assert.match(summary, /Held, unreadable: evaluate=`\[\]` merge=`\[\]`/)
  } finally {
    server.dispose()
    sparse.dispose()
  }
})

test('cross-origin Link keeps the open PR list unreadable through the final workflow check', async () => {
  const evaluateStep = shippedSteps().find(({ id }) => id === 'evaluate')
  const source = stepSource(evaluateStep)
  assert.ok(evaluateStep && source)
  const readCredential = String(41)
  const linked = await wireServer(() => ({ status: 200, body: '[]' }))
  const api = await wireServer(({ method, url, headers }) => {
    assert.equal(method, 'GET')
    assert.equal(new URL(url).pathname, '/repos/kit/fixture/pulls')
    assert.equal(headers.authorization, `token ${readCredential}`)
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        link: `<${linked.origin}/repos/kit/fixture/pulls?page=2>; rel="next"`,
      },
      body: '[]',
    }
  })
  try {
    const evaluation = await runLiteralWorkflow(
      active.root,
      source,
      'workflow_run',
      {},
      {
        ...workflowEnv(WORKFLOW, workflowJobs(WORKFLOW)['merge-on-green'], evaluateStep, {
          ...completionContext({ ...VALID_POLICY, CI_APP_ID: 'fixture-app' }),
          secrets: { GITHUB_TOKEN: readCredential },
        }),
        GITHUB_API_URL: api.origin,
      },
    )
    api.assertHealthy()
    assert.equal(api.requests.length, 1)
    assert.deepEqual(linked.requests, [])
    assert.equal(evaluation.exitCode, 0, evaluation.stderr || evaluation.stdout)
    assert.match(evaluation.stdout, /open PR list unreadable/)
    assert.deepEqual(evaluation.outputs, { to_merge: '[]', unreadable: '["open PR list"]' })
    assert.equal(runFinalStep(JSON.parse(evaluation.outputs.unreadable), undefined).exitCode, 1)
  } finally {
    api.dispose()
    linked.dispose()
  }
})

test('literal Dependabot commands compensate an accepted grant after a failed label write', async () => {
  const jobs = workflowJobs(DEPS_WORKFLOW)
  const capture = jobs.capture.steps.find(({ id }) => id === 'capture')
  const guard = jobs.evaluate.steps.find(({ id }) => id === 'guard')
  const publish = jobs.publish.steps.find(({ id }) => id === 'publish')
  const compensate = jobs.publish.steps.find(
    ({ name }) => name === 'Withdraw possibly accepted failed publication',
  )
  const captureSource = stepSource(capture)
  const publishSource = stepSource(publish)
  const compensateSource = stepSource(compensate)
  assert.ok(
    capture &&
      captureSource &&
      guard?.run &&
      publish &&
      publishSource &&
      compensate &&
      compensateSource,
  )

  const fake = new Fake()
  fake.writerIdentity = 'machine'
  configureDepsPull(fake)
  const credential = { read: String(41), write: String(42) }
  const repoPath = '/repos/kit/fixture'
  const comments = `${repoPath}/issues/7/comments`
  const labels = `${repoPath}/issues/7/labels`
  const depsLabel = `${labels}/deps-automerge`
  const json = jsonReply
  const files = temporaryDirectory('kit-publish-outputs-')
  const output = join(files.path, 'publish')
  const api = await wireServer(({ method, url, headers, body }) => {
    const path = new URL(url).pathname
    const write = method !== 'GET' && path !== '/graphql'
    assert.equal(headers.authorization, `token ${write ? credential.write : credential.read}`)
    switch ([method, decodeURIComponent(path)].join(' ')) {
      case ['GET', repoPath].join(' '):
        return json({ id: 1 })
      case ['GET', `${repoPath}/actions/runs/${depsRun.id}`].join(' '):
        return json(depsRun)
      case ['GET', `${repoPath}/pulls`].join(' '): {
        const { searchParams } = new URL(url)
        assert.equal(searchParams.get('head'), `kit:${depsRun.head_branch}`)
        assert.equal(searchParams.get('state'), 'all')
        return json([fake.prs[7]])
      }
      case ['GET', `${repoPath}/pulls/7`].join(' '):
        return json(fake.prs[7])
      case ['GET', `${repoPath}/commits/refs/heads/main`].join(' '):
        return json({ sha: BASE_A })
      case ['GET', comments].join(' '):
        return json(fake.comments[7])
      case 'POST /graphql':
        return commentProof(fake, body)
      case ['POST', comments].join(' '): {
        const input = JSON.parse(body) as { body: string }
        if (input.body.includes('deps-grant:99'))
          assert.deepEqual(
            outputsFrom(output),
            { attempted: 'true' },
            'attempted must be visible before publishing the grant',
          )
        return json(fake.addComment(7, input.body), 201)
      }
      case ['DELETE', depsLabel].join(' '):
        return json({ message: 'Not Found' }, 404)
      case ['POST', labels].join(' '):
        assert.deepEqual(
          outputsFrom(output),
          { attempted: 'true' },
          'attempted must be visible before the label write',
        )
        assert.deepEqual(JSON.parse(body), { labels: ['deps-automerge'] })
        return json({ message: 'Service Unavailable' }, 503)
      default:
        assert.fail(`Unexpected request: ${method} ${path}`)
    }
  })
  try {
    const env = { GITHUB_API_URL: api.origin }
    const context = {
      vars: { ...VALID_POLICY, CI_APP_ID: 'fixture-app' },
      secrets: { GITHUB_TOKEN: credential.read },
      steps: { app: { outputs: { token: credential.write } } },
    }
    const captureAtLiveHead = () =>
      runLiteralWorkflow(active.root, captureSource, 'workflow_run', depsCompletionEvent(), {
        ...env,
        ...workflowEnv(DEPS_WORKFLOW, jobs.capture, capture, context),
      })
    fake.prs[7].head.sha = OTHER
    const old = await captureAtLiveHead()
    api.assertHealthy()
    assert.equal(old.exitCode, 0, old.stdout || old.stderr)
    assert.deepEqual(old.outputs, {})
    assert.deepEqual(
      api.requests.map(({ method, url }) => [method, new URL(url).pathname]),
      [
        ['GET', `${repoPath}/actions/runs/${depsRun.id}`],
        ['GET', `${repoPath}/pulls`],
        ['GET', `${repoPath}/pulls/7`],
      ],
    )
    fake.prs[7].head.sha = HEAD
    const captured = await captureAtLiveHead()
    assert.equal(captured.exitCode, 0, captured.stdout || captured.stderr)
    const snapshot = JSON.parse(captured.outputs.snapshot)
    assert.deepEqual(snapshot, { ...depsSnapshot, previous: fake.comments[7].at(-1)?.id })
    const guardEnv = workflowEnv(DEPS_WORKFLOW, jobs.evaluate, guard, {
      ...context,
      github: { repository: 'kit/fixture' },
      needs: { capture: { outputs: captured.outputs } },
    })
    assert.equal(guardEnv.GITHUB_TOKEN, credential.read)
    const checked = runGuard(
      guard.run,
      active.root,
      guardEnv.REPO,
      guardEnv.SNAPSHOT,
      {
        stdout: JSON.stringify({ ...snapshot, verdict: 'ALLOW', report: '' }),
      },
      guardEnv.GITHUB_TOKEN,
    )
    assert.equal(checked.exitCode, 0)
    const needs = {
      capture: { result: 'success', outputs: { ...captured.outputs, enabled: 'true' } },
      evaluate: { result: 'success', outputs: checked.outputs },
    }
    assert.equal(guardOpen(jobs.publish.if, { needs }), true)
    const published = await runLiteralWorkflow(
      active.root,
      publishSource,
      'workflow_run',
      {},
      {
        ...env,
        ...workflowEnv(DEPS_WORKFLOW, jobs.publish, publish, { ...context, needs }),
      },
      output,
    )
    api.assertHealthy()
    assert.equal(published.exitCode, 1)
    assert.match(published.stdout, /Service Unavailable/)
    assert.deepEqual(published.outputs, { attempted: 'true' })
    assert.equal((await readAuthorization(prAuthorization(fake))).allowed, true)
    const afterPublish = {
      ...context,
      needs,
      steps: {
        ...context.steps,
        publish: { outputs: published.outputs, outcome: 'failure' },
      },
    }
    assert.equal(guardOpen(compensate.if, afterPublish, false, true), true)
    const withdrawn = await runLiteralWorkflow(
      active.root,
      compensateSource,
      'workflow_run',
      {},
      {
        ...env,
        ...workflowEnv(DEPS_WORKFLOW, jobs.publish, compensate, afterPublish),
      },
    )
    api.assertHealthy()
    assert.equal(withdrawn.exitCode, 0, withdrawn.stdout || withdrawn.stderr)
    assert.deepEqual(withdrawn.outputs, {})
    assert.equal((await readAuthorization(prAuthorization(fake))).reason, 'withdrawn')
    const mutations = api.requests
      .map(({ method, url }) => [method, new URL(url).pathname])
      .filter(([method, path]) => method !== 'GET' && path !== '/graphql')
    assert.deepEqual(mutations, [
      ['POST', comments],
      ['DELETE', depsLabel],
      ['POST', comments],
      ['POST', labels],
      ['POST', comments],
    ])
  } finally {
    api.dispose()
    files.dispose()
  }
})

const HOSTILE_LOG_TEXT = 'lint\r\n::error::forged ##[group]x \u001b[2K\u0085\u2028\u202e:::'

/** No step log line carries a control or invisible character, a `##[` marker or a `::` outside the gate's own annotation prefix. */
function assertInertLog(text: string) {
  for (const line of text.split('\n')) {
    assert.doesNotMatch(
      line,
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u,
      JSON.stringify(line),
    )
    assert.ok(!line.includes('##['), line)
    const data = line.replace(/^::(?:notice|warning|error)(?: title=[^:]*)?::/, '')
    assert.ok(!data.includes('::'), line)
  }
}

test('one log form escapes control characters and breaks runner command markers', async () => {
  for (const [input, expected] of [
    ['CI / lint (ubuntu-latest, 22)', 'CI / lint (ubuntu-latest, 22)'],
    ['C:\\path\\u{41} → é', 'C:\\path\\u{41} → é'],
    ['a::b', 'a:\\:b'],
    [':::', ':\\:\\:'],
    ['::error::x', ':\\:error:\\:x'],
    ['##[error]x', '#\\#[error]x'],
    ['###[x', '##\\#[x'],
    ['a\r\nb\tc', 'a\\r\\nb\\tc'],
    ['\u0000\u001b[2K\u007f', '\\u{0}\\u{1b}[2K\\u{7f}'],
    ['\u0085\u2028\u2029\u202e\ufeff', '\\u{85}\\u{2028}\\u{2029}\\u{202e}\\u{feff}'],
    [':\r:#\n#[', ':\\r:#\\n#['],
    [':\ufe0f:#\u034f#[', ':\\u{fe0f}:#\\u{34f}#['],
    ['\u115f\u3164\u180b', '\\u{115f}\\u{3164}\\u{180b}'],
  ]) {
    assert.equal(logText(input), expected, JSON.stringify(input))
    assert.equal(logText(expected), expected, `idempotent for ${JSON.stringify(input)}`)
  }
})

test('the runner writer keeps API text inert at every log level, titles included', async () => {
  const written: string[] = []
  const write = process.stdout.write
  const exitCode = process.exitCode
  process.stdout.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    const runner = runnerCore({ GITHUB_TOKEN: readerCredential }, 'evaluate')
    runner.info(`${HOSTILE_LOG_TEXT} ${readerCredential}`)
    runner.notice(HOSTILE_LOG_TEXT, { title: HOSTILE_LOG_TEXT })
    runner.warning(HOSTILE_LOG_TEXT)
    runner.error(HOSTILE_LOG_TEXT, { title: HOSTILE_LOG_TEXT })
    runner.setFailed(HOSTILE_LOG_TEXT)
  } finally {
    process.stdout.write = write
    process.exitCode = exitCode
  }
  const lines = written.join('').split('\n')
  assert.equal(lines.pop(), '')
  assert.deepEqual(
    lines.map((line) => /^::\w+(?: title=)?/.exec(line)?.[0] ?? 'info'),
    ['info', '::notice title=', '::warning', '::error title=', '::error'],
  )
  assert.equal(lines[0], `${logText(HOSTILE_LOG_TEXT)} ***`)
  assertInertLog(written.join(''))
  // Outputs go to the output file only; none is written to the log as a command.
  assert.throws(() => runnerCore({}, 'evaluate').setOutput('to_merge', '[]'), /GITHUB_OUTPUT/)
})

test('the shipped Dependabot guard forwards child stderr as one inert log text', () =>
  depsCase(async ({ capture, guard }) => {
    const snapshot = await capture()
    const verdict = { ...snapshot, verdict: 'ALLOW', report: 'ok' }
    const result = guard({
      stdout: JSON.stringify(verdict),
      stderr: `first\n${HOSTILE_LOG_TEXT}\n`,
    })
    assert.equal(result.exitCode, 0)
    // Only the final line break stays: a break inside API text the child prints cannot split it.
    assert.equal(result.stderr, `${logText(`first\n${HOSTILE_LOG_TEXT}`)}\n`)
    assertInertLog(result.stderr)
  }))

test('literal evaluate writes an API error message as one inert log line', async () => {
  const evaluateStep = shippedSteps().find(({ id }) => id === 'evaluate')
  const source = stepSource(evaluateStep)
  assert.ok(evaluateStep && source)
  const api = await wireServer(() => jsonReply({ message: HOSTILE_LOG_TEXT }, 404))
  try {
    const evaluation = await runLiteralWorkflow(
      active.root,
      source,
      'workflow_run',
      {},
      {
        ...workflowEnv(WORKFLOW, workflowJobs(WORKFLOW)['merge-on-green'], evaluateStep, {
          ...completionContext({ ...VALID_POLICY, CI_APP_ID: 'fixture-app' }),
          secrets: { GITHUB_TOKEN: readerCredential },
        }),
        GITHUB_API_URL: api.origin,
      },
    )
    api.assertHealthy()
    assert.equal(evaluation.exitCode, 0, evaluation.stderr || evaluation.stdout)
    assert.deepEqual(evaluation.outputs, { to_merge: '[]', unreadable: '["open PR list"]' })
    const reported = evaluation.stdout.split('\n').filter((line) => line.includes('lint'))
    assert.equal(reported.length, 1, evaluation.stdout)
    assert.match(reported[0], /^::error::open PR list unreadable/)
    assertInertLog(evaluation.stdout)
    assertInertLog(evaluation.stderr)
  } finally {
    api.dispose()
  }
})

test('authorization reads at most 1,000 PR comments, and past that holds only that PR', async () => {
  const pr = 7
  for (const total of [1000, 1001, 1250]) {
    const fake = pair()
    while (fake.comments[pr].length < total) fake.addComment(pr, 'review note')
    const pages: number[] = []
    const list = fake.github.rest.issues.listComments
    fake.github.rest.issues.listComments = async (input: Parameters<typeof list>[0]) => {
      if (input.issue_number === pr) pages.push(input.page ?? 1)
      return list(input)
    }
    const log = core()
    const selected = await evaluate({
      github: fake.github,
      repo,
      payload: { inputs: { pr: String(pr) } },
      core: log,
      policy,
    })
    assert.equal(Math.max(...pages), 11, `${total}: at most 11 list requests per read`)
    const held = total > 1000
    assert.deepEqual(
      selected.toMerge.map(({ number }) => number),
      held ? [8] : [pr, 8],
      String(total),
    )
    assert.deepEqual(selected.unreadable, held ? [`PR #${pr}`] : [], String(total))
    assert.equal(
      log.lines.some((line) =>
        line.includes(
          `PR #${pr}: held, merge gate unreadable: authorization unreadable: PR comment history passes the read bound (1000 comments, 11 requests)`,
        ),
      ),
      held,
      String(total),
    )
    if (!held) fake.addComment(pr, 'review note')
    const landed = await landFake(fake, selected.toMerge)
    assert.deepEqual(fake.merges, [{ number: 8, sha: OTHER }], String(total))
    assert.equal(landed.unreadable.length, held ? 0 : 1, String(total))
  }
})

test('the decision read stops after 11 list requests, even on short pages', async () => {
  const fake = new Fake()
  while (fake.comments[7].length < 20) fake.addComment(7, 'review note')
  const pages: number[] = []
  const list = fake.github.rest.issues.listComments
  fake.github.rest.issues.listComments = async (input: Parameters<typeof list>[0]) => {
    pages.push(input.page ?? 1)
    return list({ ...input, per_page: 1 })
  }
  await assert.rejects(
    readAuthorization(prAuthorization(fake)),
    /authorization unreadable: PR comment history passes the read bound/,
  )
  assert.deepEqual(
    pages,
    Array.from({ length: 11 }, (_, index) => index + 1),
  )
})

test('publication and compensation read past the decision bound, so a withdrawal always lands', async () => {
  const pr = 7
  const fake = new Fake()
  fake.comments[pr] = []
  while (fake.comments[pr].length < 1000) fake.addComment(pr, 'review note', 'operator')
  fake.prs[pr].user = { id: 49699333, login: 'dependabot[bot]' }
  fake.writerIdentity = 'machine'
  const input = { github: fake.github, repo, prNumber: pr, policy }
  const grant = await issueAuthorization({
    ...input,
    writer: fake.writer,
    snapshot: await captureAuthorization(input),
    lane: 'dependabot',
    source: 'dependabot',
    operationId: 'past-bound',
    evidence: 'guard',
  })
  // Confirmed as comment 1,001; the decision read holds the PR while its history passes the bound.
  assert.ok(grant)
  const held = await evaluateFake(fake)
  assert.deepEqual(held.toMerge, [])
  assert.deepEqual(held.unreadable, [`PR #${pr}`])
  assert.ok(
    await withdrawAuthorization({
      ...input,
      writer: fake.writer,
      operationId: 'compensate',
      reason: 'failed publication',
    }),
  )
  // Back within the bound, the decision read finds the withdrawal, never the grant alone.
  fake.comments[pr].splice(0, 2)
  assert.equal((await readAuthorization(input)).reason, 'withdrawn')
})

// A Product in staging-train opens PRs against `staging`; the Kit never has that branch
// (docs/kit/environments.md), so these hermetic cases are its staging-base proof. The staging
// tip BASE_B differs from main's BASE_A, so a read of the wrong base shows up in the calls.
const STAGING_EVENTS: Array<[string, EventPayload]> = [
  ['dispatched', { inputs: { pr: '7' } }],
  ['scanned', {}],
]

function stagingPull() {
  const fake = new Fake()
  fake.branches.staging = BASE_B
  fake.trees[BASE_B] = tree(undefined, false)
  fake.prs[7].base.ref = 'staging'
  fake.comments[7] = []
  return fake
}

async function grantStagingHead(fake: Fake, operationId: string) {
  const input = prAuthorization(fake)
  const receipt = await issueAuthorization({
    ...input,
    writer: fake.writer,
    snapshot: await captureAuthorization(input),
    lane: 'reviewed',
    source: 'manual',
    operationId,
    evidence: 'staging review',
  })
  assert.ok(receipt.body.startsWith(PREFIX))
  assert.deepEqual(
    [receipt.record?.headSha, receipt.record?.baseRef, receipt.record?.baseSha],
    [HEAD, 'staging', BASE_B],
  )
  return receipt
}

async function evaluateStaging(fake: Fake, payload: EventPayload) {
  const log = core()
  const before = fake.calls.length
  const result = await evaluate({ github: fake.github, repo, payload, core: log, policy })
  const calls = fake.calls.slice(before)
  assert.ok(calls.includes(`commit:refs/heads/staging:${BASE_B}`), 'staging base unread')
  assert.ok(!calls.some((call) => call.startsWith('commit:refs/heads/main')), 'main read')
  return { ...result, lines: log.lines }
}

test('a green staging-base PR without a grant is held and never merges', async () => {
  for (const [event, payload] of STAGING_EVENTS) {
    const fake = stagingPull()
    const held = await evaluateStaging(fake, payload)
    assert.deepEqual([held.toMerge, held.unreadable], [[], []], event)
    assert.ok(
      held.lines.includes(`${prTag(7)}: authorization held (no authorization) — skip.`),
      event,
    )
    assert.ok(!fake.calls.includes(`checks:${HEAD}`), event)
    // A queue entry carrying no receipt cannot land the green head either.
    const queued = [{ number: 7, sha: HEAD }]
    assert.deepEqual(
      await landFake(fake, queued),
      { stale: [], stacked: [], unreadable: [] },
      event,
    )
    assert.deepEqual(fake.merges, [], event)
  }
})

test('a green staging-base PR with an exact-head grant merges pinned to that head', async () => {
  for (const [event, payload] of STAGING_EVENTS) {
    const fake = stagingPull()
    const receipt = await grantStagingHead(fake, `staging-${event}`)
    const selected = await evaluateStaging(fake, payload)
    assert.deepEqual(selected.unreadable, [], event)
    assert.deepEqual(
      selected.toMerge.map(({ number, sha, receipt: { id, body } }) => ({
        number,
        sha,
        receipt: { id, body },
      })),
      [{ number: 7, sha: HEAD, receipt: { id: receipt.id, body: receipt.body } }],
      event,
    )
    assert.ok(
      selected.lines.includes(
        `${prTag(7)}: authorization + checks green on ${HEAD} → queue merge.`,
      ),
      event,
    )
    assert.deepEqual(
      await landFake(fake, selected.toMerge),
      { stale: [], stacked: [], unreadable: [] },
      event,
    )
    assert.deepEqual(fake.merges, [{ number: 7, sha: HEAD }], event)
  }
})

test('a staging-base PR whose grant names another head is held at evaluation and landing', async () => {
  for (const [event, payload] of STAGING_EVENTS) {
    const fake = stagingPull()
    const receipt = await grantStagingHead(fake, `staging-moved-${event}`)
    // A push moves the PR to a green OTHER head; the grant still names HEAD.
    fake.prs[7].head.sha = OTHER
    fake.trees[OTHER] = tree(undefined, false)
    fake.checks[OTHER] = fake.greenChecks()
    fake.statuses[OTHER] = { total_count: 0, state: 'success' }
    const held = await evaluateStaging(fake, payload)
    assert.deepEqual([held.toMerge, held.unreadable], [[], []], event)
    assert.ok(
      held.lines.includes(`${prTag(7)}: authorization held (authorization scope mismatch) — skip.`),
      event,
    )
    assert.ok(!fake.calls.includes(`checks:${OTHER}`), event)
    // A queue entry forged with the HEAD receipt cannot land OTHER either.
    const forged = [{ number: 7, sha: OTHER, receipt: { id: receipt.id, body: receipt.body } }]
    assert.deepEqual(
      await landFake(fake, forged),
      { stale: [], stacked: [], unreadable: [] },
      event,
    )
    assert.deepEqual(fake.merges, [], event)
    // Back on HEAD, the same grant admits the PR: only the head held it.
    fake.prs[7].head.sha = HEAD
    assert.equal((await evaluateStaging(fake, payload)).toMerge.length, 1, event)
  }
})

test('unknown test runner arguments fail instead of silently running the suite', async () => {
  const files = temporaryDirectory('kit-merge-gate-args-')
  try {
    const trace = join(files.path, 'trace.json')
    for (const arg of ['--compare', `--trace=${trace}`, '--unknown']) {
      const result = Bun.spawnSync([process.execPath, import.meta.path, arg], {
        cwd: ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      assert.notEqual(result.exitCode, 0, arg)
      assert.match(result.stderr.toString(), /unknown arguments/, arg)
      assert.equal(result.stdout.toString(), '', arg)
    }
  } finally {
    files.dispose()
  }
})

assert.equal(new Set(cases.map(([id]) => id)).size, cases.length, 'duplicate merge-gate case ID')

let failed = 0
for (const [name, runCase] of cases) {
  try {
    await runCase()
    console.log(`PASS: ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${name}\n${error instanceof Error ? error.stack : String(error)}`)
  }
}
console.log(
  failed === 0
    ? `test-merge-gate: OK (${cases.length} cases)`
    : `test-merge-gate: ${failed}/${cases.length} FAILED`,
)
process.exit(failed === 0 ? 0 : 1)
