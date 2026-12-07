import { buildWelcomeSetPasswordEmailText, type EmailPort } from '@kit/email'
import { emailTemplateOptions } from '../lib/email-config'

export async function sendWelcomeEmail(args: {
  port: EmailPort
  email: string
  token: string
  base: string
  allowedOrigins: readonly string[]
  nextPath?: string
  name?: string
}): Promise<void> {
  const base = args.base.replace(/\/$/, '')
  let setPasswordUrl = `${base}/reset-password?token=${encodeURIComponent(args.token)}`
  if (args.nextPath) setPasswordUrl += `&next=${encodeURIComponent(args.nextPath)}`
  const tmpl = buildWelcomeSetPasswordEmailText({
    ...(await emailTemplateOptions(args.email)),
    to: args.email,
    setPasswordUrl,
    ...(args.name !== undefined ? { name: args.name } : {}),
    allowedOrigins: args.allowedOrigins,
  })
  const sent = await args.port.send({
    to: tmpl.to,
    subject: tmpl.subject,
    text: tmpl.text,
    html: tmpl.html,
  })
  if (!sent.ok) throw new Error('email send returned not ok')
}
