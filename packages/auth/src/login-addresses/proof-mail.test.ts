import { createEmailPresentation, type EmailPort } from '@kit/email'
import { describe, expect, it, vi } from 'vitest'
import { sendAddressProofMail } from './proof-mail'

const url = 'https://app.example.test/confirm?token=proof'
const email = 'recipient@example.test'
const emailConfig = {
  productName: 'Example',
  fallbackLocale: 'en' as const,
  resolveRecipientLocale: () => undefined,
}
const input = { email, url, emailConfig, allowedOrigins: ['https://app.example.test'] }
const content = { subject: 'Confirm', text: 'Proof text', html: '<p>Proof</p>' }
const presentation = createEmailPresentation(undefined, { supportEmail: 'help@example.test' })

function recordingPort() {
  const send = vi.fn(async (_message: Parameters<EmailPort['send']>[0]) => ({
    ok: true,
    transport: 'test',
  }))
  return { send }
}

describe('address proof mail', () => {
  it('sends the default Kit template once to the recipient with its proof purpose and link', async () => {
    const port = recordingPort()
    await sendAddressProofMail(port, input)
    expect(port.send).toHaveBeenCalledOnce()
    expect(port.send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: email,
        purpose: 'address-proof',
        subject: expect.stringContaining('Confirm your email address'),
        text: expect.stringContaining(url),
      }),
    )
  })

  it('uses the configured presentation in the default proof template', async () => {
    const port = recordingPort()
    await sendAddressProofMail(port, { ...input, emailConfig: { ...emailConfig, presentation } })
    expect(port.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: email,
        purpose: 'address-proof',
        text: expect.stringContaining('help@example.test'),
        html: expect.stringContaining('help@example.test'),
      }),
    )
    expect(port.send.mock.calls[0]?.[0].text).toContain(url)
    expect(port.send.mock.calls[0]?.[0].html).toContain(url)
  })

  it('calls the dedicated renderer with the exact proof input and sends its result', async () => {
    const port = recordingPort()
    const render = vi.fn(async () => content)
    await sendAddressProofMail(port, {
      ...input,
      emailConfig: { ...emailConfig, presentation },
      render,
    })
    expect(render).toHaveBeenCalledExactlyOnceWith({
      kind: 'address-proof',
      to: email,
      url,
      locale: 'en',
      productName: 'Example',
      expiresInSec: 3600,
    })
    expect(port.send).toHaveBeenCalledExactlyOnceWith({
      to: email,
      ...content,
      purpose: 'address-proof',
    })
  })

  it.each([false, true])(
    'never calls the auth renderer (dedicated renderer: %s)',
    async (dedicated) => {
      const port = recordingPort()
      const authRender = vi.fn(() => content)
      const render = vi.fn(() => content)
      await sendAddressProofMail(port, {
        ...input,
        emailConfig: { ...emailConfig, render: authRender },
        ...(dedicated ? { render } : {}),
      })
      expect(authRender).not.toHaveBeenCalled()
      expect(render).toHaveBeenCalledTimes(dedicated ? 1 : 0)
      expect(port.send).toHaveBeenCalledOnce()
    },
  )

  it.each(['javascript:alert(1)', 'https://other.example.test/confirm?token=proof'])(
    'rejects unsafe URL %s before either renderer or send',
    async (unsafeUrl) => {
      const port = recordingPort()
      const render = vi.fn(() => content)
      const authRender = vi.fn(() => content)
      for (const dedicated of [false, true]) {
        await expect(
          sendAddressProofMail(port, {
            ...input,
            url: unsafeUrl,
            emailConfig: { ...emailConfig, render: authRender },
            ...(dedicated ? { render } : {}),
          }),
        ).rejects.toThrow('EMAIL_TOKEN_HREF_INVALID')
      }
      expect(render).not.toHaveBeenCalled()
      expect(authRender).not.toHaveBeenCalled()
      expect(port.send).not.toHaveBeenCalled()
    },
  )

  it('masks renderer errors without sending or retaining a cause', async () => {
    const port = recordingPort()
    const sending = sendAddressProofMail(port, {
      ...input,
      render: () => {
        throw new Error(url)
      },
    })
    await expect(sending).rejects.toHaveProperty('message', 'AUTH_EMAIL_RENDER_FAILED')
    await expect(sending).rejects.not.toHaveProperty('cause')
    expect(port.send).not.toHaveBeenCalled()
  })

  it('throws when the port returns ok false', async () => {
    const send = vi.fn(async () => ({ ok: false, transport: 'test' }))
    await expect(sendAddressProofMail({ send }, input)).rejects.toThrow(
      'email send returned not ok',
    )
    expect(send).toHaveBeenCalledOnce()
  })

  it('resolves locale for each recipient and uses the configured fallback', async () => {
    const port = recordingPort()
    const resolveRecipientLocale = vi.fn((to: string) =>
      to === 'fr@example.test' ? 'fr' : undefined,
    )
    const config = { ...emailConfig, resolveRecipientLocale }
    await sendAddressProofMail(port, { ...input, email: 'fr@example.test', emailConfig: config })
    await sendAddressProofMail(port, { ...input, email: 'en@example.test', emailConfig: config })
    expect(resolveRecipientLocale.mock.calls).toEqual([['fr@example.test'], ['en@example.test']])
    expect(port.send.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        to: 'fr@example.test',
        subject: expect.stringContaining('Confirmez votre adresse e-mail'),
      }),
    )
    expect(port.send.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        to: 'en@example.test',
        subject: expect.stringContaining('Confirm your email address'),
      }),
    )
  })
})
