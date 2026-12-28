import { assertSafeTokenHref, type TokenHrefPolicy } from '../safe-token-href'
import { getTemplateCopy, templateValue } from './copy'
import { type EmailTemplateOptions, renderTransactionalEmail } from './presentation'

export function buildInviteEmailText(
  props: {
    to: string
    orgName: string
    acceptUrl: string
    expiresAt: Date
    inviterLabel?: string
  } & TokenHrefPolicy &
    EmailTemplateOptions,
) {
  const c = getTemplateCopy(props.locale)
  const product = templateValue(props.productName)
  const org = templateValue(props.orgName)
  const inviter = props.inviterLabel ? templateValue(props.inviterLabel) : ''
  const href = assertSafeTokenHref(props.acceptUrl, props)
  const exp = props.expiresAt.toISOString()
  const intro = c.inviteIntro(org, product)
  const by = inviter ? c.invitedBy(inviter) : ''
  const expiry = c.expires(exp)
  return renderTransactionalEmail(props, {
    subject: c.inviteSubject(org, product),
    before: by ? [intro, by] : [intro],
    action: { href, label: c.accept, text: c.linkLine(c.accept, href) },
    after: [expiry],
  })
}
