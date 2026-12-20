# @kit/email

Email ports and transactional templates. It does not own product message content. Exports: `@kit/email`, `@kit/email/server`.

`buildAddressProofEmailText`, `buildInviteEmailText`, `buildMagicLinkEmailText`, `buildResetPasswordEmailText` and `buildWelcomeSetPasswordEmailText` require `locale` (`'fr'` or `'en'`) and `productName`. There is no implicit locale or branding. Each returns `{ to, subject, text, html }`. Interpolated values are flattened and HTML-escaped. Token links still require `allowedOrigins` (and optionally `allowLoopbackHttp`); escaping does not replace origin validation. Do not put token URLs in the subject. `expiresHint` is caller copy and should match the locale. The demo template is not transactional.

HTML uses the neutral Visual Identity unless the caller passes `presentation` from `createEmailPresentation`. The mark must be a public HTTPS image URL without credentials; local identity paths are not loaded. Images are never required to read or act on the message. `copy: { subject, action }` replaces those strings only; intro, expiry and safety wording stay in the locale catalog.

`EmailPort.send` accepts optional `purpose` (`'address-proof'` or `'recovery'`). Only a Kit operation sets it ([ADR-0031](../../docs/kit/architecture/adr/0031-verified-login-addresses.md) D8). Transports never read it. An App port may add a recipient policy above the transport, never instead of it.
