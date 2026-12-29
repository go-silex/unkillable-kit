/**
 * BA plugin email wiring — Kit templates or Product rendering, sent via EmailPort.
 */
import {
  assertSafeTokenHref,
  buildMagicLinkEmailText,
  buildResetPasswordEmailText,
  type EmailLocale,
  type EmailPort,
  type EmailPresentation,
  type TokenHrefPolicy,
} from '@kit/email'

/** Same type as `@kit/email` EmailPort — do not fork the shape. */
export type AuthEmailPort = EmailPort

export const MAGIC_LINK_EXPIRES_IN_SEC = 300
export const RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC = 3600

export type AuthEmailRenderInput = {
  kind: 'magic-link' | 'reset-password'
  to: string
  url: string
  locale: EmailLocale
  productName: string
  expiresInSec: number
}

export type AuthEmailContent = { subject: string; text: string; html: string }

/** Email language is resolved per recipient; unsupported preferences use the configured fallback. */
export type AuthEmailConfig = {
  productName: string
  fallbackLocale: EmailLocale
  presentation?: EmailPresentation
  resolveRecipientLocale: (
    email: string,
  ) => string | null | undefined | Promise<string | null | undefined>
  render?: (input: AuthEmailRenderInput) => AuthEmailContent | Promise<AuthEmailContent>
}

export type AuthEmailOptions =
  | { emailPort: AuthEmailPort; emailConfig: AuthEmailConfig }
  | { emailPort?: never; emailConfig?: never }

export function assertEmailConfig(emailPort?: AuthEmailPort, emailConfig?: AuthEmailConfig): void {
  if (emailPort && !emailConfig)
    throw new Error('emailConfig is required when emailPort is configured')
  if (emailConfig && !emailPort)
    throw new Error('emailPort is required when emailConfig is configured')
  if (emailConfig?.render !== undefined && typeof emailConfig.render !== 'function')
    throw new Error('emailConfig.render must be a function when configured')
}

export type AuthEmailInput = {
  email: string
  url: string
  emailConfig: AuthEmailConfig
  expiresInSec?: number
} & TokenHrefPolicy

export async function resolveRecipientEmailLocale(
  config: AuthEmailConfig,
  email: string,
): Promise<EmailLocale> {
  const locale = await config.resolveRecipientLocale(email)
  return locale === 'en' || locale === 'fr' ? locale : config.fallbackLocale
}

/** Kit-set purpose of a reset to a verified primary; every other auth send is ordinary. */
type RecoveryPurpose = 'recovery'

/** Hands the rendered message to the port, tagged with `purpose` when one is given. */
type Deliver = (purpose: RecoveryPurpose | undefined) => Promise<void>

/**
 * Kit control of a reset's handoff to the port (ADR-0031 D7, D8). It calls `deliver` at most once,
 * with the purpose it decides, or throws to cancel the send.
 */
export type ResetHandoff = (reset: {
  userId: string
  to: string
  /** The reset token Better Auth stored before calling the sender; its row holds its expiry. */
  token: string
  /** Reset token lifetime in milliseconds. */
  tokenLifetime: number
  deliver: Deliver
}) => Promise<void>

async function sendAuthEmail(
  emailPort: AuthEmailPort,
  input: AuthEmailInput,
  kind: AuthEmailRenderInput['kind'],
  defaultExpiresInSec: number,
  handoff?: (to: string, deliver: Deliver) => Promise<void>,
): Promise<void> {
  const { email, emailConfig } = input
  const locale = await resolveRecipientEmailLocale(emailConfig, email)
  const { productName, render } = emailConfig
  let message: AuthEmailContent & { to: string }
  if (render !== undefined) {
    const url = assertSafeTokenHref(input.url, input)
    try {
      const { subject, text, html } = await render({
        kind,
        to: email,
        url,
        locale,
        productName,
        expiresInSec: input.expiresInSec ?? defaultExpiresInSec,
      })
      if (typeof subject !== 'string' || typeof text !== 'string' || typeof html !== 'string')
        throw new TypeError('Expected string fields from renderer')
      message = { to: email, subject, text, html }
    } catch {
      // Renderer errors may contain the token URL. Do not forward the error or its cause.
      throw new Error('AUTH_EMAIL_RENDER_FAILED')
    }
  } else {
    const params = {
      to: email,
      magicUrl: input.url,
      resetUrl: input.url,
      productName,
      locale,
      presentation: emailConfig.presentation,
      allowedOrigins: input.allowedOrigins,
      allowLoopbackHttp: input.allowLoopbackHttp,
    }
    message =
      kind === 'magic-link' ? buildMagicLinkEmailText(params) : buildResetPasswordEmailText(params)
  }
  // An ordinary send has no `purpose` key.
  const deliver: Deliver = async (purpose) => {
    const sent = await emailPort.send(purpose === undefined ? message : { ...message, purpose })
    if (!sent.ok) throw new Error('email send returned not ok')
  }
  await (handoff ? handoff(message.to, deliver) : deliver(undefined))
}

export function sendMagicLinkMail(emailPort: AuthEmailPort, input: AuthEmailInput): Promise<void> {
  return sendAuthEmail(emailPort, input, 'magic-link', MAGIC_LINK_EXPIRES_IN_SEC)
}

export function sendResetPasswordMail(
  emailPort: AuthEmailPort,
  input: AuthEmailInput,
): Promise<void> {
  return sendAuthEmail(emailPort, input, 'reset-password', RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC)
}

export function createResetPasswordSender(
  emailPort: AuthEmailPort,
  emailConfig: AuthEmailConfig,
  tokenHref: TokenHrefPolicy,
  expiresInSec: number,
  resetHandoff?: ResetHandoff,
) {
  return async ({
    user,
    url,
    token,
  }: {
    user: { id: string; email: string }
    url: string
    token: string
  }) => {
    const tokenLifetime = expiresInSec * 1000
    const callback = new URL(url)
    const redirectTo = callback.searchParams.get('callbackURL')
    // Returning silently preserves Better Auth's generic response without a redirect.
    if (!redirectTo) return
    callback.pathname = callback.pathname.slice(
      0,
      callback.pathname.lastIndexOf('/reset-password/'),
    )
    callback.search = ''
    const resetUrl = new URL(redirectTo, callback)
    resetUrl.searchParams.set('token', token)
    await sendAuthEmail(
      emailPort,
      { email: user.email, url: resetUrl.href, emailConfig, expiresInSec, ...tokenHref },
      'reset-password',
      RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC,
      resetHandoff &&
        ((to, deliver) => resetHandoff({ userId: user.id, to, token, tokenLifetime, deliver })),
    )
  }
}
