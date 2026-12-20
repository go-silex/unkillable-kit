# @kit/db

D1 helpers, a SQLite test adapter and the Kit SQL source. It does not own application schema composition.

## Entry points

- `@kit/db`: D1 client and database utilities.
- `@kit/db/testing`: SQLite-backed D1 adapter, migrated templates, D1 round-trip counter.
- `@kit/db/kit-schema`: Kit SQL source and its read helpers, for Package tests.

## Kit SQL source

`kit-schema/` holds every module of the [schema catalog](../../config/kit/kit-schema-modules.json), byte for byte under its catalog file name ([ADR-0027](../../docs/kit/architecture/adr/0027-product-omits-kit-apps.md) D9). It is a source, never a Wrangler journal. Products compose it through the [product consumer contract](../../docs/kit/product-consumer-contract.md). Never edit a catalogued file: a Kit change ships as a new module. Package tests read it with `kitSchemaFiles()` and `readKitSchemaSql(file)`, never through an App path.

Caller rules: [ADR-0012](../../docs/kit/architecture/adr/0012-kernel-persistence-request-context.md).

## Guarded D1 batches

`prepareD1BatchAssertion(db, abortWhen)` prepares a read-only assertion and does not run it. Write `abortWhen` as server-authored scalar SQL and bind data as values. A compiler that already returns positional `?` placeholders may pass `sql.raw(predicate)` and its values as the third argument. Do not mix bind styles. Never take SQL structure from request data.

The assertion aborts when the predicate is true. False or `NULL` passes. To require a condition, assert `condition IS NOT TRUE`. For a post-write cardinality check, place `changes() <> 1` immediately after that write. The assertion does not change `changes()`. It is not a policy, an error code, or a way to skip a write.

Prepare every statement on the same D1 binding and call `executeD1Batch(db, statements)`. One ordered batch; one result envelope per statement, including each assertion. Keep dependent segments contiguous, for example [notification admission](../notifications/README.md#composing-admission-with-app-writes). Slice a segment by statement count and offset, counting assertions before the segment but not inside the slice.

A failed SQL assertion rejects inside the transaction, so D1 rolls the batch back. The executor does not match error text, retry, or turn a database failure into a refusal or a successful no-op. A missing batch method or an unexpected envelope rejects. A transport failure is not proof of rollback. Apps still own authority, audit, receipts and replay.

Keep raw `batch` for plain batches that need no assertion.

## Migrated SQLite templates

Pass the App migration directory to `createMigratedSqliteTemplate`. It applies `.sql` files in lexical order, then the optional synchronous seed. `through` selects an inclusive filename; an unknown name throws. Templates are cached per resolved directory, `through` value and seed callback identity. Reuse the same callback to reuse the snapshot. Migration files and seed data must stay unchanged for that cache key. `cloneSqliteTemplate` returns isolated data with foreign keys on. Call its idempotent `close()`.

## Measuring HTTP requests

After fixtures and credentials exist on the original binding, wrap it with `countD1RoundTrips` for the request under test only. The counter sees calls through that binding, including D1 Sessions. It does not see other bindings or work after the assertion. Use a fresh counter per request so migrations and sign-in stay out of the ceiling. Policy: [D1 round-trip ceilings](../../docs/kit/testing.md#d1-round-trip-ceilings).

## Development

- Where to add: `src/index.ts` for D1 helpers; `src/test/sqlite-d1.ts` for the test adapter.
- Test: `bun run --filter @kit/db test`
- Typecheck: `bun run --filter @kit/db typecheck`
