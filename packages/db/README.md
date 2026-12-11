# @kit/db

D1 database helpers, a SQLite test adapter and the Kit SQL source; it does not own application schema composition.

## Entry points

- `@kit/db`: D1 client and database utilities.
- `@kit/db/testing`: SQLite-backed D1 test adapter, migrated SQLite templates and D1 round-trip counter.
- `@kit/db/kit-schema`: the Kit SQL source directory and its read helpers, for Package tests.

## Kit SQL source

`kit-schema/` holds every module of the [schema catalog](../../config/kit/kit-schema-modules.json), byte for byte under its catalog file name; the catalog's `source_root` names it ([ADR-0027](../../docs/kit/architecture/adr/0027-product-omits-kit-apps.md) D9).
It is a source, never a Wrangler journal: Products compose it with [schema sync](../../docs/kit/kit-schema-sync.md), and `apps/example-api/migrations` applies byte-identical copies.
This Package holds the bytes, not the runtime ownership of their tables. Never edit a catalogued file: a Kit change ships as a new module.

Package tests read it through `kitSchemaFiles()` and `readKitSchemaSql(file)`, never through an App path.

## Composition

- Kit dependencies: none.
- Example consumers include `packages/auth`, `packages/comments`, `packages/flows`, `packages/notifications`, `packages/tasks`, and `apps/example-api`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0012-kernel-persistence-request-context.md).

## Guarded D1 batches

Use `prepareD1BatchAssertion(db, abortWhen)` to prepare a read-only SQL assertion without
executing it. Write `abortWhen` as a server-authored scalar Drizzle `sql` expression and
interpolate data as bound values. A trusted compiler that already returns SQL with positional
`?` placeholders can pass `sql.raw(predicate)` and its values as the third argument instead.
Do not mix bind styles in one assertion. Never take SQL structure from request data.

The assertion aborts on a true predicate; false or `NULL` passes. To require a condition to
be true, assert `condition IS NOT TRUE`. For a post-write cardinality assertion, place
`changes() <> 1` immediately after the write it checks. The assertion itself does not change
`changes()`. It is not a policy, an error code or a way to ask D1 to skip a write.

Use the same D1 binding to prepare every statement and call `executeD1Batch(db, statements)`.
The executor sends one ordered batch; the results include one native envelope per statement,
including each assertion. A typed binding retains its result metadata, such as `meta.changes`;
a binding with an opaque return type exposes only `success` and `results`. Keep dependent
segments contiguous, for example
[`planAdmitNotifications`](../notifications/README.md#composing-admission-with-app-writes).
Slice a segment by its statement count and its offset in the returned array, counting any
assertions before the segment but not including them in the slice.

A failed SQL assertion rejects inside the transaction, so D1 rolls back the batch. The executor
does not match error text, retry, or turn a database failure into a refusal or a successful no-op.
It rejects a missing batch method or unexpected result envelopes; a response or transport
failure is not proof of rollback. Apps still own authority, refusal results, audit, receipts and
replay, and must gate any successful no-op in SQL.

### Promotion decision

[go-silex/unkillable-kit#433](https://github.com/go-silex/unkillable-kit/issues/433):
promote only assertion preparation and positional execution. In the two Product call sites,
one guarded write records an audit and a replay receipt; the other records an audit and
returns a separate statement's refusal decision alongside the effect's own result. Replacing
their local assertion SQL and batch invocation leaves the predicate, order, classification and
replay in the App. In a disposable copy, 19 scoped Product tests passed both before and after the
replacement, including commit, guarded refusal, authorized replay, and storage-error rollback.
This is replacement evidence, not a rollout.

Keep raw `batch` for plain batches, including Organization provisioning in
[go-silex/unkillable-kit#437](https://github.com/go-silex/unkillable-kit/issues/437) and
conditional task/comment writes in
[go-silex/unkillable-kit#439](https://github.com/go-silex/unkillable-kit/issues/439).
Documenting the assertion SQL alone would leave the duplicated rollback idiom and implicit
result contract at the call sites. A tagged executor would add a second plan format and
require rules for filtering results and classifying errors that neither replacement needs.
The [native D1 test](src/sqlite-d1.test.ts) checks success, a stale revision, a failed assertion
after writes, and an unrelated database failure. The Example API composes the actual
[Notification admission plan](../../apps/example-api/src/test/notifications/admission-batch.test.ts)
with assertions outside the planned statements and checks success and deduplication.

## Migrated SQLite templates

Kit Apps and Products can opt in by passing their App's migration directory.
Build a template once and open a fresh clone for each test:

```ts
import { cloneSqliteTemplate, createMigratedSqliteTemplate } from '@kit/db/testing'

const template = createMigratedSqliteTemplate(migrationsDir, {
  seed(sqlite) {
    sqlite.prepare('INSERT INTO categories (name) VALUES (?)').run('general')
  },
})
const { sqlite, d1, close } = cloneSqliteTemplate(template)
try {
  // Use sqlite or the D1-compatible binding.
} finally {
  close()
}
```

The template applies `.sql` files in lexical order, then calls the optional synchronous seed,
which returns no value. `through` selects an inclusive migration filename; an unknown filename
throws.
Templates are cached per resolved directory, `through` value and seed callback identity.
Reuse the same callback to reuse its snapshot; use a different callback for different seed
data. Migration files and seed data must stay unchanged for the lifetime of that cache key.
Each clone has isolated data and foreign keys enabled. Call its idempotent `close()` when
finished; the template retains no open database handle.

## Measuring HTTP requests

Use `countD1RoundTrips` with a real or local D1 binding. After arranging the
fixtures and obtaining credentials on the original binding, wrap it for just
the request under test:

```ts
import { countD1RoundTrips } from '@kit/db/testing'

const measured = countD1RoundTrips(env.DB)
const response = await app.request('/api/profile', { headers }, { ...env, DB: measured.db })
expect(response.status).toBe(200)
measured.assertAtMost('GET /api/profile', 7) // Replace 7 with this fixture's measured count.
```

`measured.count` gives the observed count. One counter measures calls made
through its wrapped binding, including statements made through D1 Sessions;
it does not measure other bindings or asynchronous work after the assertion.
Use a fresh counter per request rather than including migration, fixture,
sign-in or verification queries in the ceiling.

See the [ceiling policy](../../docs/kit/testing.md#d1-round-trip-ceilings).

## Development

- Where to add: `src/index.ts` for D1 helpers; `src/test/sqlite-d1.ts` for the test adapter.
- Test: `bun run --filter @kit/db test`
- Typecheck: `bun run --filter @kit/db typecheck`
