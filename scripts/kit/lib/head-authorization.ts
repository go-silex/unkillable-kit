import type {
  AuthorizationRecord,
  Comment,
  Policy,
  Proof,
  Receipt,
  Scope,
} from './head-authorization-core.ts'
import {
  authorizationProofTargets,
  classifyIssuer,
  decode,
  PREFIX,
  project,
  render,
} from './head-authorization-core.ts'

export type Repo = { owner: string; repo: string }
export type Snapshot = Scope & { previous: number | null }
export type GateAuthorization = { scope: Scope; createdAt: string | undefined } & (
  | {
      allowed: true
      receipt: Receipt & { record: AuthorizationRecord }
      reason: null
      previous: number
    }
  | { allowed: false; receipt: Receipt | null; reason: string; previous: number | null }
)
type CommentNode = {
  __typename: string
  id: string
  fullDatabaseId: unknown
  lastEditedAt: string | null
  repository: { fullDatabaseId: unknown } | null
  pullRequest: { fullDatabaseId: unknown; number: number } | null
}
export type AuthorizationPull = {
  id: number
  number: number
  head: { sha: string }
  base: { ref: string }
  user: { id: number } | null
}
export type Reader = {
  rest: {
    repos: {
      get: (p: Repo) => Promise<{ data: { id: number } }>
      getCommit: (
        p: Repo & { ref: string; mediaType: { format: string } },
      ) => Promise<{ data: string | { sha?: string } }>
    }
    pulls: { get: (p: Repo & { pull_number: number }) => Promise<{ data: AuthorizationPull }> }
    issues: {
      listComments: (
        p: Repo & { issue_number: number; per_page: number; page?: number; since?: string },
      ) => Promise<{ data: Comment[]; headers?: { link?: string } }>
    }
  }
  graphql: (
    query: string,
    variables: { ids: string[] },
  ) => Promise<{ nodes: (CommentNode | null)[] }>
}
export type Writer = {
  rest: {
    issues: {
      createComment: (p: Repo & { issue_number: number; body: string }) => Promise<unknown>
    }
  }
}
type Input = { github: Reader; repo: Repo; prNumber: number; policy: Policy }
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const matchesId = (value: unknown, expected: number) =>
  positive(expected) &&
  (typeof value === 'string' ? value === String(expected) : value === expected)
function policyFromEnv(env: Record<string, string | undefined>): Policy {
  const numeric = (s: unknown) =>
    typeof s === 'string' && /^[1-9][0-9]*$/.test(s) && positive(Number(s)) ? Number(s) : null
  let operatorIds: unknown
  try {
    operatorIds = JSON.parse(env.HEAD_AUTH_OPERATOR_IDS ?? '')
  } catch {
    throw new Error('invalid HEAD_AUTH_OPERATOR_IDS')
  }
  const repositoryId = numeric(env.HEAD_AUTH_REPOSITORY_ID)
  const appId = numeric(env.HEAD_AUTH_APP_ID)
  const botUserId = numeric(env.HEAD_AUTH_BOT_USER_ID)
  if (
    !(
      repositoryId &&
      appId &&
      botUserId &&
      Array.isArray(operatorIds) &&
      operatorIds.length &&
      operatorIds.every(positive)
    ) ||
    new Set(operatorIds).size !== operatorIds.length
  )
    throw new Error('invalid head authorization policy')
  return { repositoryId, operatorIds, appId, botUserId }
}
function nextCommentPage(link: unknown, page: number, count: number) {
  if (link === undefined || link === '') return count === 100 ? page + 1 : null
  if (typeof link !== 'string') throw new Error('invalid pagination link')
  const links = link.split(',').map((part) => {
    const match = /^\s*<([^>]+)>;\s*rel="([^"]+)"\s*$/.exec(part)
    if (!match) throw new Error('invalid pagination link')
    return { url: match[1], rel: match[2] }
  })
  const next = links.filter((entry) => entry.rel === 'next')
  if (next.length > 1) throw new Error('ambiguous pagination link')
  if (!next.length) return count === 100 ? page + 1 : null
  const nextPage = Number(new URL(next[0].url).searchParams.get('page'))
  if (!Number.isSafeInteger(nextPage) || nextPage !== page + 1 || count === 0)
    throw new Error('invalid pagination sequence')
  return nextPage
}
/**
 * The bound of the gate's decision read (evaluate and land). The longest PR history in the Kit
 * holds about ten comments; 1,000 keeps a hundredfold margin while one read stays within 11 list
 * requests and 10 proof batches. Past it the PR is unreadable, so the gate holds it, alone. Capture,
 * publication and withdrawal read the whole history: a withdrawal or a compensation must chain to
 * the full stream, and their cost falls on that PR's own events.
 */
const MAX_COMMENTS = 1000
/** List requests a read of `limit` comments may make: full pages, plus one that ends the list. */
const commentPages = (limit: number) => limit / 100 + 1
const PAST_BOUND = `authorization unreadable: PR comment history passes the read bound (${MAX_COMMENTS} comments, ${commentPages(MAX_COMMENTS)} requests)`
async function listComments(github: Reader, repo: Repo, prNumber: number, limit: number) {
  const comments = []
  let page = 1
  let last = 0
  while (true) {
    if (page > commentPages(limit)) throw new Error(PAST_BOUND)
    const response = await github.rest.issues.listComments({
      ...repo,
      issue_number: prNumber,
      per_page: 100,
      page,
    })
    if (!Array.isArray(response.data)) throw new Error('incomplete authorization comments')
    for (const c of response.data) {
      if (!positive(c.id) || c.id <= last || typeof c.node_id !== 'string' || !c.node_id)
        throw new Error('invalid comment enumeration')
      last = c.id
      comments.push(c)
    }
    if (comments.length > limit) throw new Error(PAST_BOUND)
    const next = nextCommentPage(response.headers?.link, page, response.data.length)
    if (next === null) break
    page = next
  }
  return comments
}
async function observe(
  { github, repo, prNumber, policy }: Input,
  limit = Number.POSITIVE_INFINITY,
) {
  const [{ data: repository }, { data: pr }] = await Promise.all([
    github.rest.repos.get(repo),
    github.rest.pulls.get({ ...repo, pull_number: prNumber }),
  ])
  const { data: baseCommit } = await github.rest.repos.getCommit({
    ...repo,
    ref: `refs/heads/${pr.base.ref}`,
    mediaType: { format: 'sha' },
  })
  const baseSha = typeof baseCommit === 'string' ? baseCommit : baseCommit?.sha
  const authorId = pr.user?.id
  if (typeof baseSha !== 'string' || !positive(authorId))
    throw new Error('invalid authorization scope')
  const scope = {
    repositoryId: repository.id,
    pullRequestId: pr.id,
    pullRequest: pr.number,
    headSha: pr.head.sha,
    baseRef: pr.base.ref,
    baseSha,
    authorId,
  }
  if (
    scope.repositoryId !== policy.repositoryId ||
    !positive(scope.pullRequestId) ||
    scope.pullRequest !== prNumber ||
    !positive(scope.authorId) ||
    !/^[0-9a-f]{40}$/.test(scope.headSha) ||
    !/^[0-9a-f]{40}$/.test(scope.baseSha) ||
    typeof scope.baseRef !== 'string' ||
    !scope.baseRef
  )
    throw new Error('invalid authorization scope')
  const comments = await listComments(github, repo, prNumber, limit)
  const stream = comments.filter(
    (c) => classifyIssuer(c, policy) && typeof c.body === 'string' && c.body.startsWith(PREFIX),
  )
  const targets = authorizationProofTargets(comments, policy)
  const proofs: Record<number, Proof> = {}
  // A raced withdrawal can leave the active grant farther back than the last two comments.
  for (let offset = 0; offset < targets.length; offset += 100) {
    const batch = targets.slice(offset, offset + 100)
    const result = await github.graphql(
      `query($ids: [ID!]!) { nodes(ids: $ids) { __typename ... on IssueComment { id fullDatabaseId lastEditedAt repository { fullDatabaseId } pullRequest { fullDatabaseId number } } } }`,
      { ids: batch.map((c) => c.node_id) },
    )
    if (!Array.isArray(result?.nodes) || result.nodes.length !== batch.length)
      throw new Error('incomplete authorization proof')
    for (let i = 0; i < batch.length; i++) {
      const n = result.nodes[i],
        c = batch[i]
      if (
        n?.__typename !== 'IssueComment' ||
        n.id !== c.node_id ||
        !matchesId(n.fullDatabaseId, c.id) ||
        !Object.hasOwn(n, 'lastEditedAt') ||
        !matchesId(n.repository?.fullDatabaseId, scope.repositoryId) ||
        !matchesId(n.pullRequest?.fullDatabaseId, scope.pullRequestId) ||
        n.pullRequest?.number !== prNumber
      )
        throw new Error('inconsistent authorization proof')
      proofs[c.id] = {
        id: c.id,
        nodeId: n.id,
        repositoryId: scope.repositoryId,
        pullRequestId: scope.pullRequestId,
        lastEditedAt: n.lastEditedAt,
      }
    }
  }
  return { scope, ...project({ comments, policy, scope, proofs }), comments: stream }
}
/** The gate's decision read: bounded, see {@link MAX_COMMENTS}. */
async function readAuthorization(input: Input): Promise<GateAuthorization> {
  const { comments, ...result } = await observe(input, MAX_COMMENTS)
  const receiptId =
    result.allowed && result.receipt.record.lane === 'reviewed' ? result.receipt.id : null
  const createdAt =
    receiptId === null
      ? undefined
      : comments.find((comment) => comment.id === receiptId)?.created_at
  return { ...result, createdAt }
}
async function captureAuthorization(input: Input): Promise<Snapshot> {
  const { scope, previous } = await observe(input)
  return { ...scope, previous }
}
const sameScope = (a: Scope, b: Scope, requireBaseSha: boolean) =>
  a.repositoryId === b.repositoryId &&
  a.pullRequestId === b.pullRequestId &&
  a.pullRequest === b.pullRequest &&
  a.headSha === b.headSha &&
  a.baseRef === b.baseRef &&
  a.authorId === b.authorId &&
  (!requireBaseSha || a.baseSha === b.baseSha)
function confirmPublication(
  after: Awaited<ReturnType<typeof observe>>,
  record: AuthorizationRecord,
  body: string,
) {
  const matches = after.comments.filter((c) => decode(c.body)?.operationId === record.operationId)
  if (matches.length !== 1 || matches[0].body !== body || after.receipt?.id !== matches[0].id)
    return
  if (record.kind === 'grant' ? after.allowed : after.reason === 'withdrawn') return after.receipt
}
type Publication = {
  github: Reader
  writer: Writer
  repo: Repo
  policy: Policy
  snapshot: Snapshot
  record: AuthorizationRecord
  requirePrevious: boolean
  requireBaseSha: boolean
}
async function publish({
  github,
  writer,
  repo,
  policy,
  snapshot,
  record,
  requirePrevious,
  requireBaseSha,
}: Publication): Promise<Receipt> {
  const input = { github, repo, prNumber: snapshot.pullRequest, policy }
  const before = await observe(input)
  if (
    !sameScope(before.scope, snapshot, requireBaseSha) ||
    (requirePrevious && before.previous !== snapshot.previous)
  )
    throw new Error('authorization snapshot or predecessor changed')
  return writePublication(input, writer, before.comments, record)
}

async function writePublication(
  input: Input,
  writer: Writer,
  comments: Comment[],
  record: AuthorizationRecord,
): Promise<Receipt> {
  const body = render(record)
  if (comments.some((c) => decode(c.body)?.operationId === record.operationId))
    throw new Error('authorization operation already exists')
  let writeError: unknown
  try {
    await writer.rest.issues.createComment({ ...input.repo, issue_number: input.prNumber, body })
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'status' in error &&
      typeof error.status === 'number' &&
      Number.isInteger(error.status) &&
      error.status >= 400 &&
      error.status < 500
    )
      throw error
    writeError = error
  }
  const receipt = confirmPublication(await observe(input), record, body)
  if (receipt === undefined)
    throw new Error(writeError ? 'ambiguous authorization write' : 'authorization write not active')
  return receipt
}
async function issueAuthorization({
  github,
  writer,
  repo,
  snapshot,
  policy,
  lane,
  source,
  evidence,
  operationId,
}: {
  github: Reader
  writer: Writer
  repo: Repo
  snapshot: Snapshot
  policy: Policy
  lane: string
  source: string
  evidence: string
  operationId: string
}): Promise<Receipt> {
  const record = {
    version: 1,
    kind: 'grant',
    operationId,
    repositoryId: snapshot.repositoryId,
    pullRequestId: snapshot.pullRequestId,
    pullRequest: snapshot.pullRequest,
    headSha: snapshot.headSha,
    baseRef: snapshot.baseRef,
    baseSha: snapshot.baseSha,
    lane,
    source,
    previous: snapshot.previous,
    evidence,
  }
  return publish({
    github,
    writer,
    repo,
    snapshot,
    policy,
    record,
    requirePrevious: true,
    requireBaseSha: lane === 'dependabot',
  })
}
function withdrawal(snapshot: Snapshot, operationId: string, reason: string): AuthorizationRecord {
  return {
    version: 1,
    kind: 'withdraw',
    operationId,
    repositoryId: snapshot.repositoryId,
    pullRequestId: snapshot.pullRequestId,
    pullRequest: snapshot.pullRequest,
    headSha: snapshot.headSha,
    baseRef: snapshot.baseRef,
    baseSha: snapshot.baseSha,
    lane: 'all',
    source: 'revoke',
    previous: snapshot.previous,
    evidence: reason,
  }
}
async function withdrawAuthorization({
  github,
  writer,
  repo,
  prNumber,
  policy,
  operationId,
  reason,
  expected,
}: Input & { writer: Writer; operationId: string; reason: string; expected?: Snapshot }) {
  if (expected && expected.pullRequest !== prNumber)
    throw new Error('authorization snapshot is for another PR')
  const snapshot = expected ?? (await captureAuthorization({ github, repo, prNumber, policy }))
  return publish({
    github,
    writer,
    repo,
    snapshot,
    policy,
    record: withdrawal(snapshot, operationId, reason),
    requirePrevious: expected !== undefined,
    requireBaseSha: expected !== undefined,
  })
}

async function withdrawFailedDependabotPublication({
  github,
  writer,
  repo,
  policy,
  snapshot,
  runId,
}: Omit<Input, 'prNumber'> & { writer: Writer; snapshot: Snapshot; runId: number }) {
  const input = { github, repo, prNumber: snapshot.pullRequest, policy }
  const before = await observe(input)
  if (
    !(sameScope(before.scope, snapshot, true) && before.allowed) ||
    before.receipt.id !== before.previous ||
    before.receipt.record.operationId !== `deps-grant:${runId}` ||
    before.receipt.record.lane !== 'dependabot' ||
    before.receipt.record.source !== 'dependabot' ||
    before.receipt.record.previous !== snapshot.previous
  )
    return

  // The predecessor condition remains effective if another receipt lands after this read.
  return writePublication(
    input,
    writer,
    before.comments,
    withdrawal(
      { ...snapshot, previous: before.receipt.id },
      `deps-revoke:publication:${runId}`,
      'failed_dependabot_publication',
    ),
  )
}

export {
  captureAuthorization,
  issueAuthorization,
  matchesId,
  policyFromEnv,
  readAuthorization,
  withdrawAuthorization,
  withdrawFailedDependabotPublication,
}
