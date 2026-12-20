---
title: 'ADR-0029 — Inference connector: server profiles select AI Gateway dynamic routes'
status: accepted
normative: true
date: 2026-12-09
axial: false
summary: 'Server profiles select AI Gateway dynamic routes'
---

# ADR-0029 — Inference connector: server profiles select AI Gateway dynamic routes

## Context

`@kit/flows` checks, bounds and meters `infer`. It does not call a provider. [ADR-0005](./0005-flows-platform-agentic-workflows.md) D2 prefers AI Gateway budgets and mints server-configured model ids into grants; plans only narrow them. A product needs the same live call from a plan run and from its own Workflow step. Provider order, fallback, timeout, retries and budget belong on a versioned gateway route.

## Decision

### D1 — `@kit/infer`, not inside flows

[ADR-0001](./0001-primary-axis-packages-compose-apps.md) licenses a package for a cross-cutting capability when there are two call sites or an ADR. The callers are the flows `infer` port and a product Workflow step that is not a plan run. A client inside `@kit/flows` would make the second caller import the plan engine. `@kit/flows` does not import `@kit/infer`. The package calls the gateway and classifies the answer; `apps/example-api` composes it. ADR-0005 D6 still forbids an empty package.

### D2 — Profile name only

A profile is a server-configured name. The connector sends only `dynamic/<name>`. It does not send a provider, a model id, a fallback list or a budget. Dynamic routes accept only the OpenAI chat-completions shape: `messages` (one user message) and, when set, `max_tokens` as a ceiling hint. The server config is the gateway id plus profile names, each with `collectLog`. A name that is absent, duplicated, or not a single route segment is refused before any call. Grants mint those names; the connector does not re-read the grant. `collectLog: false` asks the gateway not to collect that request's log. It is not proof a stored log was deleted.

### D3 — Accounting

A success is `{ text, tokens, fallback }`. `text` is `choices[0].message.content` and must be a string. `tokens` is `usage.total_tokens`, a non-negative integer. The connector does not estimate and does not add `prompt_tokens` to `completion_tokens`. `fallback` is true only when `cf-aig-step` is an integer greater than 0. `cf-aig-provider` and `cf-aig-model` are not fallback signals. A missing or non-integer header is not a fallback. Hard ceilings stay in `infer-step` for plan runs. The flows adapter returns `{ text, tokens }` and drops `fallback`.

### D4 — Credentials

The only credentials are the Workers AI binding and the gateway id: `env.AI.run('dynamic/<name>', inputs, { gateway: { id, collectLog }, returnRawResponse: true })`. No provider key, Cloudflare API token or account id enters the package. The connector does not log the prompt, the response body, headers other than the parsed step integer, or the gateway id. A thrown error's message is the stable code only.

### D5 — Failure codes

`InferError` carries one code; the message is the code. Never a second call to switch provider.

| Code                | When                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------- |
| `PROFILE_UNKNOWN`   | Name is not a configured single route segment. No gateway call.                        |
| `CONFIG_INVALID`    | Missing binding, illegal gateway id, illegal `max_tokens`, or unparsable profile list. |
| `BUDGET_REFUSED`    | HTTP 429.                                                                              |
| `TIMEOUT`           | HTTP 408 or 504, or `TimeoutError` / `AbortError`.                                     |
| `MALFORMED_ANSWER`  | HTTP 200 without string content and integer `total_tokens`.                            |
| `GATEWAY_EXHAUSTED` | Any other non-success.                                                                 |

Classification uses status and error name, not body text. The flows adapter rethrows `InferError`. `infer-step` does not import this package and records `INFER_FAILED` for any throw.

## Rejected

Client inside `@kit/flows`; connector-chosen provider order; inferring fallback from the provider header; a universal endpoint with a provider list in code.
