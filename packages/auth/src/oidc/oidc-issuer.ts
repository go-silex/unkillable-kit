import {
  type ClientAuth,
  ClientError,
  type CustomFetch,
  customFetch,
  discovery,
  enableNonRepudiationChecks,
} from 'openid-client'

export const ISSUER_TIMEOUT_S = 10

export function httpsUrl(name: string, value: string) {
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.username || url.password || /[?#]/.test(value)) {
    throw new Error(
      `@kit/auth: OIDC ${name} must be an https URL without credentials, query or fragment`,
    )
  }
  return url
}

/** The issuer's current metadata, refused unless it names exactly the configured issuer. */
export async function discoverIssuer(
  issuer: string,
  clientId: string,
  authentication: ClientAuth,
  fetch: CustomFetch | undefined,
) {
  const config = await discovery(new URL(issuer), clientId, undefined, authentication, {
    timeout: ISSUER_TIMEOUT_S,
    execute: [enableNonRepudiationChecks],
    ...(fetch ? { [customFetch]: fetch } : {}),
  })
  // The library exempts multitenant authorities and discovery document URLs from this check.
  if (config.serverMetadata().issuer !== issuer) {
    throw Object.assign(new ClientError('issuer mismatch'), { code: 'ISSUER_MISMATCH' })
  }
  return config
}
