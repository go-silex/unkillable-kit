# @kit/email

Email ports and message templates; it does not own product-specific message content.

## Entry points

- `@kit/email`: Worker-safe email ports and templates.
- `@kit/email/server`: server-side SMTP and logging transport helpers.

## Composition

- Kit dependencies: `@kit/core`, `@kit/ui/visual-identity` (data-only entry point).
- Known consumers: `packages/auth`, `apps/example-api`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0004-email-transport-cf-default.md).

## Transactional templates

`buildAddressProofEmailText`, `buildInviteEmailText`, `buildMagicLinkEmailText`,
`buildResetPasswordEmailText` and `buildWelcomeSetPasswordEmailText` require an
explicit `locale` (`'fr'` or `'en'`) and `productName`. The caller chooses the
recipient's locale and supplies the product's display name; there is no implicit
locale or product branding.
`EmailLocale` and `EmailTemplateOptions` are exported for callers.

Each builder returns `{ to, subject, text, html }`. Interpolated values are
flattened to prevent line-break injection and escaped in HTML. Token links
still require `allowedOrigins` (and optionally `allowLoopbackHttp` for local
development); HTML escaping does not replace origin validation. `expiresHint`,
when supplied, is caller-provided copy and should match the selected locale.
The demo template is not transactional and retains its separate API.

The HTML uses the neutral Visual Identity by default. To brand the built-in
templates, call `createEmailPresentation` once with a resolved Visual Identity
and pass the resulting `presentation` to each builder. Use the same `presentation`
on `AuthEmailConfig` for the magic link, reset and address proof defaults. Apps pass
it explicitly to invitation and welcome builders. Full custom auth renderers
still return their own subject, text and HTML unchanged.

```ts
import { createEmailPresentation } from '@kit/email'
import { resolveVisualIdentity } from '@kit/ui/visual-identity'

const identity = resolveVisualIdentity({ overrides: { displayName: 'Northstar' } })
const presentation = createEmailPresentation(identity, {
  markUrl: 'https://assets.example.test/northstar.png',
  supportEmail: 'support@example.test',
  legalText: 'Northstar · 12 Example Avenue',
})
```

The HTML uses light-mode colors, the type stack and an always-visible display
name. Without a branded identity name, the header and footer use `productName`.
The Product maps its mark to a public HTTPS image URL; local identity paths are
not loaded or emitted, and images are never required to read or act on the message.
Omit `markUrl`, `supportEmail` or `legalText` when unavailable. Select localized
legal text in the caller if needed. The footer includes supplied support and legal
details in both HTML and plain text.

For a targeted change, pass `copy: { subject, action }` to a builder with either
or both strings in the selected locale. An action replaces the HTML label and
plain-text link label, not the action URL. Default intro, expiry, and safety
wording still come from the locale catalog. Do not put token URLs in the subject.

## Send purpose

`EmailPort.send` accepts an optional `purpose` (`'address-proof'` or `'recovery'`). Only a Kit
operation sets it, on its own mail ([ADR-0031](../../docs/kit/architecture/adr/0031-verified-login-addresses.md)
D8); every ordinary send omits it. Transports never read it: the recipient allowlist, From pin,
staging prefix and staging allowlist apply to tagged mail exactly as to any other. An App port
may apply a distinct recipient policy to a purpose above the transport, never instead of it.

## Development

- Where to add: `src/templates/` for templates; `src/ports.ts` for transports.
- Test: `bun run --filter @kit/email test`
- Typecheck: `bun run --filter @kit/email typecheck`
