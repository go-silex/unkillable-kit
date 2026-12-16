import { resolveVisualIdentity } from '@kit/ui/visual-identity'
import { describe, expect, it } from 'vitest'
import {
  buildAddressProofEmailText,
  buildInviteEmailText,
  buildMagicLinkEmailText,
  buildResetPasswordEmailText,
  buildWelcomeSetPasswordEmailText,
  createEmailPresentation,
  type EmailLocale,
  type EmailTemplateOptions,
} from './index'
import { copy, EmailTemplateLocaleError } from './templates/copy'

const href = 'https://example.com/action?token=abc&next=home'
const policy = { allowedOrigins: ['https://example.com'] }

function messages(
  locale: EmailLocale,
  value = 'Example',
  options: Pick<EmailTemplateOptions, 'presentation' | 'copy'> = {},
) {
  const common = { to: 'person@example.com', locale, productName: value, ...policy, ...options }
  return [
    buildInviteEmailText({
      ...common,
      orgName: value,
      inviterLabel: value,
      acceptUrl: href,
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    }),
    buildMagicLinkEmailText({ ...common, magicUrl: href, expiresHint: value }),
    buildResetPasswordEmailText({ ...common, resetUrl: href, expiresHint: value }),
    buildAddressProofEmailText({ ...common, proofUrl: href, expiresHint: value }),
    buildWelcomeSetPasswordEmailText({
      ...common,
      setPasswordUrl: href,
      name: value,
      expiresHint: value,
    }),
  ]
}

describe.each(['en', 'fr'] as const)('transactional templates: %s', (locale) => {
  it('renders each localized subject, text, and HTML with product and safe link', () => {
    const mails = messages(locale)
    const expected =
      locale === 'en'
        ? ['Invitation', 'Sign in', 'Reset your password', 'Confirm your email address', 'Welcome']
        : [
            'Invitation',
            'Connexion',
            'Réinitialiser votre mot de passe',
            'Confirmez votre adresse e-mail',
            'Bienvenue',
          ]
    mails.forEach((mail, index) => {
      expect(mail.subject).toContain(expected[index])
      expect(mail.subject).toContain('Example')
      expect(mail.text).toContain(href)
      expect(mail.html).toContain('href="https://example.com/action?token=abc&amp;next=home"')
      expect(mail.html).toContain('Example')
    })
  })

  it('escapes interpolations and flattens injected line breaks', () => {
    for (const mail of messages(locale, '<img src="x">\r\nBcc: attacker@example.com')) {
      expect(mail.subject).not.toMatch(/[\r\n]/)
      expect(mail.text).not.toContain('\r')
      expect(mail.text).not.toContain('\nBcc:')
      expect(mail.html).not.toContain('<img src="x">')
      expect(mail.html).toContain('&lt;img src=&quot;x&quot;&gt;')
    }
  })

  it('renders neutral and branded presentations without replacing localized product copy', () => {
    const identity = resolveVisualIdentity({
      document: {
        displayName: 'North Studio',
        tokens: { typography: { sans: ['Inter', 'sans-serif'] } },
        modes: {
          light: { colors: { primary: '#123456', 'primary-foreground': '#ffffff' } },
          dark: { colors: { primary: '#abcdef', 'primary-foreground': '#000000' } },
        },
      },
    })
    const presentation = createEmailPresentation(identity, {
      markUrl: 'https://example.test/mark.png?size=2&v=1',
      supportEmail: 'help@example.test',
      legalText: 'North & Partners',
    })
    const neutral = messages(locale, 'Example', { presentation: createEmailPresentation() })
    const neutralIdentity = messages(locale, 'Example', {
      presentation: createEmailPresentation(resolveVisualIdentity()),
    })
    const branded = messages(locale, 'Example', { presentation })

    neutral.forEach((mail, index) => {
      const brandedMail = branded[index]
      expect(mail.html).toMatch(new RegExp(`<html[^>]*lang="${locale}"`))
      expect(mail.html).toContain('Example')
      expect(mail.html).not.toContain('North Studio')
      expect(neutralIdentity[index].html).toContain('Example')
      expect(brandedMail.subject).toBe(mail.subject)
      expect(brandedMail.text).toContain('Example')
      expect(brandedMail.html).toMatch(new RegExp(`<html[^>]*lang="${locale}"`))
      expect(brandedMail.html).toContain('North Studio')
      expect(brandedMail.html).toContain('Example')
      expect(brandedMail.html).toContain('#123456')
      expect(brandedMail.html).not.toContain('#abcdef')
      expect(brandedMail.html).toContain('Inter')
      expect(brandedMail.html).toContain('src="https://example.test/mark.png?size=2&amp;v=1"')
      expect(brandedMail.html).toContain('alt=""')
      expect(brandedMail.html).toContain('mailto:help@example.test')
      expect(brandedMail.html).toContain('North &amp; Partners')
      expect(brandedMail.text).toContain('help@example.test')
      expect(brandedMail.text).toContain('North & Partners')
      expect(brandedMail.text).toContain(href)
      expect(brandedMail.html).toContain(
        'href="https://example.com/action?token=abc&amp;next=home"',
      )
    })
  })

  it('escapes presentation and override content without dropping security copy or links', () => {
    const presentation = createEmailPresentation(
      resolveVisualIdentity({ document: { displayName: 'North <Studio>' } }),
      { legalText: 'Terms <script>alert("x")</script> & Co', supportEmail: 'help@example.test' },
    )
    const mails = messages(locale, 'Example', {
      presentation,
      copy: { subject: 'Subject <tag>\r\nBcc: bad@example.test', action: 'Open <link> & continue' },
    })
    mails.forEach((mail, index) => {
      expect(mail.subject).toContain('Subject <tag>')
      expect(mail.subject).not.toMatch(/[\r\n]/)
      expect(mail.html).toContain('North &lt;Studio&gt;')
      expect(mail.html).toContain(
        'Terms &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co',
      )
      expect(mail.html).not.toContain('<script>')
      expect(mail.html).toContain('Open &lt;link&gt; &amp; continue')
      expect(mail.text).toContain('Open <link> & continue')
      expect(mail.text).toContain(href)
      expect(mail.html).toContain('href="https://example.com/action?token=abc&amp;next=home"')
      if (index === 0) {
        expect(mail.text).toContain(locale === 'fr' ? 'Expire le' : 'Expires')
      } else {
        expect(mail.text).toContain(copy[locale].expiresIn('Example'))
        expect(mail.text).toContain(
          index === 4 ? copy[locale].ignoreWelcome : copy[locale].ignoreRequest,
        )
      }
    })
  })

  it('rejects unsafe token links in every template', () => {
    const common = { to: 'person@example.com', locale, productName: 'Example', ...policy }
    const bad = 'javascript:alert(1)'
    const calls = [
      () =>
        buildInviteEmailText({
          ...common,
          orgName: 'Org',
          acceptUrl: bad,
          expiresAt: new Date('2030-01-01'),
        }),
      () => buildMagicLinkEmailText({ ...common, magicUrl: bad }),
      () => buildResetPasswordEmailText({ ...common, resetUrl: bad }),
      () => buildAddressProofEmailText({ ...common, proofUrl: bad }),
      () => buildWelcomeSetPasswordEmailText({ ...common, setPasswordUrl: bad }),
    ]
    for (const call of calls) expect(call).toThrow('EMAIL_TOKEN_HREF_INVALID')
  })

  it('localizes default expiration and unnamed greeting', () => {
    const common = { to: 'person@example.com', locale, productName: 'Example', ...policy }
    const magic = buildMagicLinkEmailText({ ...common, magicUrl: href })
    const welcome = buildWelcomeSetPasswordEmailText({ ...common, setPasswordUrl: href })
    const proof = buildAddressProofEmailText({ ...common, proofUrl: href })
    expect(proof.text).toContain(locale === 'fr' ? 'environ 1 heure' : 'about 1 hour')
    expect(magic.text).toContain(locale === 'fr' ? 'environ 5 minutes' : 'about 5 minutes')
    expect(welcome.text).toContain(locale === 'fr' ? 'environ 1 heure' : 'about 1 hour')
    expect(welcome.text).toContain(locale === 'fr' ? 'Bonjour' : 'Hi there')
  })
})

function assertCompleteCatalogs(
  catalogs: Record<'en' | 'fr', Record<string, string | ((...args: string[]) => string)>>,
) {
  const keys = Object.keys(catalogs.en).sort()
  expect(Object.keys(catalogs.fr).sort()).toEqual(keys)
  for (const key of keys) {
    expect(typeof catalogs.fr[key]).toBe(typeof catalogs.en[key])
    for (const locale of ['en', 'fr'] as const) {
      const value = catalogs[locale][key]
      expect(['string', 'function']).toContain(typeof value)
      const text = typeof value === 'function' ? value('example', 'example') : value
      expect(typeof text).toBe('string')
      expect(text.trim().length).toBeGreaterThan(0)
    }
  }
}

describe('locale catalog contract', () => {
  it('has matching keys and nonempty strings and function results', () => {
    assertCompleteCatalogs(copy)
  })

  it('detects missing keys and empty values in either catalog', () => {
    for (const locale of ['en', 'fr'] as const) {
      const missing = { ...copy[locale] } as Record<
        string,
        string | ((...args: string[]) => string)
      >
      delete missing.accept
      expect(() => assertCompleteCatalogs({ ...copy, [locale]: missing })).toThrow()
      expect(() =>
        assertCompleteCatalogs({ ...copy, [locale]: { ...copy[locale], accept: '  ' } }),
      ).toThrow()
      expect(() =>
        assertCompleteCatalogs({ ...copy, [locale]: { ...copy[locale], inviteSubject: () => '' } }),
      ).toThrow()
    }
  })
})

it('rejects invalid runtime locales with a named error in every template', () => {
  for (const locale of ['de', '__proto__', '', undefined] as unknown as EmailLocale[]) {
    const common = { to: 'person@example.com', locale, productName: 'Example', ...policy }
    const calls = [
      () =>
        buildInviteEmailText({
          ...common,
          orgName: 'Org',
          acceptUrl: href,
          expiresAt: new Date('2030-01-01'),
        }),
      () => buildMagicLinkEmailText({ ...common, magicUrl: href }),
      () => buildResetPasswordEmailText({ ...common, resetUrl: href }),
      () => buildAddressProofEmailText({ ...common, proofUrl: href }),
      () => buildWelcomeSetPasswordEmailText({ ...common, setPasswordUrl: href }),
    ]
    for (const call of calls) {
      expect(call).toThrow(EmailTemplateLocaleError)
      expect(call).toThrow('EMAIL_LOCALE_INVALID')
    }
  }
})

it('uses French spacing for each complete link line', () => {
  const lines = [
    'Accepter l’invitation',
    'Lien de connexion',
    'Lien de réinitialisation',
    'Lien de confirmation',
    'Créer votre mot de passe',
  ]
  messages('fr').forEach((mail, index) => {
    expect(mail.text.split('\n')).toContain(`${lines[index]} : ${href}`)
  })
})
