import { assertSafeTokenHref, type TokenHrefPolicy } from '../safe-token-href'
import { getTemplateCopy, templateValue } from './copy'
import { type EmailTemplateOptions, renderTransactionalEmail } from './presentation'

export function buildWelcomeSetPasswordEmailText(
  props: {
    to: string
    setPasswordUrl: string
    expiresHint?: string
    name?: string
  } & TokenHrefPolicy &
    EmailTemplateOptions,
) {
  const c = getTemplateCopy(props.locale)
  const product = templateValue(props.productName)
  const href = assertSafeTokenHref(props.setPasswordUrl, props)
  const name = templateValue(props.name ?? '').trim() || c.fallbackName
  const greeting = c.greeting(name)
  const intro = c.welcomeIntro(product)
  const expiry = c.expiresIn(templateValue(props.expiresHint ?? c.oneHour))
  return renderTransactionalEmail(props, {
    subject: c.welcomeSubject(product),
    before: [greeting, intro],
    action: { href, label: c.welcomeAction, text: c.linkLine(c.welcomeAction, href) },
    after: [expiry, c.ignoreWelcome],
  })
}
