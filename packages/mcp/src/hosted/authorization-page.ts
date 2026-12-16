import { CONSENT_STYLE, NEUTRAL_CONSENT_IDENTITY_STYLE } from './consent-style'
import { consentLocale, type ResolvedConsentPresentation } from './presentation'

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** `content` is Kit markup. Callers must escape all interpolated data. */
export function authorizationPage({
  title,
  locale,
  content,
  presentation,
  status = 200,
  cookie,
}: {
  title: string
  locale: 'en' | 'fr'
  content: string
  presentation?: ResolvedConsentPresentation | undefined
  status?: number
  cookie?: string
}): Response {
  const { serviceName, brand, identityStyle = NEUTRAL_CONSENT_IDENTITY_STYLE } = presentation ?? {}
  const nonce = crypto.randomUUID()
  const brandStyle = brand?.accentColor
    ? `\n:root { --accent: ${brand.accentColor}; --button-ink: ${brand.buttonInk}; }\n`
    : ''
  const logo = brand?.logoPath ? `<img class="logo" src="${brand.logoPath}" alt=""/>` : ''
  const backdrop = brand?.backdropPath
    ? `<img class="backdrop" src="${brand.backdropPath}" alt=""/>`
    : ''
  const classes = brand ? ` class="branded${brand.serifHeading ? ' serif' : ''}"` : ''
  const safeTitle = escapeHtml(title)
  const html = `<!doctype html>
<html lang="${locale}">
  <head>
    <meta charset="utf-8"/>
    <meta name="viewport" content="width=device-width, initial-scale=1"/>
    <title>${safeTitle}</title>
    <style nonce="${nonce}">${identityStyle}${CONSENT_STYLE}${brandStyle}</style>
  </head>
  <body>
    ${backdrop}
    <main${classes}>
      <header>
        ${logo}
        <h1>${safeTitle}</h1>
        ${serviceName ? `<p class="service">${escapeHtml(serviceName)}</p>` : ''}
      </header>
      ${content}
    </main>
  </body>
</html>`
  const images = logo || backdrop ? "; img-src 'self'" : ''
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'nonce-${nonce}'${images}`,
    'x-frame-options': 'DENY',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  if (cookie !== undefined) headers.set('set-cookie', cookie)
  return new Response(html, { status, headers })
}

const ERROR_PAGES = {
  invalidRequest: {
    status: 400,
    en: ['Invalid authorization request', 'This authorization request could not be accepted.'],
    fr: [
      'Demande d’autorisation invalide',
      'Cette demande d’autorisation n’a pas pu être acceptée.',
    ],
  },
  invalidConsent: {
    status: 400,
    en: ['Consent could not be verified', 'This submission did not match the authorization page.'],
    fr: ['Consentement non vérifié', 'Cet envoi ne correspond pas à la page d’autorisation.'],
  },
  expiredConsent: {
    status: 401,
    en: ['Consent expired', 'This authorization page has expired or is no longer available.'],
    fr: ['Consentement expiré', 'Cette page d’autorisation a expiré ou n’est plus disponible.'],
  },
} as const

const NEXT_STEP = {
  en: 'Return to your MCP client and start a new authorization request. Continue only if you started it yourself.',
  fr: 'Revenez à votre client MCP et lancez une nouvelle demande d’autorisation. Continuez uniquement si vous avez lancé la demande vous-même.',
} as const

/** Only explicitly HTML-capable callers get a document; wildcards keep the wire response. */
export function localAuthorizationPage(
  request: Request,
  reason: keyof typeof ERROR_PAGES,
  presentation: ResolvedConsentPresentation | undefined,
): Response | null {
  const acceptsHtml = request.headers
    .get('accept')
    ?.split(',')
    .some((range) => {
      const [type, ...parameters] = range.split(';').map((part) => part.trim().toLowerCase())
      return type === 'text/html' && !parameters.some((part) => /^q\s*=\s*0(?:\.0*)?$/.test(part))
    })
  if (!acceptsHtml) return null

  const locale = consentLocale(request, presentation?.locale)
  const error = ERROR_PAGES[reason]
  const [title, explanation] = error[locale]
  return authorizationPage({
    title,
    locale,
    status: error.status,
    presentation,
    content: `<div class="details">
        <p>${explanation}</p>
        <p>${NEXT_STEP[locale]}</p>
      </div>`,
  })
}
