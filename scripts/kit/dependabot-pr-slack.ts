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
const SECURITY_TITLE = /^(?:[^:\r\n]+: )?(?:\[security\] |⬆️🔒 )(?:bump|update|remove)\b/i
const SECURITY_NOTICE = /(?:^| )(\*\*)?This update includes (?:a security fix|security fixes)\.\1$/
const INTRO = /^(?:Bumps |Updates the requirements on |Removes )/
const DEPENDENCY_INTRO = /^(?:Updates|Removes) `[^`]+`(?: |$)/
const BODY_BOUNDARY =
  /^ {0,3}(?:(?:#{1,6}\s+)?(?:release notes|change\s?log|commits)\b|[-*+]\s*\[(?:release notes|change\s?log|commits)\])/i
const BLOCK = /<!--|-->|<\/?(details|blockquote|pre)\b[^>]*>/gi
const BLOCK_LINE = /^ {0,3}<|<!--/
const QUOTED_OR_INDENTED = /^ {0,3}(?:>| {4}|\t)/
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const COMMANDS = '<summary>Dependabot commands and options</summary>'
const COMMAND_LINE =
  /^(?:<br \/>|You can trigger Dependabot actions by commenting on this PR:|- `@dependabot [^`]+` will .+)$/
const BODY_LIMIT = 65_536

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

function nextContent(lines: string[], start: number) {
  let index = start
  while (index < lines.length && !lines[index].trimEnd()) index++
  return index
}

function securityFooter(lines: string[], start: number, alertsUrl: string) {
  const notice = `You can disable automated security fix PRs for this repo from the [Security Alerts page](${alertsUrl}).`
  const details = nextContent(lines, start)
  const summary = nextContent(lines, details + 1)
  if (lines[details]?.trimEnd() !== '<details>' || lines[summary]?.trimEnd() !== COMMANDS)
    return false

  let index = nextContent(lines, summary + 1)
  while (COMMAND_LINE.test(lines[index]?.trimEnd() ?? '')) index = nextContent(lines, index + 1)
  const close = nextContent(lines, index + 1)
  return (
    lines[index]?.trimEnd() === notice &&
    lines[close]?.trimEnd() === '</details>' &&
    nextContent(lines, close + 1) === lines.length
  )
}

function updateTag(blocks: string[], token: string, name: string) {
  if (!token.startsWith('</')) blocks.push(name)
  else if (blocks.at(-1) === name) blocks.pop()
}

function updateBlocks(line: string, blocks: string[]) {
  for (const [token, tag] of line.matchAll(BLOCK)) {
    if (blocks.at(-1) === 'comment') {
      if (token === '-->') blocks.pop()
    } else if (token === '<!--') {
      blocks.push('comment')
    } else if (tag) updateTag(blocks, token, tag.toLowerCase())
  }
}

function skipFence(lines: string[], start: number, fence: string) {
  const close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`)
  let index = start
  while (index < lines.length && !close.test(lines[index])) index++
  return index
}

// Dependency sections can follow one another; skip their metadata without scanning its prose.
function* topLevelLines(lines: string[]) {
  const blocks: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd()
    if (QUOTED_OR_INDENTED.test(line)) continue
    const inComment = blocks.at(-1) === 'comment'
    const fence = !inComment && FENCE.exec(line)?.[1]
    if (fence) {
      if (!blocks.length) return
      i = skipFence(lines, i + 1, fence)
      continue
    }
    if (inComment || BLOCK_LINE.test(line)) {
      updateBlocks(line, blocks)
      continue
    }
    if (!blocks.length) yield [i, line] as const
  }
}

function securityLeadIn(line: string, lines: string[], index: number) {
  if (SECURITY_NOTICE.test(line)) return true
  const next = nextContent(lines, index + 1)
  const following = lines[next]?.trimEnd() ?? ''
  return (
    SECURITY_NOTICE.exec(following)?.index === 0 ||
    (following === '<details>' &&
      lines[next + 1]?.trimEnd() === '<summary>Vulnerabilities fixed</summary>')
  )
}

function hasSecurityNotice(body: string, alertsUrl: string) {
  // Don't treat a truncated body as a complete template or omit late group notices.
  if (body.length > BODY_LIMIT) return false
  const lines = body.split(/\r?\n/)
  let intro = false
  for (const [i, line] of topLevelLines(lines)) {
    if (line === '---') return intro && securityFooter(lines, i + 1, alertsUrl)
    if (BODY_BOUNDARY.test(line)) return false
    if (!(intro ? DEPENDENCY_INTRO : INTRO).test(line)) continue
    intro = true
    if (securityLeadIn(line, lines, i)) return true
  }
  return false
}

function classify(pull: unknown, number: number, slug: string, serverUrl: string) {
  const pr = object(pull)
  if (pr?.number !== number) throw new Error('unexpected pull request number')
  if (object(pr.user)?.id !== DEPENDABOT_USER) return 'not-eligible'
  const { title, body } = pr
  if (typeof title !== 'string' || (body !== null && typeof body !== 'string'))
    throw new Error('invalid pull request metadata')
  const alertsUrl = `${serverUrl.replace(/\/$/, '')}/${slug}/network/alerts`
  return SECURITY_TITLE.test(title) || (body && hasSecurityNotice(body, alertsUrl))
    ? 'security'
    : 'security-unconfirmed'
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
  const slug = `${repo.owner}/${repo.repo}`
  const classification = classify(current, number, slug, serverUrl)
  if (classification !== 'security') return classification
  if (!(token?.trim() && channel?.trim())) return 'not-configured'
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
  'security-unconfirmed':
    'No recognized Dependabot security notice; no Slack post. If a security update was expected, check the repository Security tab.',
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
    if (pr) {
      if (!positiveInteger(pr.number)) throw new Error('invalid resolved pull request number')
      const classification = classify(
        pr,
        pr.number,
        `${repo.owner}/${repo.repo}`,
        required('GITHUB_SERVER_URL'),
      )
      if (classification === 'security')
        appendFileSync(required('GITHUB_OUTPUT'), `pr=${pr.number}\n`)
      else if (classification === 'security-unconfirmed')
        console.log(`${repo.owner}/${repo.repo}#${pr.number}: ${deliveryStatus[classification]}`)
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
