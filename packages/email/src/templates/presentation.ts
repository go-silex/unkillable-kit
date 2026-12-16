import { type ResolvedVisualIdentity, resolveVisualIdentity } from '@kit/ui/visual-identity'
import { escapeHtml } from '../escape-html'
import { type EmailLocale, getTemplateCopy, templateValue } from './copy'

export type EmailTemplateOptions = {
  locale: EmailLocale
  productName: string
  presentation?: EmailPresentation
  copy?: { subject?: string; action?: string }
}

type EmailDetails = {
  /** Public HTTPS URL mapped by the Product; never a local asset path or a token link. */
  markUrl?: string
  supportEmail?: string
  legalText?: string
}

export type EmailPresentation = Readonly<{
  displayName?: string
  markUrl?: string
  support?: { address: string; href: string }
  legalText?: string
  font: string
  background: string
  foreground: string
  card: string
  cardForeground: string
  action: string
  actionForeground: string
  border: string
}>

function emailColor(color: string): string {
  if (color.startsWith('#')) return color
  // The selected neutral light roles are achromatic OKLCH. Convert to opaque sRGB for email.
  const lightness = /^oklch\(([\d.]+) 0 0\)$/.exec(color)?.[1]
  if (lightness === undefined) throw new Error('Unsupported email color')
  const linear = Number(lightness) ** 3
  const srgb = linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055
  const channel = Math.round(srgb * 255)
    .toString(16)
    .padStart(2, '0')
  return `#${channel.repeat(3)}`
}

function publicMark(value: string | undefined) {
  if (value === undefined) return
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Email mark must use an absolute HTTPS URL without credentials')
  }
  return url.href
}

function supportLink(value: string | undefined) {
  if (value === undefined) return
  const mailbox = /^([a-z0-9.!#$%&'*+/=?^_`{|}~-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(value)
  if (!mailbox || mailbox[0] !== value) throw new Error('Email support must be a single address')
  return { address: value, href: `mailto:${encodeURIComponent(mailbox[1]!)}@${mailbox[2]}` }
}

/** Project resolved Visual Identity once at Product composition. No assets are loaded here. */
export function createEmailPresentation(
  identity: ResolvedVisualIdentity = resolveVisualIdentity(),
  details: EmailDetails = {},
): EmailPresentation {
  const colors = identity.modes.light.colors
  const fonts = identity.tokens.typography.sans.map((family) =>
    family.includes(' ') ? `"${family}"` : family,
  )
  return {
    displayName: identity.provenance.displayName === 'neutral' ? undefined : identity.displayName,
    markUrl: publicMark(details.markUrl),
    support: supportLink(details.supportEmail),
    legalText: details.legalText && templateValue(details.legalText),
    font: `${fonts.join(', ')}, Arial, sans-serif`,
    background: emailColor(colors.background),
    foreground: emailColor(colors.foreground),
    card: emailColor(colors.card),
    cardForeground: emailColor(colors['card-foreground']),
    action: emailColor(colors.primary),
    actionForeground: emailColor(colors['primary-foreground']),
    border: emailColor(colors.border),
  }
}

const neutralPresentation = createEmailPresentation()

type MessageCopy = {
  subject: string
  before: readonly string[]
  action: { href: string; label: string; text: string }
  after: readonly string[]
}

const paragraph = (line: string) => `<p style="margin:0 0 16px">${escapeHtml(line)}</p>`

export function renderTransactionalEmail(
  props: EmailTemplateOptions & { to: string },
  { subject, before, action, after }: MessageCopy,
) {
  const p = props.presentation ?? neutralPresentation
  const name = p.displayName ?? templateValue(props.productName)
  const safeName = escapeHtml(name)
  const copy = getTemplateCopy(props.locale)
  const subjectOverride = props.copy?.subject && templateValue(props.copy.subject).trim()
  const actionOverride = props.copy?.action && templateValue(props.copy.action).trim()
  const actionText = actionOverride ? copy.linkLine(actionOverride, action.href) : action.text
  const supportText = p.support ? copy.linkLine(copy.support, p.support.address) : undefined
  const footer = [supportText, p.legalText].filter(Boolean).join('\n')
  const mark = p.markUrl
    ? `<img src="${escapeHtml(p.markUrl)}" width="40" height="40" alt="" style="display:block;margin:0 0 12px;border:0">`
    : ''
  const support = p.support
    ? `<p style="margin:8px 0 0"><a href="${escapeHtml(p.support.href)}" style="color:inherit;text-decoration:underline">${escapeHtml(supportText!)}</a></p>`
    : ''
  const legal = p.legalText ? `<p style="margin:8px 0 0">${escapeHtml(p.legalText)}</p>` : ''
  const actionHtml = `<p style="margin:20px 0"><a href="${escapeHtml(action.href)}" style="display:inline-block;padding:10px 16px;background-color:${p.action};color:${p.actionForeground};font-weight:bold;text-decoration:underline">${escapeHtml(actionOverride || action.label)}</a></p>`
  const text = [...before, actionText, ...after].join('\n')
  return {
    to: props.to,
    subject: subjectOverride || subject,
    text: footer ? `${text}\n\n${footer}` : text,
    html: `<!doctype html>
<html lang="${props.locale}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subjectOverride || subject)}</title></head>
<body style="margin:0;background-color:${p.background};color:${p.foreground}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" style="padding:16px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;border:1px solid ${p.border};background-color:${p.card};color:${p.cardForeground};font:16px/1.5 ${escapeHtml(p.font)};overflow-wrap:anywhere">
<tr><td style="padding:24px;border-bottom:1px solid ${p.border}">${mark}<strong style="font-size:20px">${safeName}</strong></td></tr>
<tr><td style="padding:24px 24px 8px">${before.map(paragraph).join('')}${actionHtml}${after.map(paragraph).join('')}</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid ${p.border};font-size:14px">${safeName}${support}${legal}</td></tr>
</table>
</td></tr></table>
</body></html>`,
  }
}
