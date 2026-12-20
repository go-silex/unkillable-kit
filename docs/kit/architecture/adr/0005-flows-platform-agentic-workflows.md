---
title: 'ADR-0005 — Flows platform: governed plans + durable runs (agentic SaaS kit)'
status: accepted
normative: true
date: 2026-08-05
amended: 2026-11-21
axial: false
summary: 'Governed plans and durable runs'
---

# ADR-0005 — Flows platform: governed plans and durable runs

Repeatable governed work is not chat. A standalone ops repo and a day-one visual builder are rejected. Platform packages, phased, are the decision.

## Decision

**D1.** `@kit/flows` owns plan schema, YAML loading, checking, grant∩permits, registry, snapshots and access helpers. `@kit/flows/run` exports the driver. Apps provide bindings and ports. `@kit/flows-ui` is not minted until a second consumer compose. Products add tools and plans under `apps/<product>-*` only. They must not fork the runner or copy run tables. Execute only `RunnerView.executionTools`, never the grant allowlist. Persist `runnerView` JSON only; rehydrate with `parseRunnerView` (fail-closed). Grant audit is a separate object. This ADR licenses incubation, not an empty package.

**D2.** Cloudflare Workflows own steps, retries and hibernation. `@kit/flows` owns checking, authority and snapshots. Custom Durable Object workflow engines are forbidden even when Workflows do not suffice. Shell `exec` is never a kit verb. Interpreted plans are the default. Server-configured model ids are minted into grants; plans only narrow them. The runner does not re-check the model at the call. Sealed runs keep those ids until they end. Every durable execution has exactly one supplied general-purpose owner. Code may compose admission and steps but must not resume from its own progress record, deliberately retry continuable work, replace an execution to reset its budget, or add a second owner. Another owner for plan runs requires a new Kit ADR. Other pairings: [ADR-0018 D5](./0018-durable-execution-ownership.md).

**D3.** Author YAML; store validated JSON. Parsing fails closed on oversized or unsafe input. V0: allowlisted `invoke`, bounded single-shot `infer`, human `approve`. `agent` is deferred. Checking revalidates input, graph, registry, authority and static ceilings. The grant registry version must match; never default it. Product plans stay out of `@kit/*`.

**D4.** Organization grants are the sole maximum. Permits only narrow them. Effective tools are grant ∩ permits ∩ pinned registry. Every granted tool must have `grantClass: 'mintable'`. The digest includes names and grant classes. Empty permits fail closed for effectful `invoke` or `infer`; approve-only may be empty. Inference requires `allowsInfer: true`. Policy facts come from the server session and org module policy, never client input, a plan or an agent self-description. Only kit-minted grants and kit-built registries seal a run. Copying does not preserve provenance. Credentials never belong in plan bodies. V0 advertises tool permits only, not `net` or `r2`, until wrappers enforce them. Bindings resolve from receipts, never environment or secrets. Reject partial interpolation and secret-shaped keys. Digests are indexes, not integrity. The sealed body is authoritative. Republish identity is the posted YAML. `effect` is a retry hint, not authority; unknown defaults to write. At-most-once is not claimed. Record effect receipts before the port call; a surviving started receipt fails closed. Mutations and events commit atomically. Events are org-scoped, append-only, and contain no output. Routes require a session. V0 mutations are org admin or owner. Every plan and run belongs to an organization. Register `flows` (ADR-0003). Redact sensitive output at write from the live registry, not the sealed view. Create-run seals the view. Dispatch only `executionTools`. Edits do not change in-flight runs. Disable blocks new runs. Cancellation is not a transactional kill. A breaking view requires a version bump, never a silent loosen. Every `infer` turn must meter tokens and hard-abort at the ceiling. HITL: the approval row is the only authorization. A Workflow event only wakes the driver; its payload is ignored. Proceed only on approval. Missing decision never continues. Timeout fails closed.

**D5.** Console stays in `apps/example-web`. A future `@kit/flows-ui` is presentational and uses server `allowedOperations`.

**D6.** Incubation must not block kit green. Promote at a stable schema, dogfood and a second call site. No empty packages. MCP owns executable tools; flows owns authority declarations. No third registry. Extra divergence is drift.

**D7.** Non-goals: porting an external engine, spec conformance, replacing product MCP, a visual builder as P0, shell `exec`, self-granted permits as sole authority.

## Rejected

Ops-only repo; day-one builder for every role; runner reading the live plan after create-run; `waitUntil` pipelines; unauthenticated continue as HITL; advertising `net` or `r2` before enforcement.
