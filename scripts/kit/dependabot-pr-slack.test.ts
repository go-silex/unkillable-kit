import assert from 'node:assert/strict'
import { deliverDependabotPull } from './dependabot-pr-slack.ts'

const actions = { id: 41898282, type: 'Bot' }
const human = { id: 17, type: 'User' }
const marker = '<!-- kit:dependabot-pr-slack:v1 -->'
const number = 42

function comment(id: number, body: string, user: typeof actions) {
  return { id, node_id: String(id), body, user, performed_via_github_app: null }
}

function fixture() {
  const calls: string[] = []
  const payloads: unknown[] = []
  const comments = [comment(1, marker, human)]
  const pull = {
    number,
    id: 95,
    state: 'closed',
    mergeable: null,
    user: { id: 49699333, login: 'dependabot[bot]' },
    base: { ref: 'main' },
    head: { sha: 'a'.repeat(40) },
    title: 'Bump sample [security] <!channel> <https://example.net|click>',
    body: 'Bumps sample.\n\n**This update includes a security fix.**',
    html_url: 'https://example.net/<!channel>',
  }
  let nextId = 2
  const options = {
    response: async () => Response.json({ ok: true }),
    loseReservationResponse: false,
    cannotClear: false,
  }
  const input = {
    repo: { owner: 'example', repo: 'sample' },
    number,
    token: String(number),
    channel: 'test-channel',
    serverUrl: 'https://github.com',
    github: {
      rest: {
        pulls: {
          async get({ pull_number }: { pull_number: number }) {
            assert.equal(pull_number, number)
            calls.push('get')
            return { data: pull }
          },
        },
        issues: {
          async listComments({ issue_number, page = 1 }: { issue_number: number; page?: number }) {
            assert.equal(issue_number, number)
            calls.push('list')
            return { data: comments.slice((page - 1) * 100, page * 100) }
          },
        },
      },
    },
    writer: {
      rest: {
        issues: {
          async createComment({ issue_number, body }: { issue_number: number; body: string }) {
            assert.equal(issue_number, number)
            calls.push('reserve')
            const data = comment(nextId++, body, actions)
            comments.push(data)
            if (options.loseReservationResponse) throw new Error('lost reservation response')
            return { data }
          },
          async deleteComment({ comment_id }: { comment_id: number }) {
            calls.push('release')
            if (options.cannotClear) throw new Error('could not clear reservation')
            const index = comments.findIndex((entry) => entry.id === comment_id)
            assert.ok(index > 0)
            comments.splice(index, 1)
          },
        },
      },
    },
    async post(url: string, init: RequestInit) {
      assert.equal(url, 'https://slack.com/api/chat.postMessage')
      assert.equal(init.redirect, 'error')
      calls.push('post')
      payloads.push(JSON.parse(String(init.body)))
      return options.response()
    },
  }
  return { input, pull, calls, payloads, comments, options }
}

{
  const { input, calls, payloads, pull } = fixture()
  pull.body = 'Ordinary lead-in.'
  assert.equal(await deliverDependabotPull(input), 'posted')
  assert.deepEqual(calls, ['get', 'list', 'reserve', 'post'])
  assert.deepEqual(payloads, [
    {
      channel: 'test-channel',
      text:
        ':warning: Dependabot security PR example/sample#42\n' +
        '<https://github.com/example/sample/pull/42|Open PR>',
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
    },
  ])
  assert.equal(await deliverDependabotPull(input), 'reserved')
  assert.deepEqual(calls.slice(4), ['get', 'list'])
}

for (const body of [
  'Bumps sample.\n\n<details><summary>Release notes</summary>Includes a security fix</details>',
  'Bumps sample.\n- [Release notes](https://example.net)\n\nThis release includes a security fix.',
  'Bumps sample.\n\n## Changelog\n\nIncludes a security fix.',
  'Bumps sample.\n\n> This release includes a security fix.',
  'Bumps sample.\n<!-- Dependabot security -->',
]) {
  const { input, pull, calls } = fixture()
  pull.title = 'Bump sample from 1.0 to 1.1'
  pull.body = body
  assert.equal(await deliverDependabotPull(input), 'not-eligible', body)
  assert.deepEqual(calls, ['get'])
}

{
  const { input, pull, calls } = fixture()
  pull.user.id = human.id
  assert.equal(await deliverDependabotPull(input), 'not-eligible')
  assert.deepEqual(calls, ['get'])
}

{
  const { input, pull, calls } = fixture()
  pull.title = 'Bump sample from 1.0 to 1.1'
  assert.equal(await deliverDependabotPull({ ...input, token: '' }), 'not-configured')
  assert.equal(await deliverDependabotPull({ ...input, channel: '' }), 'not-configured')
  assert.deepEqual(calls, ['get', 'get'])
  assert.equal(await deliverDependabotPull(input), 'posted')
}

for (const response of [
  async () => {
    throw new Error('lost post response')
  },
  async () => new Response('unreadable result'),
  async () => Response.json({ ok: false }, { status: 502 }),
]) {
  const { input, calls, options } = fixture()
  options.response = response
  assert.equal(await deliverDependabotPull(input), 'delivery-unknown')
  assert.equal(await deliverDependabotPull(input), 'reserved')
  assert.deepEqual(calls, ['get', 'list', 'reserve', 'post', 'get', 'list'])
}

{
  const { input, calls, options } = fixture()
  options.response = async () => Response.json({ ok: false })
  assert.equal(await deliverDependabotPull(input), 'declined')
  assert.deepEqual(calls, ['get', 'list', 'reserve', 'post', 'release'])
  options.response = async () => Response.json({ ok: true })
  assert.equal(await deliverDependabotPull(input), 'posted')
  assert.equal(await deliverDependabotPull(input), 'reserved')
}

{
  const { input, options, payloads } = fixture()
  options.response = async () => Response.json({ ok: false })
  options.cannotClear = true
  assert.equal(await deliverDependabotPull(input), 'declined-retained')
  assert.equal(await deliverDependabotPull(input), 'reserved')
  assert.equal(payloads.length, 1)
}

{
  const { input, options, payloads } = fixture()
  options.loseReservationResponse = true
  await assert.rejects(deliverDependabotPull(input), /lost reservation response/)
  assert.equal(await deliverDependabotPull(input), 'reserved')
  assert.equal(payloads.length, 0)
}

{
  const { input, calls, comments } = fixture()
  for (let id = 2; id <= 100; id++) comments.push(comment(id, 'review', human))
  comments.push(comment(101, marker, actions))
  assert.equal(await deliverDependabotPull(input), 'reserved')
  assert.deepEqual(calls, ['get', 'list', 'list'])
}

console.log('PASS: Dependabot PR notification')
