import { classify } from './classify'
import {
  type InferConfig,
  InferError,
  type InferenceBinding,
  type InferProfile,
  type InferRequest,
  type InferResult,
  isRouteSegment,
} from './codes'

/**
 * The profile `name` under the rule `complete` applies before any gateway call: a legal gateway
 * id and a profile list of distinct single route segments, each with a boolean `collectLog`,
 * that holds `name`. Throws `CONFIG_INVALID` or `PROFILE_UNKNOWN`; calls nothing.
 */
export function configuredProfile(config: InferConfig, name: string): InferProfile {
  if (!(isRouteSegment(config.gatewayId) && Array.isArray(config.profiles))) {
    throw new InferError('CONFIG_INVALID')
  }
  if (!isRouteSegment(name)) throw new InferError('PROFILE_UNKNOWN')
  const seen = new Set<string>()
  let found: InferProfile | undefined
  for (const item of config.profiles) {
    if (
      typeof item !== 'object' ||
      item === null ||
      !isRouteSegment(item.name) ||
      typeof item.collectLog !== 'boolean' ||
      seen.has(item.name)
    ) {
      throw new InferError('CONFIG_INVALID')
    }
    seen.add(item.name)
    if (item.name === name) found = item
  }
  if (!found) throw new InferError('PROFILE_UNKNOWN')
  return found
}

/**
 * One gateway call. Sends the profile name as `dynamic/<name>`.
 * Does not choose a provider, and does not call again on failure.
 */
export async function complete(
  binding: InferenceBinding,
  config: InferConfig,
  request: InferRequest,
): Promise<InferResult> {
  if (typeof request.prompt !== 'string') throw new InferError('CONFIG_INVALID')
  if (
    request.maxTokens !== undefined &&
    (!Number.isInteger(request.maxTokens) || request.maxTokens < 1)
  ) {
    throw new InferError('CONFIG_INVALID')
  }
  const profile = configuredProfile(config, request.profile)

  const inputs = {
    messages: [{ role: 'user' as const, content: request.prompt }],
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
  }
  let response: Response
  try {
    response = await binding.run(`dynamic/${profile.name}`, inputs, {
      gateway: { id: config.gatewayId, collectLog: profile.collectLog },
      returnRawResponse: true,
    })
  } catch (err) {
    const timedOut =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    throw new InferError(timedOut ? 'TIMEOUT' : 'GATEWAY_EXHAUSTED')
  }
  const classified = await classify(response)
  if (typeof classified === 'string') throw new InferError(classified)
  return classified
}
