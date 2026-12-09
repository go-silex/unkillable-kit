import type { InferPort } from '@kit/flows/run'
import { complete, InferError, type InferenceBinding, isRouteSegment } from '@kit/infer'

/** `returnRawResponse: true` selects the Response overload of `Ai.run`. */
function bindAi(ai: Ai): InferenceBinding {
  return {
    async run(model, inputs, options) {
      const response = await ai.run(model, inputs, {
        gateway: { id: options.gateway.id, collectLog: options.gateway.collectLog },
        returnRawResponse: true,
      })
      if (response instanceof Response) return response
      throw new InferError('GATEWAY_EXHAUSTED')
    },
  }
}

/**
 * `name` collects logs. `name:nolog` does not. A bad token fails the whole list
 * so a typo cannot silently drop a profile.
 */
export function parseInferProfiles(
  raw: string | undefined,
): readonly { name: string; collectLog: boolean }[] | null {
  if (raw === undefined || raw.trim() === '') return []
  const profiles: { name: string; collectLog: boolean }[] = []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const item = part.trim()
    if (item === '') continue
    const pieces = item.split(':')
    const name = pieces[0]
    const flag = pieces[1]
    if (pieces.length > 2 || !name || !isRouteSegment(name) || seen.has(name)) return null
    if (flag === undefined) profiles.push({ name, collectLog: true })
    else if (flag === 'nolog') profiles.push({ name, collectLog: false })
    else return null
    seen.add(name)
  }
  return profiles
}

type GatewayEnv = {
  AI?: Ai
  AI_GATEWAY_ID?: string
  AI_INFER_PROFILES?: string
}

/** Flows infer port. Tests pass a fake binding; a missing binding fails closed on call. */
export function gatewayInferPort(
  env: GatewayEnv,
  binding: InferenceBinding | undefined = env.AI ? bindAi(env.AI) : undefined,
): InferPort {
  return async (task) => {
    const profiles = parseInferProfiles(env.AI_INFER_PROFILES)
    if (!binding || profiles === null) throw new InferError('CONFIG_INVALID')
    const result = await complete(
      binding,
      { gatewayId: env.AI_GATEWAY_ID ?? '', profiles },
      { profile: task.model ?? '', prompt: task.prompt, maxTokens: task.max_tokens },
    )
    return { text: result.text, tokens: result.tokens }
  }
}
