export function oidcMigrations(enabled: boolean, rateLimit = false) {
  return [
    '0005_better_auth.sql',
    '0006_better_auth_organization.sql',
    ...(rateLimit ? ['0010_rate_limit_audit.sql'] : []),
    '0014_better_auth_1_7_additive.sql',
    '0025_account_state.sql',
    ...(enabled
      ? ['0027_better_auth_oidc_provider.sql', '0028_better_auth_oidc_fresh_login.sql']
      : []),
    '0029_credential_generation.sql',
    '0032_session_credential_generation.sql',
  ]
}

export function cookies(response: { headers: { getSetCookie(): string[] } }) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ')
}

export async function pkceFields(verifier: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return { code_challenge: Buffer.from(hash).toString('base64url'), code_challenge_method: 'S256' }
}
