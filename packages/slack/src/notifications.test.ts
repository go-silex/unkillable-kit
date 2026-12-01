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
    expect(seen.message?.text).toContain('&lt;!channel&gt;')
    expect(seen.message?.text).not.toContain('<!channel>')
    expect(seen.message?.blocks.at(-1)?.text?.text).toBe(`<${href}|Open>`)
  })
})
