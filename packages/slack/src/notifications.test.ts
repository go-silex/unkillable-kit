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
    const seen: { message?: unknown } = {}
    const port = slack({ status: 'ok', value: receipt }, seen)
    const result = await channel(port).send({
      ...delivery,
      message: { ...delivery.message, link: { href: 'https://evil.example/x', label: 'Open' } },
    })
    expect(result).toEqual({ status: 'permanent', code: 'payload_invalid' })
    expect(seen.message).toBeUndefined()
  })

  it('refuses a header, a field list or an unknown block past its own limit', async () => {
    const seen: { message?: unknown } = {}
    const port = slack({ status: 'ok', value: receipt }, seen)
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
    expect(seen.message).toBeUndefined()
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
    expect(seen.message?.text).toContain('&lt;!channel&gt;')
    expect(seen.message?.text).not.toContain('<!channel>')
    expect(seen.message?.blocks.at(-1)?.text?.text).toBe(`<${href}|Open>`)
  })

  it.each([
    ['surrogate', (room: number) => `${'x'.repeat(room - 1)}\uD83D\uDE00yyyy`],
    ['entity', (room: number) => `${'x'.repeat(room - 2)}&yyyy`],
  ])('truncates a %s without splitting a scalar, an entity or the link', async (_label, build) => {
    const seen: { message?: { text: string; blocks: Array<{ text?: { text: string } }> } } = {}
    const href = `${origin}/items/1`
    const label = 'A & B'
    const token = `<${href}|A &amp; B>`
    const room = 4_000 - token.length - 2
    const result = await channel(slack({ status: 'ok', value: receipt }, seen)).send({
      ...delivery,
      message: { message: { text: build(room) }, link: { href, label } },
    })
    expect(result).toEqual({ status: 'sent' })
    const text = seen.message?.text ?? ''
    expect(text.endsWith(`\n${token}`)).toBe(true)
    expect(text.length).toBeLessThanOrEqual(4_000)
    expect(text).not.toMatch(/\p{Cs}/u)
    const head = text.slice(0, -(token.length + 1))
    expect(head.endsWith('…')).toBe(true)
    expect(
      head.replaceAll('&amp;', '').replaceAll('&lt;', '').replaceAll('&gt;', ''),
    ).not.toContain('&')
    expect(seen.message?.blocks.at(-1)?.text?.text).toBe(token)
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
    const seen: { message?: unknown } = {}
    const port = slack({ status: 'ok', value: receipt }, seen)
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
    expect(seen.message).toBeUndefined()
  })
})
