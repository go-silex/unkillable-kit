import * as z from 'zod'
import type { SlackMessage } from './types'

/** A lone UTF-16 surrogate: a cut pair, never sent. */
const LONE_SURROGATE = /\p{Cs}/u

/** Non-blank text within `max` UTF-16 code units. */
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() !== '' && !LONE_SURROGATE.test(value))

const plainText = (max: number) =>
  z.strictObject({ type: z.literal('plain_text'), text: text(max), emoji: z.boolean().optional() })

const anyText = (max: number) =>
  z.discriminatedUnion('type', [
    plainText(max),
    z.strictObject({
      type: z.literal('mrkdwn'),
      text: text(max),
      verbatim: z.boolean().optional(),
    }),
  ])

const blockId = z.string().min(1).max(255).optional()

/** The fixed Block Kit subset of ADR-0021; any other type or property is refused locally. */
const block = z.discriminatedUnion('type', [
  z
    .strictObject({
      type: z.literal('section'),
      block_id: blockId,
      text: anyText(3000).optional(),
      fields: z.array(anyText(2000)).min(1).max(10).optional(),
    })
    .refine((section) => section.text !== undefined || section.fields !== undefined),
  z.strictObject({ type: z.literal('header'), block_id: blockId, text: plainText(150) }),
  z.strictObject({
    type: z.literal('context'),
    block_id: blockId,
    elements: z.array(anyText(3000)).min(1).max(10),
  }),
  z.strictObject({ type: z.literal('divider'), block_id: blockId }),
])

const message = z
  .strictObject({ text: text(4000), blocks: z.array(block).min(1).max(50).optional() })
  .refine((value) => {
    const ids = (value.blocks ?? []).flatMap((b) => (b.block_id === undefined ? [] : [b.block_id]))
    return new Set(ids).size === ids.length
  })

/** The validated message, or `null` for `payload_invalid` with zero network. */
export function parseMessage(input: unknown): SlackMessage | null {
  const parsed = message.safeParse(input)
  return parsed.success ? (parsed.data as SlackMessage) : null
}
