/**
 * Identity port for hosted MCP OAuth authorize.
 * Resolves the human. NEVER mints MCP access tokens (ADR-0015).
 */

export type McpIdentity = {
  userId: string
  email?: string
}

/** The identity hosted registration receives for one admitted MCP request. */
export type HostedMcpIdentity = McpIdentity & {
  /**
   * Present only when an Organization-bound `sk_` key authenticated the request on the key route
   * (`apiKeyBearer`, ADR-0015 D1): `userId` is the key's subject and `organizationId` its
   * binding. Authority stays with `dispatch`, which checks the key again; never the key value.
   */
  apiKey?: Readonly<{ organizationId: string }>
}

/** What the port resolves: the human, and the credential generation attested with their session. */
export type AttestedMcpIdentity = McpIdentity & {
  /**
   * The User's credential generation, read in the same read that found the session live (a
   * non-negative safe integer). Never a value read after session resolution: `/authorize` admits
   * the identity only while this generation is still current and binds the grant to it.
   */
  credentialGeneration: number
}

export type McpIdentityResolveInput = {
  request: Request
  /** Kit API origin that mints/redeems the one-time identity ticket. */
  apiBaseUrl: string
}

/**
 * Kit default = Better Auth via a one-time ticket on the API origin.
 * Products may plug another resolver. The port must not call completeAuthorization.
 */
export type McpIdentityPort = {
  resolve(input: McpIdentityResolveInput): Promise<AttestedMcpIdentity | Response>
}
