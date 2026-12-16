import { assertSafeTokenHref, type TokenHrefPolicy } from '../safe-token-href'
import { getTemplateCopy, templateValue } from './copy'
import { type EmailTemplateOptions, renderTransactionalEmail } from './presentation'

export function buildMagicLinkEmailText(
  props: { to: string; magicUrl: string; expiresHint?: string } & TokenHrefPolicy &
    EmailTemplateOptions,
) {
  const c = getTemplateCopy(props.locale)
  const product = templateValue(props.productName)
  const href = assertSafeTokenHref(props.magicUrl, props)
  const intro = c.magicIntro(product)
  const expiry = c.expiresIn(templateValue(props.expiresHint ?? c.fiveMinutes))
  return renderTransactionalEmail(props, {
    subject: c.magicSubject(product),
    before: [intro],
    action: { href, label: c.magicAction, text: c.magicLink(href) },
    after: [expiry, c.ignoreRequest],
  })
}
