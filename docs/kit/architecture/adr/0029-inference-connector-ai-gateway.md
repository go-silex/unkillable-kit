---
title: 'ADR-0029 — Inference connector: server profiles select AI Gateway dynamic routes'
status: accepted
normative: true
date: 2026-12-09
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0005-flows-platform-agentic-workflows.md
  - packages/infer
  - 'go-silex/unkillable-kit#610'
  - 'go-silex/unkillable-kit#910'
summary: 'Server profiles select AI Gateway dynamic routes'
---

# ADR-0029 — Inference connector: server profiles select AI Gateway dynamic routes

## Status

Accepted 2026-12-09. Binding.

## Context

`@kit/flows` checks, bounds and meters `infer` tasks. It does not call a provider.
[ADR-0005](./0005-flows-platform-agentic-workflows.md) D2 prefers AI Gateway budgets in production and mints server-configured model ids into grants; plans only narrow them.
A product needs the same live call from a governed plan run and from a step of its own Workflow.
Provider order, fallback, timeout, retries and budget belong in a versioned gateway route, not in Kit or product code.

## Decision

### D1 — Placement

Ship `@kit/infer`. Do not put the client inside `@kit/flows`.

[ADR-0001](./0001-primary-axis-packages-compose-apps.md) licenses a package for a cross-cutting capability when there are two call sites or an ADR. This record is that license.
The two callers are different modules: the flows `infer` port, which an App adapts, and a product Workflow step that is not a plan run.
A client inside `@kit/flows` would make the second caller import the plan engine.
ADR-0005 D1 keeps flows as the governor and leaves bindings and ports to Apps. `@kit/flows` does not import `@kit/infer`.

The package is not an empty skeleton: it calls the gateway, classifies the answer, and `apps/example-api` composes it. ADR-0005 D6 still forbids a package with no implementation.

### D2 — Profile to route

A profile is a server-configured name. The connector sends that name only, as the model string `dynamic/<name>`. The route owns the provider order, the fallback, the timeout, the retries and the budget. The connector does not send a provider, a model id, a fallback list or a budget.

Dynamic routes accept only the OpenAI chat-completions shape. The connector therefore sends `messages` (one user message whose content is the prompt) and, when the caller sets it, `max_tokens`. That cap is the caller's ceiling hint, not a provider choice. The route may still return fewer tokens.

The server config is the gateway id plus the set of profile names, each with `collectLog`. A name that is absent, duplicated in a bad list, or not a single route segment is refused before any gateway call. Grants mint those names as model ids. Plans only narrow them. The connector does not re-read the grant: the sealed model id is the profile name the App passes in.

`collectLog: false` is passed as the binding's `gateway.collectLog`. It asks the gateway not to collect that request's log. It is not a provider field and it is not proof that a log already stored was deleted.

### D3 — Accounting

A success is `{ text, tokens, fallback }`, plus `finish` when the gateway reports one the connector recognizes.

`text` is `choices[0].message.content`, and it must be a string. `tokens` is `usage.total_tokens`, a non-negative integer reported by the gateway. The connector does not estimate and does not add `prompt_tokens` to `completion_tokens`.

`fallback` is true only when the response header `cf-aig-step` is an integer greater than 0. That header is the documented gateway step report (0 = primary, greater than 0 = a later step). The connector does not treat `cf-aig-provider` or `cf-aig-model` as a fallback signal, because that would require it to know the primary provider. A missing or non-integer header is not a fallback.

`finish` is `choices[0].finish_reason`, the reason of the choice that supplies `text`, when it is exactly `stop` or `length`. It is absent when that reason is missing, null, not a string or any other value. The connector never forwards another provider value and never derives `finish` from the text, the token count, `fallback` or a later choice. `stop` is the gateway's report of a normal stop, not proof that the text is correct or complete for the caller's task. `length` reports that a token limit ended the answer. A caller treats an absent `finish` as unknown, never as `stop`; what it does with any value is its own decision.

Hard ceilings stay in `infer-step` for plan runs. A product step applies its own ceiling to the same integer. The flows port adapter returns `{ text, tokens }` and drops `fallback` and `finish`; a product step that needs either calls `complete`.

### D4 — Credentials

The only credentials are the Workers AI binding and the gateway id. The call is `env.AI.run('dynamic/<name>', inputs, { gateway: { id, collectLog }, returnRawResponse: true })`. No provider key, no Cloudflare API token and no account id enter the package. Provider keys stay in the gateway.

The connector does not log the prompt, the response body, headers other than the parsed step integer, or the gateway id. A thrown error's message is the stable code only.

### D5 — Failure codes

`InferError` carries one of these codes. The message is the code. The connector never issues a second call to switch provider.

| Code                | When                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `PROFILE_UNKNOWN`   | The name is not a configured single route segment. No gateway call.                          |
| `CONFIG_INVALID`    | Missing binding, illegal gateway id, illegal `max_tokens`, or an unparsable profile list.    |
| `BUDGET_REFUSED`    | HTTP 429.                                                                                    |
| `TIMEOUT`           | HTTP 408 or 504, or a thrown error named `TimeoutError` or `AbortError`.                     |
| `MALFORMED_ANSWER`  | HTTP 200 whose body is not a chat completion with string content and integer `total_tokens`. |
| `GATEWAY_EXHAUSTED` | Any other non-success, including a route that ends without an answer.                        |

Classification uses the status and the error name, not the body text, so a body cannot change the code or enter the error. A finish reason never makes an answer malformed: an unusable reason only leaves `finish` absent. The flows adapter rethrows `InferError`. `infer-step` does not import this package and records `INFER_FAILED` for any throw. A product step that calls `complete` sees the stable code.

## Consequences

- Products compose `@kit/infer` and keep provider choice in the gateway route.
- Example-api binds the connector to the existing `infer` port and keeps a fake for tests that do not call the gateway.
- Accepting this ADR does not choose a provider or a model for any product.

## Known limits

- HTTP 429 is also the unified-billing rate-limit code 2018. The connector does not read the body to distinguish them, so every 429 is `BUDGET_REFUSED`. The intended path stores provider keys in the gateway rather than using that billing limit.
- A dynamic-route timeout status is not separately documented. A timeout that arrives as neither 408, 504, `TimeoutError` nor `AbortError` is `GATEWAY_EXHAUSTED`.
- A dynamic route that falls back without `cf-aig-step` is reported as not a fallback. The usage page documents `cf-aig-model` and `cf-aig-provider` for which model served the request; those headers are not a fallback bit.
- A success body larger than 65536 bytes is `MALFORMED_ANSWER`. The connector does not return a truncated answer.
- Plan-run receipts keep `INFER_FAILED` for every thrown connector error.
- `finish` covers `stop` and `length` only. Other reasons, such as a content filter or a tool call, leave it absent, as does a route whose provider reports no reason.

## Alternatives rejected

| Alternative                                     | Why rejected                                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Client inside `@kit/flows`                      | A product Workflow that is not a plan run would import the plan engine to call the gateway.   |
| Connector chooses Claude, then OpenAI           | Fallback and budget already live on the route. A second choice in code drifts from the route. |
| Infer fallback by comparing the provider header | That encodes the primary provider in the Kit. The gateway's step header is the report.        |
| Universal endpoint with a provider list in code | The call would name providers and would not be "profile name only".                           |

## Related

- [ADR-0001](./0001-primary-axis-packages-compose-apps.md) · [ADR-0005](./0005-flows-platform-agentic-workflows.md)
- go-silex/unkillable-kit#610
- Cloudflare AI Gateway dynamic routes, called as `dynamic/<name>` through the Workers AI binding
- `packages/infer` · `apps/example-api/src/flows-run/gateway-infer.ts`
