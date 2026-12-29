/**
 * The login address proof mail (ADR-0031 D4, D8), apart from the magic-link and reset senders:
 * a Kit template, or the App's dedicated proof renderer supplied with the opt-in. The configured
 * `emailConfig.render` keeps its two kinds and never receives a proof.
 */
import { assertSafeTokenHref, buildAddressProofEmailText } from '@kit/email'
import {
  type AuthEmailContent,
  type AuthEmailInput,
  type AuthEmailPort,
  type AuthEmailRenderInput,
  resolveRecipientEmailLocale,
} from '../auth-email'

/** A proof token is valid for at most one hour (ADR-0031 D4). */
export const ADDRESS_PROOF_EXPIRES_IN_SEC = 3600

type AddressProofRenderInput = Omit<AuthEmailRenderInput, 'kind'> & { kind: 'address-proof' }

export type AddressProofRenderer = (
  input: AddressProofRenderInput,
) => AuthEmailContent | Promise<AuthEmailContent>

type AddressProofMailInput = Omit<AuthEmailInput, 'expiresInSec'> & {
  render?: AddressProofRenderer
}

/** Sends one proof mail tagged `address-proof`, or throws; the caller records nothing verified. */
export async function sendAddressProofMail(
  emailPort: AuthEmailPort,
  input: AddressProofMailInput,
): Promise<void> {
  const { email, emailConfig, render } = input
  const locale = await resolveRecipientEmailLocale(emailConfig, email)
  const { productName } = emailConfig
  let message: AuthEmailContent & { to: string }
  if (render !== undefined) {
    const url = assertSafeTokenHref(input.url, input)
    try {
      const { subject, text, html } = await render({
        kind: 'address-proof',
        to: email,
        url,
        locale,
        productName,
        expiresInSec: ADDRESS_PROOF_EXPIRES_IN_SEC,
      })
      if (typeof subject !== 'string' || typeof text !== 'string' || typeof html !== 'string')
        throw new TypeError('Expected string fields from renderer')
      message = { to: email, subject, text, html }
    } catch {
      // Renderer errors may contain the token URL. Do not forward the error or its cause.
      throw new Error('AUTH_EMAIL_RENDER_FAILED')
    }
  } else {
    message = buildAddressProofEmailText({
      to: email,
      proofUrl: input.url,
      productName,
      locale,
      presentation: emailConfig.presentation,
      allowedOrigins: input.allowedOrigins,
      allowLoopbackHttp: input.allowLoopbackHttp,
    })
  }
  const sent = await emailPort.send({ ...message, purpose: 'address-proof' })
  if (!sent.ok) throw new Error('email send returned not ok')
}
