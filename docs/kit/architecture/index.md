---
title: "Architecture and ADR index"
description: "Authority rules and status index for Chemin A kit architecture decisions."
---

# Architecture and ADR index

This index identifies the architectural authority of every decision record. ADR frontmatter is the source of truth: only `status: accepted` with `normative: true` is binding; proposed or non-normative records remain design input.

## Authority model

| Family                                             | Authority                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [`AGENTS.md`](../../../AGENTS.md)                  | Auto-loaded constitution: mission, precedence, invariants and hard agent rules        |
| Accepted normative ADR                             | Binding current decision within its stated scope                                      |
| [`platform-direction.md`](./platform-direction.md) | Detailed direction under the constitution; not an implementation backlog              |
| Proposed or non-normative ADR                      | Advisory only; it cannot override the constitution or an accepted normative ADR       |
| Design notes                                       | Non-normative until adopted by an accepted ADR amendment when the code is implemented |

## Decision records

Each ADR's YAML frontmatter is the sole home of its status, normativity and axial marker. Reading a
row: a trailing `(<status>)` names the ADR's status, and a row without one is accepted.
The table is generated from each ADR's `summary` and status; regenerate it with `bun run adr:index`, and check it with `bun run doc:check`.

<!-- ADR-INDEX:START -->
| ADR                                                                        | Decision                                                                                                   |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [ADR-0001](./adr/0001-primary-axis-packages-compose-apps.md)               | Platform packages compose deployable apps                                                                  |
| [ADR-0002](./adr/0002-session-hmac-interim-vs-better-auth.md)              | Better Auth browser sessions + Bearer `sk_` dual path                                                      |
| [ADR-0003](./adr/0003-multi-tenant-rbac-modules.md)                        | Organization tenancy, platform RBAC and dual-level modules                                                 |
| [ADR-0004](./adr/0004-email-transport-cf-default.md)                       | Cloudflare Email transport by environment                                                                  |
| [ADR-0005](./adr/0005-flows-platform-agentic-workflows.md)                 | Governed plans and durable runs                                                                            |
| [ADR-0007](./adr/0007-tasks-comments-kernel.md)                            | Tasks and comments as kit capabilities                                                                     |
| [ADR-0008](./adr/0008-kit-schema-identity-product-compose.md)              | Kit schema identity by module id + hash                                                                    |
| [ADR-0009](./adr/0009-kit-namespace-polarity-inheritance-marker.md)        | Kit/product ownership zones and inheritance marker                                                         |
| [ADR-0010](./adr/0010-list-page-cursor-envelope.md)                        | Shared list-page cursor envelope                                                                           |
| [ADR-0012](./adr/0012-kernel-persistence-request-context.md)               | Applied SQL + `@kit/auth/hono` are the persist/request-context kernel                                      |
| [ADR-0014](./adr/0014-openapi-from-hono-routes.md)                         | OpenAPI projected from the Hono routes                                                                     |
| [ADR-0015](./adr/0015-mcp-remote-oauth-worker.md)                          | Hosted Streamable HTTP + Worker-issued MCP OAuth token                                                     |
| [ADR-0018](./adr/0018-durable-execution-ownership.md)                      | One durable owner per durable execution                                                                    |
| [ADR-0019](./adr/0019-notifications-rules-inbox-and-delivery.md)           | Notifications: rules, Inbox, persistence and producer contracts                                            |
| [ADR-0020](./adr/0020-notification-delivery-ownership.md)                  | Stable-ID Workflow ownership for notification Delivery; Queue demo boundary                                |
| [ADR-0021](./adr/0021-slack-installations-and-notification-channel.md)     | Slack installations, User links and notification Channel                                                   |
| [ADR-0022](./adr/0022-minimal-starter-apps.md)                             | Minimal starter Apps and shared request policy                                                             |
| [ADR-0023](./adr/0023-ci-coverage-partitions.md)                           | CI coverage partitions for heavy Apps; full floors apply at merge (proposed)                               |
| [ADR-0024](./adr/0024-root-single-quality-gate.md)                         | Root is the single quality gate; Product CI builds deployment artifacts                                    |
| [ADR-0025](./adr/0025-request-authorization-snapshot.md)                   | Kit-verified session cookie and API keys; Root proves the Better Auth version                              |
| [ADR-0026](./adr/0026-request-authorization-kit-core.md)                   | Closed Kit authorization core loaded at the route guard; Product policy after admission                    |
| [ADR-0027](./adr/0027-product-omits-kit-apps.md)                           | Products omit unused Kit Apps by declaration; Kit SQL leaves example-api                                   |
| [ADR-0028](./adr/0028-production-alerts-heartbeat.md)                      | Dedicated production alerts Worker with bounded external heartbeat monitoring                              |
| [ADR-0029](./adr/0029-inference-connector-ai-gateway.md)                   | Server profiles select AI Gateway dynamic routes                                                           |
| [ADR-0030](./adr/0030-otel-otlp-ingestion.md)                              | Multi-tenant OTLP/HTTP ingestion, write-only ingest keys and D1 storage (@kit/otel)                        |
| [ADR-0031](./adr/0031-verified-login-addresses.md)                         | Verified login addresses on one stable User; the Kit owns proof and primary selection                      |
| [ADR-0032](./adr/0032-tested-automation-instructions.md)                   | Tested automation instructions: immutable history, capped trials, pinned selection                         |
| [ADR-0033](./adr/0033-typed-visual-identity.md)                            | One typed visual identity resolves to standalone data and CSS at build time                                |
| [ADR-0034](./adr/0034-public-kit-contract-vs-internal-delivery-tooling.md) | Separate the public Kit quality contract from internal delivery tooling and define a contributor fast path |
| [ADR-0035](./adr/0035-optional-oidc-client.md)                             | Optional confidential OpenID client in @kit/auth returns a verified identity to App policy                 |
| [ADR-0036](./adr/0036-oidc-subject-bindings.md)                            | A verified OpenID subject signs in one existing User; the App decides the binding                          |
| [ADR-0037](./adr/0037-federated-session-revalidation.md)                   | Opt-in freshness and logout notices for sessions opened from an OpenID sign-in; the App keeps the policy   |
| [ADR-0038](./adr/0038-optional-passkeys.md)                                | Opt-in passkeys in the Better Auth factory: the extension owns WebAuthn, the Kit admits the holder         |
<!-- ADR-INDEX:END -->

## Reading an ADR

1. Read `status` and `normative` before relying on the decision.
2. Follow `related` references for additional context; the current decision is stated in the ADR itself.
3. Resolve conflicts through the precedence rule in [`AGENTS.md`](../../../AGENTS.md), with ADR-0001 as the axial package/app boundary.
4. Record a new ADR when a stack or cross-cutting architecture decision changes; do not turn working notes into implicit policy.
