# Not the apply path

This directory has **no SQL**. It is **not** exported from this package.

SQL identity is catalog **module `id` + `kitSha256`**
(`config/kit/kit-schema-modules.json`). Products follow the [schema sync instructions](../../../docs/kit/kit-schema-sync.md).

The Kit SQL source is `packages/db/kit-schema/*` (ADR-0027 D9).
`apps/example-api/migrations/*` is the **dogfood wrangler journal**, with byte-identical copies.
Do **not** `wrangler d1 migrations apply` this directory.

Not here: `0017_flow_run_events.sql` lives in `packages/db/kit-schema/`, and the dogfood journal applies its copy.
