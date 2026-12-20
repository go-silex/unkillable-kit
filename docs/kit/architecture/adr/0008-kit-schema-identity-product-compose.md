---
title: 'ADR-0008 — Kit schema identity is module id + hash, not example-api NNNN'
status: accepted
normative: true
date: 2026-08-19
amended: 2026-12-11
axial: false
summary: 'Kit schema identity by module id + hash'
---

# ADR-0008 — Kit schema identity is module id + hash, not example-api NNNN

Operator steps: [consumer contract](../../product-consumer-contract.md).

## Decision

### D1 — Compose, do not clone

Happy path: `apps/<product>-api` imports `@kit/*`. `cp -R apps/example-api` is last resort and must `--adopt` immediately. Never add new domain SQL in `0001`–`0999`. Frozen history stays; new domain starts at `1000_`.

### D2 — Identity is module `id` + sha256

Identity is not the example-api filename. The catalog `config/kit/kit-schema-modules.json` pins module `id`, source path and `kitSha256`. Sync verifies the hash against the live catalogued file. Product local names are free. The journal may differ from the kit filename; the hash must match the kit source. Manifest keys: `modules.<id>.kitSha256`, `modules.<id>.productFile`.

### D3 — Catalog vs applied SQL

| Tree                                 | Role                                                                       |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `config/kit/kit-schema-modules.json` | Identity: `id` + `kitSha256`                                               |
| `packages/db/kit-schema/*`           | Kit SQL source. Sync hashes these bytes. Never a Wrangler `migrations_dir` |
| `apps/example-api/migrations/*`      | Dogfood journal, byte-identical to the source. Not the hash source         |
| `packages/*/migrations/*`            | README only. Not an apply path. Gate: `bun run wrangler-migrations:check`  |

`@kit/auth` does not export `./migrations/*`. Products apply via `kit-schema-sync` into `apps/<product>-api/migrations`.

### D4 — Sync is append-only

```text
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts --app apps/<product>-api [--modules core|all|<sets>]
```

Omitted `--modules` selects `core,audit` for a new manifest. For an existing manifest it selects `core` plus recorded `sets` and never silently adds `audit`. `audit` owns `rate_limit_buckets`; a `core`-only database returns 500 on every non-exempt Better Auth request. An explicit list that omits a recorded set fails if catalog ids of that set are missing from `modules`. Delete the set from `sets` to opt out. `--adopt` fails closed when an unclaimed file matches an unselected set. `all` records every catalogued module; it is not the default.

Never rewrite an applied file, reuse a local `NNNN`, or edit `d1_migrations`. If a published module `id` changes bytes, fail. Add a new `id`. Do not mutate the old id. The catalog `source_root` is `packages/db/kit-schema/`. The example-api journal copies those bytes under the same names.

### D5 — Product SQL numbering

Greenfield: kit local files occupy `0001`–`0999`; product domain starts at `1000_`. An existing clone freezes history below `1000_`, `--adopt`s, and appends later kit modules. No new domain SQL below `1000_`.

### D6 — Import `@kit/auth`

Products import; they do not port `example-api` auth glue.

- `createBetterAuth` is `@kit/auth/factory`, not the root barrel. Supplying `emailPort` also requires `emailConfig: { productName, fallbackLocale, resolveRecipientLocale }`.
- Drizzle tables are `@kit/auth/schema`. `drizzle-orm` is an optional peer. An API that imports `./schema`, `./factory` or `./repos/*` must declare it. The root barrel and `./react` stay drizzle-free.
- Env helpers on `@kit/auth` are required with the factory.
- `emailPort.send` runs only when Better Auth sends mail. Do not call `resolveEmailPort(env)` at factory construction. Wrap `send` so a missing `EMAIL_TRANSPORT` does not 500 `/health`.
- `onFirstSession` is supplied by the product. Welcome and invite mail stay `@kit/email`.
- Google admission, when the App opts in through [`google.admit`](../../../../packages/auth/README.md#admit-a-new-google-user), decides eligibility for new Google Users from verified claims. The Kit keeps the callback, the atomic User–Account write and the session. The hook reads product state; product writes do not join the identity write. Existing linking and public sign-up stay separate.

D6 does not move applied SQL into `packages/*/migrations`.

## Invariants

Products must not edit `packages/db/kit-schema/` or its journal copies in `apps/example-api/migrations/`. The manifest is a product file. A recorded set stays current: new catalog ids of that set are part of default sync. To leave a set, delete it from `sets`; applied rows stay.

## Rejected

Copying a kit `NNNN_*.sql` onto an existing product file of the same number; rewriting `d1_migrations`; renaming applied files; `--modules all` for routes the product does not mount; dual-editing kit auth glue; treating `packages/*/migrations` as the apply source.
