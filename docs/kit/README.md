---
title: "Chemin A kit documentation"
description: "Central index for standards, architecture, contracts, processes and runbooks."
---

# Chemin A kit documentation

This index locates the authoritative home for each rule and the operational guidance for using the Kit.

## Authority and navigation

| Home                                                         | Authority                                                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| [This index](./README.md)                                    | Navigation only; it does not create policy                                                  |
| [`AGENTS.md`](../../AGENTS.md)                               | Sole AI-assistant instructions: mission, precedence, invariants, hard rules and routing     |
| [Flow invariants](../../packages/flows/README.md#invariants) | Plan, run, grant, approval and agent-tool invariants that extend `AGENTS.md`                |
| [Architecture index](./architecture/index.md)                | ADR authority model and complete list; each ADR frontmatter owns its status and normativity |
| [Standards](#normative-standards-and-contracts)              | Normative when named as a source of truth by the constitution or an accepted ADR            |
| [Processes and runbooks](#processes-operations-and-security) | Required operating procedure within their scope; they do not override constitution or ADRs  |
| [Playbooks](#onboarding-and-playbooks)                       | Ordered onboarding guidance built on the contracts                                          |

## Normative standards and contracts

- [Stack A–L](./standards/stack.md) — runtime, frontend, auth, packages, quality and architecture choices.
- [API contract](./api-contract.md) — the published `example-api` OpenAPI document and how it stays a projection of the routes.
- [Testing strategy](./testing.md) — local gate doctrine, risk tiers and CP inventory.
  - [Operations model](./testing/ops-model.md)
  - [Risk tiers](./testing/risk-tiers.md)
  - [Test ownership](./testing/ownership.md)
  - [Auth test seams](./testing/auth-seams.md)
  - [Critical path inventory](./testing/critical-path.md)
  - [Good tests](./testing/good-tests.md)
  - [Coverage tooling](./testing/coverage.md)
  - [PR expectations](./testing/pr-expectations.md)
  - [Phased tooling](./testing/phased-tooling.md)
- [Product consumer contract](./product-consumer-contract.md) — zero-edit upstream, fetch-only remotes and product/kit ownership.
- [`@kit/ui` surface](./ui-kit.md) — owned UI package boundary and component contract.
- [Observability](./observability.md) — logging, redaction, traces, and [production alerts](./observability.md#production-alerts) (Worker delivery and manual GitHub qualification).
- [Request tracing](./request-tracing.md) — opt-in browser, Worker, database and outbound spans linked to exceptions: propagation rules, cost controls, activation.
- [Environment model](./environments.md) — local, staging and production isolation contract.
- [Kit schema sync](./kit-schema-sync.md) — product D1 composition rules aligned with ADR-0008.
- [Debt tracking](./debt-tracking.md) — suppression marker policy and its executable gate.
- [Third-party notices](./third-party-notices.md) — identified third-party material and its terms.
- [Dependabot security](./security-dependabot.md) — version-update and vulnerability-alert policy.

## Architecture and ADRs

- [Architecture and ADR index](./architecture/index.md) — authority model and current decision records.
- [Platform direction](./architecture/platform-direction.md) — developer needs, boundaries and evidence gates.
- Non-normative design note: [ADR-0021 Slack](./architecture/design-notes/0021-slack.md).

## Processes, operations and security

- [Development process and AI safety](./processes/dev-process.md) — change workflow, secrets, machine gates, independent-agent review and operator supervision.
- [Kit release procedure](./processes/release.md) — maintainer release preparation, changelog grammar and tagging.
- [Contributing and publication](../../CONTRIBUTING.md#public-safe-publication) — public permissions and the public-safe publication procedure. Disclosure contact: [SECURITY.md](../../SECURITY.md).
- [Auth abuse response](./auth-abuse-response.md) — rate-limit and audit response procedure.
- [GitHub App `kit-ci` setup](./ci-app-setup.md) — operator setup for merge automation without a PAT.
- [Cloudflare deploy runbook](./deploy-cloudflare.md) — showcase deployment procedure.
- [Deploy verify](./deploy-verify.md) — check that each promoted Worker serves the promoted commit, and alert on Slack.
- [Cloudflare Email runbook](./email-cf-runbook.md) — binding, allowlist and transport operations.

## Onboarding and playbooks

- [Start a product](./playbooks/start-product.md) — create a zero-edit consumer of the kit.
- [Create a Product: day 0](./playbooks/create-product-day0.md) — generate Apps, local remotes and Product wiring in a dedicated clone.
- [One Worker for a SPA and API](./playbooks/one-worker-site.md) — compose static assets, API routes and optional hosted MCP on one origin.
- [Migrate to request authorization](./playbooks/migrate-request-authorization.md) — replace retired auth ports and enroll shipping Better Auth Apps.
- [Build from DESIGN.md](./playbooks/design-document.md) — import and export portable Visual Identity tokens from a Product-owned Document.

## Consumer templates

- [Product CI](./templates/product-ci.example.yml) and [validation script](./templates/product-validate.example.sh) — examples for consumer-owned CI.
- [Product Dependabot configuration](./templates/product-dependabot.example.yml) — generated App-only scan at GitHub's fixed path; the [consumer contract](./product-consumer-contract.md#product-dependabot-configuration) defines its content bound and shared-lock limits.
- [Schema manifest](./templates/kit-schema-manifest.example.json) — example for Kit schema composition.
