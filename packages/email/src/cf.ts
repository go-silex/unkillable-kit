/**
 * Cloudflare Email Sending — Workers binding adapter (ADR-0004).
 * Binding shape matches CF Workers Email Service `env.EMAIL.send(...)`.
 *
 * Transport leaf: scrub headers + fail-closed single mailbox (parity SMTP envelope).
 * Prefer {@link createEmailPort} / EmailPort for product code — not a raw leave export.
 */

import { isValidMailboxAddress } from './domain'
import { scrubEmailAddress, scrubHeaderLine } from './scrub'
import { EmailPolicyError } from './types'

export type CfEmailAddress = string | { email: string; name?: string }

// The binding requires both fields on an object. Callers may omit the display name.
type NamedAddress = { email: string; name: string }

function hasDisplayName(address: CfEmailAddress): address is NamedAddress {
  return typeof address !== 'string' && !!address.name
}

/** Minimal binding surface used by the kit (mockable in tests). */
export type SendEmailBinding = {
  send: (msg: {
    to: string | string[]
    from: string | NamedAddress
    subject: string
    text?: string
    html?: string
    replyTo?: CfEmailAddress
  }) => Promise<{ messageId?: string } | undefined>
}

export type SendCfInput = {
  to: string
  from: CfEmailAddress
  subject: string
  text: string
  html?: string
}

/**
 * CF transport leaf — scrubs headers and validates to/from mailbox before binding.send.
 * Package-internal; product path = EmailPort via createEmailPort / createCfEmailPort.
 */
export async function sendCf(
  binding: SendEmailBinding,
  input: SendCfInput,
): Promise<{ ok: true; transport: 'cf'; messageId?: string }> {
  const to = scrubHeaderLine(input.to).trim()
  const subject = scrubHeaderLine(input.subject).trimEnd()
  const safeFrom = scrubEmailAddress(input.from)
  const fromEmail = typeof safeFrom === 'string' ? safeFrom : safeFrom.email
  if (!(isValidMailboxAddress(to) && isValidMailboxAddress(fromEmail))) {
    throw new EmailPolicyError(
      'EMAIL_ADDRESS_INVALID',
      'EMAIL_ADDRESS_INVALID: to/from must be a single printable-ASCII mailbox (exactly one @)',
    )
  }
  const res = await binding.send({
    to,
    from: hasDisplayName(safeFrom) ? safeFrom : fromEmail,
    subject,
    text: input.text,
    html: input.html,
  })
  return {
    ok: true,
    transport: 'cf',
    messageId: res && typeof res === 'object' && 'messageId' in res ? res.messageId : undefined,
  }
}
