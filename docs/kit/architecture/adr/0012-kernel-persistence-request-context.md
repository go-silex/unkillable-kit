---
title: 'ADR-0012 — Kernel persistence + request-context stratum'
status: accepted
normative: true
date: 2026-08-24
amended: 2026-12-04
axial: false
summary: 'Applied SQL + `@kit/auth/hono` are the persist/request-context kernel'
---

# ADR-0012 — Kernel persistence and request context

Products must import persistence and request context, not copy the dogfood app. Promoting the old package migration sketches would have dropped the composite `(plan_id, org_id)` foreign key.

## Decision

**D1.** `config/kit/kit-schema-modules.json` pins module ids, source paths and SHA-256. Source bytes are `packages/db/kit-schema/*` ([ADR-0027](./0027-product-omits-kit-apps.md) D9). The example-api journal Wrangler applies is a byte-identical copy. `kit-schema-sync` hashes the source, not the journal. Do not rewrite applied files or reuse a published id for changed bytes. `packages/*/migrations` are README only, never an apply path. Never add SQL that loses composite `(plan_id, org_id)`. Retargeting Wrangler needs a separate accepted decision. Timestamps stay integer milliseconds.

**D2.** Schema exports: `@kit/tasks/schema`, `@kit/comments/schema`, `@kit/flows/schema`, `@kit/auth/schema` (orgs, memberships, modules, roles, grants, `api_keys`, `audit_events`, `rate_limit_buckets`). Never declare tables in `@kit/db`. Never mint `@kit/orgs` unless a later ADR is forced by size limits. Compose `{ ...kitSchema, ...productTables }`. `demo_*` declarations and runtime stay in `example-api`; the kit-schema directory holds their SQL as data.

**D3.** `@kit/db` is the handle, types, `D1_IN_ARRAY_CHUNK` / `mapInChunks`, and driver-error classification. Not a table home. Guarded batches: [packages/db/README.md](../../../../packages/db/README.md#guarded-d1-batches). `isUniqueConstraintError` matches `(extended: SQLITE_CONSTRAINT_UNIQUE|PRIMARYKEY)` on a `D1_ERROR:` message when that suffix is present, otherwise `UNIQUE constraint failed:` at the start of a cause message. A primary-key duplicate is a unique conflict. Bound params and `.code` are not identity. `@kit/db/kit-schema` exposes SQL bytes to package tests, never table ownership.

**D4.** `requireOrgContext`, `requireOrgRole`, `requireOrgCapability` and `requireModule` ship as `@kit/auth/hono`. No Worker middleware on the SPA graph.

**D5.** `@kit/flows/run` exports the driver, persistence helpers and port types. The driver composes `invoke-step` and `infer-step`. The App keeps `WorkflowEntrypoint` and Wrangler `[[workflows]]`. Execution is snapshot-only (`parseRunnerView`; never reread live `flow_plans`). Infer binding is outside this decision. The runtime stays incubating until a second call site. Public `FlowRun` exports are not the step implementations.

**D6.** `--modules core` is whatever the catalog `set: core` lists. The omitted-flag default is [ADR-0008 D4](./0008-kit-schema-identity-product-compose.md#d4--sync-is-append-only). Omitting a recorded set with unapplied ids fails closed. Identity is published ids and hashes, not dogfood filenames.

**D7.** New catalog ids are not silent extras on this promote. Prefer a sibling record if they need new applied SQL.

## Rejected

Keeping the apply source in `example-api` (second compose still copies runtime). Promoting the drifted sketches (they used a single-column `plan_id` and text timestamps).
