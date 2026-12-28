# `@kit/infer`

Server-side inference through a Cloudflare AI Gateway dynamic route. [ADR-0029](../../docs/kit/architecture/adr/0029-inference-connector-ai-gateway.md) is accepted and binding.

The connector sends a profile name. The route `dynamic/<name>` owns the provider order, the fallback, the timeout, the retries and the budget. The package does not choose a provider and does not retry by switching one.

## Call

```ts
import { complete } from '@kit/infer'

const result = await complete(env.AI, config, {
  profile: 'low',
  prompt: 'Summarise the note.',
  maxTokens: 200,
})
// result = { text, tokens, fallback, finish? }
```

`env.AI` must satisfy the structural `InferenceBinding` (`run` with `returnRawResponse: true`). `config` is server-owned:

| Field       | Meaning                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| `gatewayId` | Gateway that owns the route. Not a provider key.                                                                       |
| `profiles`  | Allowed names. Each name is the route segment. `collectLog: false` asks the binding not to collect that request's log. |

`configuredProfile(config, name)` applies the same server rule without a call: it returns the configured `{ name, collectLog }` or throws the `InferError` `complete` would (`CONFIG_INVALID` for a bad gateway id or a bad or duplicated profile entry, `PROFILE_UNKNOWN` for an illegal name or one the list does not hold). Callers that bound their own use of a profile, such as `@kit/instructions` trials, check it before charging anything.

A product Workflow step calls `complete` and applies its own token ceiling to `tokens`. A flows run adapts the same call to the existing `infer` port (`{ text, tokens }`, without `fallback` or `finish`); `apps/example-api` does that. Hard ceilings for plan runs stay in `@kit/flows` `infer-step`.

## Finish signal

`finish` (`InferFinish`) is the gateway's `choices[0].finish_reason`, from the choice that supplies `text`, when it is exactly:

| Value    | Meaning                                                   |
| -------- | --------------------------------------------------------- |
| `stop`   | The gateway reported a normal stop.                       |
| `length` | The gateway reported that a token limit ended the answer. |

Any other case leaves `finish` absent: no reason, `null`, a non-string, or another value such as `content_filter` or `tool_calls`. Treat an absent `finish` as unknown, never as `stop`. The answer is still returned; a finish reason never turns it into `MALFORMED_ANSWER`. The connector never forwards another provider value and never infers `finish` from the text, `tokens`, `fallback` or another choice.

`stop` is a transport signal, not proof that the text is correct or complete for your task. The Kit does not act on `finish`: the caller decides whether to accept, reject or retry an answer, within its own budget.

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

Once the gateway returns HTTP 200, an interrupted body is `MALFORMED_ANSWER`, even if the read timed out. A trial cannot safely retry when the answer's token usage is unknown.

`fallback` is true only when the gateway sets `cf-aig-step` to an integer greater than 0. A provider header is not a fallback signal.

Grants mint profile names as model ids. Plans only narrow them. The connector does not re-check the grant.

## Credentials

Workers AI binding and gateway id only. Provider keys stay in the gateway. Do not put a key in a plan, a step output or a log. The connector does not log the prompt or the response body.
