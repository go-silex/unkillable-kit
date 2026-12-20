# @kit/infer

Server-side inference through a Cloudflare AI Gateway dynamic route. [ADR-0029](../../docs/kit/architecture/adr/0029-inference-connector-ai-gateway.md) is binding. `complete` sends a profile name; the route `dynamic/<name>` owns provider order, fallback, timeout, retries and budget. The package does not pick a provider or retry by switching one.

`env.AI` must satisfy `InferenceBinding`. `config.gatewayId` names the gateway, not a provider key. `configuredProfile` applies the same server rule without a call. `InferError.message` is the code and nothing else. `fallback` is true only when `cf-aig-step` is an integer greater than 0.

Workers AI binding and gateway id only. Provider keys stay in the gateway. Do not put a key in a plan, a step output or a log. The connector does not log the prompt or the response body, and does not re-check a grant that minted the profile name.
