import { assertSafeTokenHref, type TokenHrefPolicy } from '../safe-token-href'
import { getTemplateCopy, templateValue } from './copy'
import { type EmailTemplateOptions, renderTransactionalEmail } from './presentation'

export function buildResetPasswordEmailText(
  props: { to: string; resetUrl: string; expiresHint?: string } & TokenHrefPolicy &
    EmailTemplateOptions,
) {
  const c = getTemplateCopy(props.locale)
  const product = templateValue(props.productName)
  const href = assertSafeTokenHref(props.resetUrl, props)
  const intro = c.resetIntro(product)
  const expiry = c.expiresIn(templateValue(props.expiresHint ?? c.oneHour))
  return renderTransactionalEmail(props, {
    subject: c.resetSubject(product),
    before: [intro],
    action: { href, label: c.resetAction, text: c.resetLink(href) },
    after: [expiry, c.ignoreRequest],
  })
}
