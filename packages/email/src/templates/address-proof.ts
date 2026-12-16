import { assertSafeTokenHref, type TokenHrefPolicy } from '../safe-token-href'
import { getTemplateCopy, templateValue } from './copy'
import { type EmailTemplateOptions, renderTransactionalEmail } from './presentation'

/** Login address proof (ADR-0031 D4): the link opens an App page that confirms with a POST. */
export function buildAddressProofEmailText(
  props: { to: string; proofUrl: string; expiresHint?: string } & TokenHrefPolicy &
    EmailTemplateOptions,
) {
  const c = getTemplateCopy(props.locale)
  const product = templateValue(props.productName)
  const href = assertSafeTokenHref(props.proofUrl, props)
  const intro = c.proofIntro(product)
  const expiry = c.expiresIn(templateValue(props.expiresHint ?? c.oneHour))
  return renderTransactionalEmail(props, {
    subject: c.proofSubject(product),
    before: [intro],
    action: { href, label: c.proofAction, text: c.proofLink(href) },
    after: [expiry, c.ignoreRequest],
  })
}
