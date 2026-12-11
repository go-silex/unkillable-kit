---
title: 'ADR-0008 — Kit schema identity is module id + hash, not example-api NNNN'
status: accepted
normative: true
date: 2026-08-19
amended: 2026-12-11
axial: false
supersedes_notes: >
  2026-11-21: D4 restates the 2026-11-14 `core,audit` fresh default as the
  current rule and drops its set-to-file table; the catalog is the only list.
  No decision changed.
  2026-11-30: ADR-0027 tranche 0 — D3, the anti-pattern and the non-goal name
  `packages/db/kit-schema/*` as the Kit SQL source; the example-api journal keeps
  byte-identical copies.
  2026-11-30: go-silex/unkillable-kit#388 — the problem, D4 and the consequences
  say which copy holds the SQL bytes: the catalog names files under
  `source_root`, a new Kit module is written in the source, then copied into
  the journal, and Products edit neither. No decision changed.
  2026-12-11: D6 adds the optional Product Google admission decision
  (go-silex/unkillable-kit#666).
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/product-consumer-contract.md
  - docs/kit/playbooks/start-product.md
  - docs/kit/kit-schema-sync.md
summary: 'Kit schema identity by module id + hash'
---

# ADR-0008 — Kit schema identity is module id + hash, not example-api NNNN

Extends [ADR-0001](./0001-primary-axis-packages-compose-apps.md): apps compose `@kit/*`; they do not clone `example-api` as a product.

Operator how-to: [`docs/kit/kit-schema-sync.md`](../../kit-schema-sync.md).

## Problem

Do not treat `apps/example-api` as all three of these roles:

| Role                | What it is                                  | What products inferred                   |
| ------------------- | ------------------------------------------- | ---------------------------------------- |
| **Dogfood app**     | Kit prove-out (routes, seed, UI)            | “Copy this tree to start”                |
| **Applied D1 SSoT** | Live SQL in `apps/example-api/migrations/*` | “Those `NNNN_` numbers are kit versions” |
| **Clone template**  | Accidental scaffold                         | Hand-copy 0001–0008, then domain at 0009 |

That inference is false. **D1’s journal is the filename.** Wrangler records `0009_….sql`; you cannot reuse a number, cannot rename applied history, cannot “fix” a collision by editing `d1_migrations` in prod.

For example, a product might copy migrations 0001–0008, use 0009 onward for its domain, and later need a kit migration numbered 0009. Copying that kit file into the same journal would collide with the existing local migration number.

Code clone has the same shape: `example-api/src/lib/better-auth.ts` (`createBetterAuth`, `first_login` hook, email-port) is **app glue**, not a package. Products that copied it port the file on every kit merge.

The Kit SQL source is `packages/db/kit-schema/`; the `example-api` journal holds byte-identical copies, not the source (D3).

## Decision

### D1 — Compose, do not clone

Happy path: new `apps/<product>-api` that **imports `@kit/*`**. `cp -R apps/example-api` is last resort, not day-0.

| Do                                                | Do not                                                 |
| ------------------------------------------------- | ------------------------------------------------------ |
| New product API app + import packages             | Clone `example-api` as the product                     |
| Sync kit SQL via `scripts/kit/kit-schema-sync.ts` | Hand-copy `example-api/migrations` then domain at 0009 |
| Last-resort clone: `--adopt` immediately          | Keep dual-editing the copy forever                     |

Last-resort **must** `--adopt` then never add **new** domain SQL in `0001`–`0999`. Frozen history stays; new domain starts at `1000_`.

### D2 — Schema identity = module `id` + sha256

Identity is **not** the example-api filename.

| Fact                                        | Where                                                                            |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| Module `id` + source path + `kitSha256` pin | Catalog `config/kit/kit-schema-modules.json` (kit)                               |
| sha256 of **kit source bytes**              | Catalog pin; verified at sync against live catalogued file                       |
| Local filename in the product app           | Manifest `apps/<product>-api/kit-schema-manifest.json` (product-owned, new file) |

Product local names are free (`0021_kit_rate_limit_audit.sql`). The journal may differ from the kit’s `0010_rate_limit_audit.sql`; the **hash** must match the kit source.

Manifest JSON keys (sync script): `modules.<id>.kitSha256`, `modules.<id>.productFile`.

### D3 — Catalog identity and applied SQL

| Tree                                 | Status in this ADR                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `config/kit/kit-schema-modules.json` | **Identity SSoT** — module `id` + `kitSha256`                                                                            |
| `apps/example-api/migrations/*`      | **Dogfood Wrangler journal**: catalogued files byte-identical to the source; not the hash source                         |
| `packages/db/kit-schema/*`           | **Kit SQL source**: sync hashes these bytes; never a Wrangler `migrations_dir`                                           |
| `packages/*/migrations/*`            | **README only** — sketches removed; not the product apply path or hash source. Gate: `bun run wrangler-migrations:check` |

`@kit/auth` does **not** export `./migrations/*`. The product apply path is `kit-schema-sync` (catalog) into `apps/<product>-api/migrations`.

### D4 — Sync is append-only

Omitted `--modules` selects `core,audit` for a new manifest and records them. For an existing manifest it selects `core` plus the recorded `sets` and never silently adds `audit`.
`audit` owns `rate_limit_buckets`, which a mounted Better Auth throttle requires: a `core`-only database returns 500 on every non-exempt Better Auth request.
Explicit `--modules` and `--adopt` record selected sets; when `sets` is absent it is migrated once from recorded ids and canonical headers.
An explicit list omitting a recorded set fails if catalog ids in that set are missing from `modules`, naming those ids. Delete the set from `sets` to opt out. `--adopt` fails closed when an unclaimed file matches an unselected set.

```text
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts --app apps/<product>-api [--modules core|all|<sets>]
```

| Case        | Rule                                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Default     | omitted `--modules` = `core,audit` for a new manifest; `core` ∪ manifest `sets` otherwise                                          |
| Opt-in sets | every other catalogued set; first opt-in is `--modules core,<set>`                                                                 |
| `all`       | Every catalogued module at that run, recorded into `sets` — **not** the default; do not use it for sets the product does not mount |
| Write       | Append a **new** local file + manifest row                                                                                         |
| Never       | Rewrite an applied file · reuse a local `NNNN` · edit `d1_migrations`                                                              |
| Hash change | If a **published** module `id` changes bytes → **fail**. Add a **new** `id` (new source file). Do not mutate the old id            |

The catalog `config/kit/kit-schema-modules.json` maps each set to its ids and their files under `source_root` (`packages/db/kit-schema/`), which the `example-api` journal copies byte for byte under the same names; this ADR keeps no copy.

### D5 — Product SQL numbering

| Kind                      | Band                                   | Rule                                                                                                                          |
| ------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Greenfield** after sync | Kit local `0001`–`0999` (`NNNN_kit_*`) | Product domain starts at **`1000_`** (gap)                                                                                    |
| **Existing clone**        | Domain already below `1000_`           | **Freeze** that history. `--adopt` core. Later kit modules **append** with available local numbers. New domain at **`1000_`** |
| Last-resort `cp`          | Applied 0001–0008 (or more)            | `--adopt` immediately; no new domain SQL below `1000_`                                                                        |

### D6 — Code glue is importable (`@kit/auth`)

Products **import**; they do not port `example-api/src/lib/better-auth.ts`.

| Piece                                                                           | Where                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createBetterAuth({ database, secret, baseURL, emailPort?, emailConfig?, … })`  | `@kit/auth/factory` (not the root barrel — SPA/MCP stay free of `better-auth`); when supplying `emailPort`, also supply `emailConfig: { productName, fallbackLocale, resolveRecipientLocale }`                                                      |
| Drizzle BA tables                                                               | `@kit/auth/schema` — `drizzle-orm` is an **optional peer** of `@kit/auth`. The product API that imports `./schema`, `./factory`, or `./repos/*` must declare it (`example-api` already does). Root barrel and `./react` stay drizzle-free.          |
| Env helpers (`getBetterAuthSecret`, `betterAuthBaseURL`, cors, signup, cookies) | `@kit/auth` — **required** with the factory (min-32 + placeholder denylist also runs inside `createBetterAuth`)                                                                                                                                     |
| Magic-link + reset send via EmailPort                                           | Optional `emailPort` on `@kit/auth/factory` (`sendMagicLinkMail` / `sendResetPasswordMail`), with required `emailConfig: { productName, fallbackLocale, resolveRecipientLocale }` when the port is supplied. Omit the port to skip those plugins.   |
| `first_login` hook                                                              | `@kit/auth` `onFirstSession` / `createFirstSessionAfterHook` — product supplies the audit insert (`tryFirstLogin`). Its `audit_events` table ships in the `audit` set, which a product that mounts Better Auth always syncs (Opt-in sets row above) |
| Welcome / invite mail                                                           | already `@kit/email` `build*EmailText` + app `resolveEmailPort`                                                                                                                                                                                     |

`example-api/src/lib/better-auth.ts` is a thin **Env adapter** (dogfood): maps Worker env → factory opts + lazy `emailPort` + `onFirstSession`. It is the mapping example, not a second factory. Do not `cp` it as the BA implementation.

`emailPort.send` runs only when BA sends mail. Do **not** call `resolveEmailPort(env)` at factory construction — that 500s every request (including `/health`) when staging/prod lacks `EMAIL_TRANSPORT`. Wrap: `emailPort: { send: (input) => resolveEmailPort(env).send(input) }, emailConfig: { productName, fallbackLocale, resolveRecipientLocale }`.

When an App opts in through [`google.admit`](../../../../packages/auth/README.md#admit-a-new-google-user),
the App decides eligibility for new Google Users from verified claims. The Kit keeps the
Google callback, atomic User–Account write, and Better Auth session with the identity
owner. This replaces pre-creating Users merely to test eligibility. The hook reads
product state; product writes and invitation consumption do not join the identity write.
Existing User linking and public sign-up policy remain separate.

SQL identity is still D1–D5 (this ADR). D6 does **not** move applied SQL into `packages/*/migrations`.

## Consequences

- Second product compose (ADR-0001 test) does not fork D1 numbers.
- The Kit can add 0009+ modules: it writes their bytes in the source `packages/db/kit-schema/` and copies them unchanged into the `example-api` journal. Products already on 0009-domain still append via sync.
- Manifest is an allowed product file (zero-edit free). Products **must not** edit the Kit SQL source in `packages/db/kit-schema/` or its journal copies in `apps/example-api/migrations/`.
- A set that was never recorded in manifest `sets` is not a “stay current” obligation. A set that is recorded is: new catalog ids of that set are part of default sync. To leave a set, delete it from `sets` (applied module rows stay; new ids of that set are not applied).

## Anti-patterns

| Anti                                                                                                               | Why                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Copy kit `0009_*.sql` into a product that already has `0009_*.sql`                                                 | D1 journal collision                                                                                                          |
| Rewrite `d1_migrations` in prod (or any applied DB)                                                                | History is the database                                                                                                       |
| Rename applied migration files to “make room”                                                                      | Same — journal = filename                                                                                                     |
| `--modules all` / port `demo_items` · flows · tasks “to stay current” when the product does not mount those routes | Records those sets in `sets` (dead schema + merge noise). Leaving one later is a `sets` edit, not a narrower `--modules` list |
| Dual-edit kit `better-auth.ts` (or kit migrations) in the product                                                  | Forever-conflicts; import `@kit/auth/factory`                                                                                 |
| Treat `packages/*/migrations` as applied SSoT                                                                      | README only; catalogued hashes come from `packages/db/kit-schema`                                                             |

## Non-goals

- Implementing product domain SQL in the kit
- Moving the applied journal: `example-api` keeps it, and ADR-0027 moved only the hash source
- Editing any product tree from the kit
