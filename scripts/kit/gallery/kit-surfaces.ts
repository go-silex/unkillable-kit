import { existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildAddressProofEmailText,
  buildInviteEmailText,
  buildMagicLinkEmailText,
  buildResetPasswordEmailText,
  buildWelcomeSetPasswordEmailText,
  createEmailPresentation,
  type EmailPresentation,
} from '../../../packages/email/src/index.ts'
import {
  resolveVisualIdentity,
  type VisualIdentityInput,
  type VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity/index.ts'
import { buildSpecimen } from '../skin/build-specimen.ts'
import { readManifest } from '../skin/local-skin.ts'
import { installedSkinManifest } from '../skin/skin-state.ts'
import type { PreviewRender, PreviewSelection, PreviewSurface } from './contract.ts'

// The hosted MCP sources type-check in their workspace, with Worker binding types the root
// program does not carry; load the page renderers by path and name the parts used here.
type ConsentPresentation = { locale: 'en' | 'fr'; visualIdentity?: VisualIdentityInput }
type Presentation = { readonly __resolved: unique symbol }
const hosted = (file: string) =>
  new URL(`../../../packages/mcp/src/hosted/${file}`, import.meta.url)
const {
  consentResponse,
}: {
  consentResponse(options: {
    clientName: string
    clientId: string
    redirectUri: string
    email: string
    csrf: string
    cookie: string
    locale: 'en' | 'fr'
    presentation?: Presentation
  }): Response
} = await import(/* @vite-ignore */ hosted('consent.ts').href)
const {
  localAuthorizationPage,
}: {
  localAuthorizationPage(
    request: Request,
    reason: 'invalidRequest' | 'invalidConsent' | 'expiredConsent',
    presentation: Presentation | undefined,
  ): Response | null
} = await import(/* @vite-ignore */ hosted('authorization-page.ts').href)
const {
  snapshotPresentation,
}: {
  snapshotPresentation(value: ConsentPresentation): Presentation
} = await import(/* @vite-ignore */ hosted('presentation.ts').href)

/** Synthetic Product identity with one named Visual Context. No real brand, asset or origin. */
export const SYNTHETIC_IDENTITY: VisualIdentityLayer = {
  displayName: 'Northstar',
  modes: {
    light: { colors: { primary: '#1d4ed8', 'primary-foreground': '#ffffff', accent: '#e0ecff' } },
    dark: { colors: { primary: '#93b4ff', 'primary-foreground': '#0b1f44', accent: '#1e2f57' } },
  },
  contexts: {
    handout: {
      tokens: { radii: { base: 0.25 } },
      modes: {
        light: {
          colors: { primary: '#7c2d12', 'primary-foreground': '#ffffff', accent: '#ffedd5' },
        },
        dark: {
          colors: { primary: '#fdba74', 'primary-foreground': '#431407', accent: '#431407' },
        },
      },
    },
  },
}

const contexts = [
  { id: 'neutral', label: 'Kit neutral' },
  { id: 'product', label: 'Synthetic Product' },
  { id: 'handout', label: 'Synthetic Product · handout' },
] as const

function identityFor(context: string) {
  if (context === 'neutral') return resolveVisualIdentity()
  return resolveVisualIdentity({
    document: SYNTHETIC_IDENTITY,
    ...(context === 'handout' ? { context } : {}),
  })
}

function consentPresentation({ locale, context }: PreviewSelection) {
  if (context === 'neutral') return snapshotPresentation({ locale })
  return snapshotPresentation({
    locale,
    visualIdentity: {
      document: SYNTHETIC_IDENTITY,
      ...(context === 'handout' ? { context } : {}),
    },
  })
}

// Reserved `.test` names (RFC 2606): a followed link cannot reach a real host.
const APP_ORIGIN = 'https://app.example.test'
const tokenPolicy = { allowedOrigins: [APP_ORIGIN] }
const MCP_SOURCE = 'packages/mcp/src/hosted'

function consent(id: string, title: string, redirectUri: string): PreviewSurface {
  return {
    id,
    group: 'MCP consent',
    title,
    source: `${MCP_SOURCE}/consent.ts`,
    contexts,
    note: 'The page follows the system appearance; the gallery sets it on the frame.',
    async render(selection) {
      const response = consentResponse({
        clientName: 'Synthetic MCP client',
        clientId: 'client_synthetic_01',
        redirectUri,
        email: 'ada@example.test',
        csrf: 'synthetic-csrf',
        cookie: 'synthetic=preview',
        locale: selection.locale,
        presentation: consentPresentation(selection),
      })
      return { html: await response.text(), identity: identityFor(selection.context) }
    },
  }
}

const localErrors = [
  ['invalidRequest', 'Invalid request (400)'],
  ['invalidConsent', 'Consent not verified (400)'],
  ['expiredConsent', 'Consent expired (401)'],
] as const

function localError([reason, title]: (typeof localErrors)[number]): PreviewSurface {
  return {
    id: `local-error-${reason}`,
    group: 'MCP local errors',
    title,
    source: `${MCP_SOURCE}/authorization-page.ts`,
    contexts,
    note: 'Shown only to callers that accept HTML; machine clients keep the wire response.',
    async render(selection) {
      const request = new Request(`${APP_ORIGIN}/authorize`, { headers: { accept: 'text/html' } })
      const response = localAuthorizationPage(request, reason, consentPresentation(selection))
      if (!response) throw new Error(`${reason}: expected an HTML page`)
      return { html: await response.text(), identity: identityFor(selection.context) }
    },
  }
}

type EmailBuild = (
  options: {
    to: string
    locale: PreviewSelection['locale']
    productName: string
    presentation: EmailPresentation
  } & typeof tokenPolicy,
) => { subject: string; text: string; html: string }

const emails: readonly [string, string, string, EmailBuild][] = [
  [
    'magic-link',
    'Magic link',
    'magic-link.ts',
    (o) => buildMagicLinkEmailText({ ...o, magicUrl: `${APP_ORIGIN}/sign-in?token=synthetic` }),
  ],
  [
    'invite',
    'Organization invitation',
    'invite.ts',
    (o) =>
      buildInviteEmailText({
        ...o,
        orgName: 'Synthetic Organization',
        acceptUrl: `${APP_ORIGIN}/invite?token=synthetic`,
        expiresAt: new Date('2030-01-15T09:00:00Z'),
        inviterLabel: 'Ada Example',
      }),
  ],
  [
    'reset-password',
    'Password reset',
    'reset-password.ts',
    (o) => buildResetPasswordEmailText({ ...o, resetUrl: `${APP_ORIGIN}/reset?token=synthetic` }),
  ],
  [
    'welcome-set-password',
    'Welcome and set password',
    'welcome-set-password.ts',
    (o) =>
      buildWelcomeSetPasswordEmailText({
        ...o,
        setPasswordUrl: `${APP_ORIGIN}/welcome?token=synthetic`,
        name: 'Ada',
      }),
  ],
  [
    'address-proof',
    'Login address proof',
    'address-proof.ts',
    (o) => buildAddressProofEmailText({ ...o, proofUrl: `${APP_ORIGIN}/proof?token=synthetic` }),
  ],
]

function email([id, title, file, build]: (typeof emails)[number]): PreviewSurface {
  return {
    id: `email-${id}`,
    group: 'Transactional email',
    title,
    source: `packages/email/src/templates/${file}`,
    modes: ['light'],
    contexts,
    note: 'Email uses the light roles of the identity. Nothing is sent.',
    render({ locale, context }): PreviewRender {
      const identity = identityFor(context)
      const presentation = createEmailPresentation(identity, {
        ...(context === 'neutral' ? {} : { supportEmail: 'support@example.test' }),
      })
      const message = build({
        to: 'ada@example.test',
        locale,
        productName: 'Synthetic Product',
        presentation,
        ...tokenPolicy,
      })
      return {
        html: message.html,
        text: `Subject: ${message.subject}\n\n${message.text}`,
        identity,
      }
    },
  }
}

/** The `guidance.md` of the active local copy, if it carries one, relative to the checkout. */
function skinRationale(root: string, manifest: string) {
  const active = installedSkinManifest(join(root, manifest))
  if (!active) return []
  const file = join(dirname(active), String(readManifest(active).directory), 'guidance.md')
  return existsSync(file) ? [relative(root, file)] : []
}

/** The Skin specimen, from the active local copy that `manifest` (relative to `root`) selects. */
export function skinSpecimen(
  root: string,
  manifest: string,
  overrides?: VisualIdentityLayer,
): PreviewSurface {
  return {
    id: 'skin-specimen',
    group: 'Skin',
    title: 'Synthetic Skin specimen',
    source: 'scripts/kit/skin/build-specimen.ts',
    contexts: [
      { id: 'neutral', label: 'Kit neutral' },
      { id: 'workspace', label: 'Synthetic Skin · workspace' },
      { id: 'handout', label: 'Synthetic Skin · handout' },
    ],
    note: 'English only. The Skin leaves some slots to their neutral implementation.',
    render({ context }): PreviewRender {
      if (context === 'neutral') return buildSpecimen(undefined, 'workspace')
      const { html, identity, bindings, gaps } = buildSpecimen(
        join(root, manifest),
        context,
        overrides,
      )
      return { html, identity, bindings, gaps, rationale: skinRationale(root, manifest) }
    },
  }
}

const checkout = fileURLToPath(new URL('../../..', import.meta.url))

/** Kit Package surfaces: always present, whatever Apps the checkout carries. */
export const kitSurfaces: readonly PreviewSurface[] = [
  consent('consent', 'Consent', 'https://client.example.test/callback'),
  consent('consent-loopback', 'Consent with a loopback redirect', 'http://127.0.0.1:8976/callback'),
  ...localErrors.map(localError),
  ...emails.map(email),
  skinSpecimen(checkout, 'scripts/kit/skin/fixture/skin.json'),
]
