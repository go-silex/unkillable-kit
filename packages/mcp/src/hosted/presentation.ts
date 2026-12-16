import { resolveRequestDisplayPreferences } from '@kit/ui/display-preferences/request'
import { resolveVisualIdentity } from '@kit/ui/visual-identity'
import { consentIdentityStyle } from './consent-style'
import type { ConsentPresentation } from './env'

type ConsentBrand = NonNullable<ConsentPresentation['brand']>

export type ResolvedConsentPresentation = Omit<ConsentPresentation, 'brand' | 'visualIdentity'> & {
  readonly brand?: ConsentBrand & { readonly buttonInk?: 'black' | 'white' }
  readonly identityStyle?: string
}

const LEGACY_PATH = /^\/(?:[\w-]+(?:\.[\w-]+)*\/)*[\w-]+(?:\.[\w-]+)*$/
const IMAGE_EXTENSION = /\.(?:svg|png|jpe?g|webp|avif)$/i

function legacyImagePath(path: string | undefined, key: 'logoPath' | 'backdropPath') {
  if (path === undefined) return
  if (typeof path !== 'string' || !LEGACY_PATH.test(path) || !IMAGE_EXTENSION.test(path)) {
    throw new TypeError(`consentPresentation.brand.${key} must be a root-relative image path`)
  }
  return path
}

/** The identity resolver validates path segments; consent requires a same-origin image URL. */
function identityLogoPath(path: string | undefined) {
  if (path === undefined) return
  if (!path.startsWith('/') || !IMAGE_EXTENSION.test(path)) {
    throw new TypeError(
      'consentPresentation.visualIdentity.assets.logo must be a root-relative image path',
    )
  }
  return path
}

function snapshotBrand(brand: ConsentBrand): NonNullable<ResolvedConsentPresentation['brand']> {
  if (!brand || typeof brand !== 'object' || Array.isArray(brand)) {
    throw new TypeError('consentPresentation.brand must be an object')
  }
  const logoPath = legacyImagePath(brand.logoPath, 'logoPath')
  const backdropPath = legacyImagePath(brand.backdropPath, 'backdropPath')
  const { accentColor, serifHeading } = brand
  let buttonInk: 'black' | 'white' | undefined
  if (accentColor !== undefined) {
    if (typeof accentColor !== 'string' || !/^#[0-9a-f]{6}$/i.test(accentColor)) {
      throw new TypeError('consentPresentation.brand.accentColor must be a six-digit hex color')
    }
    const channel = (offset: number) => {
      const component = Number.parseInt(accentColor.slice(offset, offset + 2), 16) / 255
      return component <= 0.04045 ? component / 12.92 : ((component + 0.055) / 1.055) ** 2.4
    }
    const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
    // Pick the higher WCAG contrast of black and white (at least 4.58:1).
    buttonInk = luminance > Math.sqrt(1.05 * 0.05) - 0.05 ? 'black' : 'white'
  }
  if (serifHeading !== undefined && typeof serifHeading !== 'boolean') {
    throw new TypeError('consentPresentation.brand.serifHeading must be a boolean')
  }
  return {
    ...(logoPath ? { logoPath } : {}),
    ...(backdropPath ? { backdropPath } : {}),
    ...(accentColor ? { accentColor } : {}),
    ...(buttonInk ? { buttonInk } : {}),
    ...(serifHeading !== undefined ? { serifHeading } : {}),
  }
}

/** Copy caller-owned data once, so later mutations cannot change a consent page. */
export function snapshotPresentation(
  value?: ConsentPresentation,
): ResolvedConsentPresentation | undefined {
  if (!value) return undefined
  const identity =
    value.visualIdentity === undefined ? undefined : resolveVisualIdentity(value.visualIdentity)
  const legacyBrand = value.brand === undefined ? undefined : snapshotBrand(value.brand)
  const identityName =
    identity?.provenance.displayName === 'neutral' ? undefined : identity?.displayName
  const serviceName = value.serviceName ?? identityName
  const logoPath = legacyBrand?.logoPath ?? identityLogoPath(identity?.assets.logo)
  const brand = logoPath ? { ...legacyBrand, logoPath } : legacyBrand
  if (logoPath && (typeof serviceName !== 'string' || !serviceName.trim())) {
    throw new TypeError('consentPresentation.serviceName is required when a brand logo is set')
  }
  return {
    ...(value.locale !== undefined ? { locale: value.locale } : {}),
    ...(serviceName !== undefined ? { serviceName } : {}),
    ...(identity ? { identityStyle: consentIdentityStyle(identity) } : {}),
    ...(value.disclosures !== undefined
      ? { disclosures: value.disclosures.map(({ label, text }) => ({ label, text })) }
      : {}),
    ...(brand ? { brand } : {}),
  }
}

const CONSENT_LOCALES = ['en', 'fr'] as const

export function consentLocale(
  request: Request,
  locale: ConsentPresentation['locale'],
): 'en' | 'fr' {
  if (locale === 'auto') {
    return resolveRequestDisplayPreferences(request, {
      locales: CONSENT_LOCALES,
      defaultLocale: 'en',
    }).locale
  }
  return locale === 'fr' ? 'fr' : 'en'
}

type ConsentLabels = {
  title: string
  signedInAs: string
  noEmail: string
  client: string
  clientId: string
  destination: string
  customSchemeBefore: string
  customSchemeAfter: string
  loopbackWarning: string
  warningAdvice: string
  allow: string
  deny: string
}

export const CONSENT_LABELS: Record<'en' | 'fr', ConsentLabels> = {
  en: {
    title: 'Authorize MCP client',
    signedInAs: 'Signed in as',
    noEmail: '(no email)',
    client: 'Client',
    clientId: 'Client ID',
    destination: 'Sends you back to',
    customSchemeBefore: 'The code goes to an app on this device (',
    customSchemeAfter: '), not a website.',
    loopbackWarning: 'The code goes to a program on your own computer, not a website.',
    warningAdvice: 'Allow only if you started this client yourself.',
    allow: 'Allow',
    deny: 'Deny',
  },
  fr: {
    title: 'Autoriser le client MCP',
    signedInAs: 'Connecté en tant que',
    noEmail: '(aucune adresse e-mail)',
    client: 'Client',
    clientId: 'Identifiant du client',
    destination: 'Vous redirige vers',
    customSchemeBefore: 'Le code est envoyé à une application sur cet appareil (',
    customSchemeAfter: '), et non à un site web.',
    loopbackWarning:
      'Le code est envoyé à un programme sur votre ordinateur, et non à un site web.',
    warningAdvice: 'Autorisez uniquement si vous avez démarré ce client vous-même.',
    allow: 'Autoriser',
    deny: 'Refuser',
  },
}
