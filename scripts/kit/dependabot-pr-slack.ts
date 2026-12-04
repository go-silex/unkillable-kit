import { appendFileSync } from 'node:fs'
import { argv, env } from 'node:process'
import { resolveDependabotPull } from './lib/dependabot-run.ts'
import type { Repo } from './lib/head-authorization.ts'
import {
  createGateReader,
  createGateWriter,
  type PublicationWriter,
  type Reader,
} from './lib/merge-gate-github.ts'

const DEPENDABOT_USER = 49699333
const ACTIONS_USER = 41898282
const RESERVATION = '<!-- kit:dependabot-pr-slack:v1 -->'
const PAGE_SIZE = 100
const COMMENT_PAGES = 11
const SECURITY =
  /security (?:vulnerabilit(?:y|ies)|update)|includes a security fix|dependabot security|\[security\]/i
// Use only the lead-in, before embedded or quoted material and release links.
const BODY_BOUNDARY =
  /<!--|<(?:details|summary|blockquote)\b|^\s*(?:>|```|~~~|---|(?:#{1,6}\s+)?(?:release notes|change\s?log|commits)\b|[-*+]\s*\[(?:release notes|change\s?log|commits)\])/im

type Delivery = {
  github: {
    rest: {
      pulls: Pick<Reader['rest']['pulls'], 'get'>
      issues: Pick<Reader['rest']['issues'], 'listComments'>
    }
  }
  writer: {
    rest: { issues: Pick<PublicationWriter['rest']['issues'], 'createComment' | 'deleteComment'> }
  }
  repo: Repo
  number: number
  token?: string
  channel?: string
  serverUrl: string
  post?: (url: string, init: RequestInit) => Promise<Response>
}

const object = (value: unknown) =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null

function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

function eligible(pull: unknown, number: number) {
  const pr = object(pull)
  if (pr?.number !== number) throw new Error('unexpected pull request number')
  if (object(pr.user)?.id !== DEPENDABOT_USER) return false
  const { title, body } = pr
  if (typeof title !== 'string' || (body !== null && typeof body !== 'string'))
    throw new Error('invalid pull request metadata')
  if (SECURITY.test(title)) return true
  const lead = (body ?? '').slice(0, 2048)
  const boundary = lead.search(BODY_BOUNDARY)
  return SECURITY.test(boundary < 0 ? lead : lead.slice(0, boundary))
}

function reservationId(value: unknown): number | undefined {
  const comment = object(value)
  const user = object(comment?.user)
  if (comment?.body !== RESERVATION || user?.id !== ACTIONS_USER || user.type !== 'Bot') return
  const id = comment.id
  if (typeof id !== 'number' || !positiveInteger(id)) throw new Error('invalid reservation')
  return id
}

async function alreadyReserved({ github, repo, number }: Delivery) {
  const issue = { ...repo, issue_number: number, per_page: PAGE_SIZE }
  for (let page = 1; page <= COMMENT_PAGES; page++) {
    const { data, headers } = await github.rest.issues.listComments({ ...issue, page })
    if (!Array.isArray(data)) throw new Error('invalid comment listing')
    if (data.some((comment) => reservationId(comment) !== undefined)) return true
    if (data.length < PAGE_SIZE && !/;\s*rel="next"/.test(headers?.link ?? '')) return false
  }
  throw new Error('comment listing exceeds read limit')
}

function repository(value: string): Repo {
  const match = /^([a-z0-9-]+)\/([a-z0-9_.-]+)$/i.exec(value)
  if (!match || match[0] !== value || match[2] === '.' || match[2] === '..')
    throw new Error('invalid repository')
  return { owner: match[1], repo: match[2] }
}

function pullUrl(serverUrl: string, slug: string, number: number) {
  const server = new URL(serverUrl)
  if (server.protocol !== 'https:' || server.href !== `${server.origin}/`)
    throw new Error('invalid GitHub origin')
  return `${server.origin}/${slug}/pull/${number}`
}

export async function deliverDependabotPull(input: Delivery) {
  const { github, writer, repo, number, token, channel, serverUrl, post = fetch } = input
  if (!positiveInteger(number)) throw new Error('invalid pull request number')
  const { data: current } = await github.rest.pulls.get({ ...repo, pull_number: number })
  if (!eligible(current, number)) return 'not-eligible'
  if (!(token?.trim() && channel?.trim())) return 'not-configured'
  const slug = `${repo.owner}/${repo.repo}`
  repository(slug)
  const url = pullUrl(serverUrl, slug, number)
  if (await alreadyReserved(input)) return 'reserved'

  // The job serializes by PR number. Only this authenticated comment reserves delivery.
  const receipt = await writer.rest.issues.createComment({
    ...repo,
    issue_number: number,
    body: RESERVATION,
  })
  const id = reservationId(object(receipt)?.data)
  if (id === undefined) throw new Error('unconfirmed reservation')

  try {
    const response = await post('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel,
        // PR text never reaches Slack. Use only the validated repository and PR number.
        text: `:warning: Dependabot security PR ${slug}#${number}\n<${url}|Open PR>`,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) return 'delivery-unknown'
    const result = object(await response.json())
    if (result?.ok === true) return 'posted'
    if (result?.ok !== false) return 'delivery-unknown'
  } catch {
    return 'delivery-unknown'
  }

  // Only an explicit refusal permits retry without first checking the channel.
  try {
    await writer.rest.issues.deleteComment({ ...repo, comment_id: id })
    return 'declined'
  } catch {
    return 'declined-retained'
  }
}

function required(name: string) {
  const value = env[name]
  if (!value) throw new Error('missing workflow setting')
  return value
}

function idFromEnv(name: string) {
  const value = required(name)
  const id = Number(value)
  if (String(id) !== value || !positiveInteger(id)) throw new Error('invalid workflow identifier')
  return id
}

const deliveryStatus = {
  'not-eligible': 'Skipped: PR no longer qualifies.',
  'not-configured': '::warning::Slack token or channel is missing. Configure both and re-run.',
  reserved: 'Skipped: this PR already has a delivery reservation.',
  posted: 'Posted the PR notification.',
  'delivery-unknown':
    '::warning::Slack delivery could not be confirmed. Reservation kept. Check the channel before sending manually.',
  declined:
    '::warning::Slack declined the notification. Reservation cleared; fix the configuration and re-run.',
  'declined-retained':
    '::warning::Slack declined the notification and reservation clearance could not be confirmed. Check the PR before retrying.',
} as const

async function main(mode: string | undefined) {
  const repo = repository(required('GITHUB_REPOSITORY'))
  const token = required('GH_TOKEN')
  const options = { baseUrl: env.GITHUB_API_URL }
  const github = createGateReader(token, options)
  if (mode === 'resolve') {
    const pr = await resolveDependabotPull(github, repo, idFromEnv('SOURCE_RUN_ID'), 'all')
    if (pr && eligible(pr, pr.number)) {
      if (!positiveInteger(pr.number)) throw new Error('invalid resolved pull request number')
      appendFileSync(required('GITHUB_OUTPUT'), `pr=${pr.number}\n`)
    }
  } else if (mode === 'deliver') {
    const result = await deliverDependabotPull({
      github,
      writer: createGateWriter(token, options),
      repo,
      number: idFromEnv('PR_NUMBER'),
      token: env.SLACK_BOT_TOKEN,
      channel: env.CHANNEL,
      serverUrl: required('GITHUB_SERVER_URL'),
    })
    console.log(deliveryStatus[result])
  } else {
    throw new Error('invalid workflow mode')
  }
}

if (import.meta.main) {
  try {
    await main(argv[2])
  } catch {
    console.log(
      '::warning::GitHub could not confirm the PR or reservation. No Slack message was attempted.',
    )
  }
}
