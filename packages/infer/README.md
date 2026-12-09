# `@kit/infer`

Server-side inference through a Cloudflare AI Gateway dynamic route. [ADR-0029](../../docs/kit/architecture/adr/0029-inference-connector-ai-gateway.md) is proposed: it is not normative until accepted.

The connector sends a profile name. The route `dynamic/<name>` owns the provider order, the fallback, the timeout, the retries and the budget. The package does not choose a provider and does not retry by switching one.

## Call

```ts
import { complete } from '@kit/infer'

const result = await complete(env.AI, config, {
  profile: 'low',
  prompt: 'Summarise the note.',
  maxTokens: 200,
})
// result = { text, tokens, fallback }
```

`env.AI` must satisfy the structural `InferenceBinding` (`run` with `returnRawResponse: true`). `config` is server-owned:

| Field       | Meaning                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `gatewayId` | Gateway that owns the route. Not a provider key.                                                                       |
| `profiles`  | Allowed names. Each name is the route segment. `collectLog: false` asks the binding not to collect that request's log. |

A product Workflow step calls `complete` and applies its own token ceiling to `tokens`. A flows run adapts the same call to the existing `infer` port (`{ text, tokens }`); `apps/example-api` does that. Hard ceilings for plan runs stay in `@kit/flows` `infer-step`.

## Failure codes

`InferError.message` is the code. Nothing else is included.

| Code                | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `PROFILE_UNKNOWN`   | Name is not a configured single route segment. No gateway call.     |
| `CONFIG_INVALID`    | Missing or illegal gateway id, or illegal `maxTokens`.              |
| `BUDGET_REFUSED`    | HTTP 429.                                                           |
| `TIMEOUT`           | HTTP 408 or 504, or `TimeoutError` / `AbortError`.                  |
| `MALFORMED_ANSWER`  | HTTP 200 that is not a chat completion with integer `total_tokens`. |
| `GATEWAY_EXHAUSTED` | Any other non-success. The route ended without an answer.           |

`fallback` is true only when the gateway sets `cf-aig-step` to an integer greater than 0. A provider header is not a fallback signal.

Grants mint profile names as model ids. Plans only narrow them. The connector does not re-check the grant.

## Credentials

Workers AI binding and gateway id only. Provider keys stay in the gateway. Do not put a key in a plan, a step output or a log. The connector does not log the prompt or the response body.
