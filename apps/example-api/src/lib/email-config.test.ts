import { createEmailPresentation } from '@kit/email'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { emailConfig, emailTemplateOptions } from './email-config'

describe('email template locale', () => {
  it('shares the configured presentation with app-sent templates', async () => {
    const presentation = createEmailPresentation(undefined, { supportEmail: 'help@example.test' })
    const previous = emailConfig.presentation
    emailConfig.presentation = presentation
    onTestFinished(() => {
      if (previous === undefined) delete emailConfig.presentation
      else emailConfig.presentation = previous
    })
    expect(await emailTemplateOptions('recipient@kit.local')).toEqual({
      productName: 'Kit Kit',
      locale: 'fr',
      presentation,
    })
  })

  it.each(['de', 'FR', 'fr-FR', '__proto__', '', null, undefined])(
    'uses the default fallback for unsupported recipient locale %s',
    async (preference) => {
      const locale = vi.spyOn(emailConfig, 'resolveRecipientLocale').mockReturnValue(preference)
      onTestFinished(() => locale.mockRestore())
      expect(await emailTemplateOptions('recipient@kit.local')).toEqual({
        productName: 'Kit Kit',
        locale: 'fr',
      })
    },
  )

  it('uses the configured fallback for invalid preferences', async () => {
    const fallback = emailConfig.fallbackLocale
    emailConfig.fallbackLocale = 'en'
    const locale = vi.spyOn(emailConfig, 'resolveRecipientLocale').mockReturnValue('__proto__')
    onTestFinished(() => {
      emailConfig.fallbackLocale = fallback
      locale.mockRestore()
    })
    expect(await emailTemplateOptions('recipient@kit.local')).toEqual({
      productName: 'Kit Kit',
      locale: 'en',
    })
  })
})
