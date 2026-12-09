import * as z from 'zod'
import type { SlackMessageMetadata } from './types'

/** Slack event types: letters, digits, underscore, hyphen. No prose and no period. */
export const EVENT_TYPE = /^[A-Za-z0-9_-]{1,64}$/
/** Opaque correlation id. The same alphabet, so the field cannot carry message text. */
export const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/

const caller = z.strictObject({
  eventType: z.string().regex(EVENT_TYPE),
  id: z.string().regex(OPAQUE_ID),
})

const echoed = z.looseObject({
  event_type: z.string().regex(EVENT_TYPE),
  event_payload: z.looseObject({ id: z.string().regex(OPAQUE_ID) }),
})

/**
 * `undefined` means the caller omitted metadata. `null` is a refusal (`payload_invalid`).
 * A present value may carry only the event type and the opaque id.
 */
export function parseMetadata(input: unknown): SlackMessageMetadata | null | undefined {
  if (input === undefined) return undefined
  const parsed = caller.safeParse(input)
  return parsed.success ? parsed.data : null
}

/** Provider metadata is returned only as event type and opaque id. Any other field is dropped. */
export function readMetadata(input: unknown): SlackMessageMetadata | null {
  const parsed = echoed.safeParse(input)
  if (!parsed.success) return null
  return { eventType: parsed.data.event_type, id: parsed.data.event_payload.id }
}

export function metadataWire(metadata: SlackMessageMetadata): Readonly<{
  event_type: string
  event_payload: Readonly<{ id: string }>
}> {
  return { event_type: metadata.eventType, event_payload: { id: metadata.id } }
}
