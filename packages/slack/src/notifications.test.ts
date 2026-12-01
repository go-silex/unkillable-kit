import { describe, expect, it } from 'vitest'
import {
  createSlackNotificationChannel,
  escapeSlackText,
  type SlackNotificationDelivery,
} from './notifications'
import type { Slack, SlackOutcome, SlackReceipt } from './types'

const origin = 'https://app.example.test'
const receipt: SlackReceipt = { channelId: 'C123', ts: '1.2' }
const delivery = {
  orgId: 'org-a',
  deliveryId: 'del-1',
  installationId: 'inst-1',
  generation: 1,
  target: { kind: 'channel', slackChannelId: 'C123' },
  message: {
    message: { text: 'Hello' },
    link: { href: `${origin}/items/1`, label: 'Open' },
  },
} satisfies SlackNotificationDelivery

function slack(outcome: SlackOutcome<SlackReceipt>, seen: { message?: unknown } = {}) {
  return {
    postMessage: async (input: { message: unknown }) => {
      seen.message = input.message
      return outcome
    },
  } as Pick<Slack, 'postMessage'>
}

function channel(port: Pick<Slack, 'postMessage'>) {
  return createSlackNotificationChannel({ slack: port, allowedAppOrigins: [origin] })
}

describe('slack notification channel', () => {
  it('escapes caller text so it cannot become a mention token', () => {
    expect(escapeSlackText('<!channel> & <!here>')).toBe('&lt;!channel&gt; &amp; &lt;!here&gt;')
  })

  it('sends once and keeps the deeplink whole in the fallback and the last block', async () => {
    const seen: { message?: { text: string; blocks: Array<{ text: { text: string } }> } } = {}
    const result = await channel(slack({ status: 'ok', value: receipt }, seen)).send(delivery)
    expect(result).toEqual({ status: 'sent' })
    expect(seen.message?.text).toContain(`${origin}/items/1`)
    expect(seen.message?.blocks.at(-1)?.text.text).toBe(`<${origin}/items/1|Open>`)
  })

  it('passes a 429 hint through and does not clamp it inside the budget', async () => {
    const result = await channel(
      slack({ status: 'retryable', code: 'rate_limited', retryAfterSeconds: 30 }),
    ).send(delivery)
    expect(result).toEqual({ status: 'retryable', code: 'rate_limited', retryAfterSeconds: 30 })
  })

  it('returns the budget code when the hint exceeds 86400 seconds', async () => {
    const result = await channel(
      slack({ status: 'retryable', code: 'rate_limited', retryAfterSeconds: 86_401 }),
    ).send(delivery)
    expect(result).toEqual({ status: 'permanent', code: 'retry_after_exceeds_budget' })
  })

  it('refuses a link outside the allowlist without calling Slack', async () => {
    let called = false
    const port = {
      postMessage: async () => {
        called = true
        return { status: 'ok', value: receipt }
      },
    } as Pick<Slack, 'postMessage'>
    const result = await channel(port).send({
      ...delivery,
      message: { ...delivery.message, link: { href: 'https://evil.example/x', label: 'Open' } },
    })
    expect(result).toEqual({ status: 'permanent', code: 'payload_invalid' })
    expect(called).toBe(false)
  })

  it('refuses a header, a field list or an unknown block past its own limit', async () => {
    let called = false
    const port = {
      postMessage: async () => {
        called = true
        return { status: 'ok', value: receipt }
      },
    } as Pick<Slack, 'postMessage'>
    const overHeader = {
      ...delivery,
      message: {
        ...delivery.message,
        message: {
          text: 'Hello',
          blocks: [
            {
              type: 'header' as const,
              text: { type: 'plain_text' as const, text: 'H'.repeat(151) },
            },
          ],
        },
      },
    }
    const overFields = {
      ...delivery,
      message: {
        ...delivery.message,
        message: {
          text: 'Hello',
          blocks: [
            {
              type: 'section' as const,
              fields: Array.from({ length: 11 }, () => ({
                type: 'mrkdwn' as const,
                text: 'field',
              })),
            },
          ],
        },
      },
    }
    expect(await channel(port).send(overHeader)).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(await channel(port).send(overFields)).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(
      await channel(port).send({
        ...delivery,
        message: {
          ...delivery.message,
          message: { text: 'Hello', blocks: [{ type: 'image' } as never] },
        },
      }),
    ).toEqual({ status: 'permanent', code: 'payload_invalid' })
    expect(called).toBe(false)
  })

  it('truncates the fallback without cutting the deeplink and escapes caller text', async () => {
    const seen: { message?: { text: string; blocks: Array<{ text?: { text: string } }> } } = {}
    const result = await channel(slack({ status: 'ok', value: receipt }, seen)).send({
      ...delivery,
      message: {
        message: { text: `<!channel> ${'A'.repeat(5_000)}` },
        link: delivery.message.link,
      },
    })
    const href = `${origin}/items/1`
    expect(result).toEqual({ status: 'sent' })
    expect(seen.message?.text).toContain('…')
    expect(seen.message?.text.endsWith(`<${href}|Open>`)).toBe(true)
    expect(seen.message?.text).toContain('&lt;!channel>')
    expect(seen.message?.text).not.toContain('<!channel>')
    expect(seen.message?.blocks.at(-1)?.text?.text).toBe(`<${href}|Open>`)
  })

  it('encodes a link target that would break the mrkdwn token', async () => {
    const seen: { message?: { blocks: Array<{ text?: { text: string } }> } } = {}
    const hostile = 'https://app.example.test/a>b|c'
    const result = await channel(slack({ status: 'ok', value: receipt }, seen)).send({
      ...delivery,
      message: { message: { text: 'Hello' }, link: { href: hostile, label: 'Open' } },
    })
    expect(result).toEqual({ status: 'sent' })
    expect(seen.message?.blocks.at(-1)?.text?.text).toBe(
      '<https://app.example.test/a%3Eb%7Cc|Open>',
    )
  })

  it('accepts the bounded block subset', async () => {
    const seen: { message?: { blocks: Array<{ type: string }> } } = {}
    const result = await channel(slack({ status: 'ok', value: receipt }, seen)).send({
      ...delivery,
      message: {
        ...delivery.message,
        message: {
          text: 'Hello',
          blocks: [
            { type: 'divider', block_id: 'd1' },
            {
              type: 'header',
              block_id: 'h1',
              text: { type: 'plain_text', text: 'Title', emoji: true },
            },
            {
              type: 'section',
              block_id: 's1',
              text: { type: 'mrkdwn', text: 'Body', verbatim: true },
            },
            { type: 'section', fields: [{ type: 'plain_text', text: 'Field' }] },
            {
              type: 'section',
              text: { type: 'plain_text', text: 'Both' },
              fields: [{ type: 'mrkdwn', text: 'F' }],
            },
            { type: 'context', elements: [{ type: 'plain_text', text: 'Note' }] },
          ],
        },
      },
    })
    expect(result).toEqual({ status: 'sent' })
    expect(seen.message?.blocks.map((block) => block.type)).toEqual([
      'divider',
      'header',
      'section',
      'section',
      'section',
      'context',
      'section',
    ])
  })

  it('refuses a malformed link or block without calling Slack', async () => {
    let called = false
    const port = {
      postMessage: async () => {
        called = true
        return { status: 'ok', value: receipt }
      },
    } as Pick<Slack, 'postMessage'>
    const refused = { status: 'permanent', code: 'payload_invalid' }
    const send = (message: SlackNotificationDelivery['message']) =>
      channel(port).send({ ...delivery, message })
    const blocks = (value: unknown) =>
      send({ message: { text: 'Hello', blocks: value as never }, link: delivery.message.link })
    expect(await send({ ...delivery.message, link: { href: 'not a url', label: 'Open' } })).toEqual(
      refused,
    )
    expect(
      await send({ ...delivery.message, link: { href: `${origin}/x?token=1`, label: 'Open' } }),
    ).toEqual(refused)
    expect(
      await send({ ...delivery.message, link: { href: `${origin}/x?secret=1`, label: 'Open' } }),
    ).toEqual(refused)
    expect(
      await send({
        ...delivery.message,
        link: { href: 'http://app.example.test/x', label: 'Open' },
      }),
    ).toEqual(refused)
    for (const value of [
      [{ type: 'divider', block_id: 'token' }],
      [{ type: 'divider', block_id: '' }],
      [{ type: 'divider', block_id: 'a'.repeat(256) }],
      [
        { type: 'divider', block_id: 'same' },
        { type: 'divider', block_id: 'same' },
      ],
      [{ type: 'header', text: { type: 'plain_text', text: 'H', emoji: 'yes' } }],
      [{ type: 'section', text: { type: 'mrkdwn', text: 'H', verbatim: 'yes' } }],
      [{ type: 'section' }],
      [{ type: 'divider', extra: true }],
      [{ type: 'context', elements: [] }],
      [{ type: 'header', text: { type: 'mrkdwn', text: 'H' } }],
    ]) {
      expect(await blocks(value)).toEqual(refused)
    }
    expect(called).toBe(false)
  })
  it('forwards plain text and a harmless query on both adapter sends', async () => {
    const messages: unknown[] = []
    const port = {
      postMessage: async (input: { message: unknown }) => {
        messages.push(input.message)
        return { status: 'ok' as const, value: receipt }
      },
    } as Pick<Slack, 'postMessage'>
    const header = `${'H'.repeat(143)}<!here>`
    const bare = 'HTTPS://app.example.test/bare/@here'
    const message = {
      message: {
        text: bare,
        blocks: [
          { type: 'header' as const, text: { type: 'plain_text' as const, text: header } },
          {
            type: 'context' as const,
            elements: [{ type: 'plain_text' as const, text: 'Review @here' }],
          },
        ],
      },
      link: { href: `${origin}/items?secretariat=agenda`, label: 'Open' },
    }
    const user = {
      kind: 'user' as const,
      user: { id: 'user-a', email: null, emailVerified: false },
    }
    for (const target of [delivery.target, user])
      expect(await channel(port).send({ ...delivery, target, message })).toEqual({
        status: 'sent',
      })
    expect(messages).toHaveLength(2)
    for (const posted of messages) {
      const body = JSON.stringify(posted)
      expect(body).toContain(header)
      expect(body).toContain(bare)
      expect(body).not.toContain('＠')
    }
  })
})
