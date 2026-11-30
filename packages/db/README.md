# @kit/db

D1 database helpers, a SQLite test adapter and the Kit SQL source; it does not own application schema composition.

## Entry points

- `@kit/db`: D1 client and database utilities.
- `@kit/db/testing`: SQLite-backed D1 test adapter and D1 round-trip counter.
- `@kit/db/kit-schema`: the Kit SQL source directory and its read helpers, for Package tests.

## Kit SQL source

`kit-schema/` holds every module of the [schema catalog](../../config/kit/kit-schema-modules.json), byte for byte under its catalog file name; the catalog's `source_root` names it ([ADR-0027](../../docs/kit/architecture/adr/0027-product-omits-kit-apps.md) D9).
It is a source, never a Wrangler journal: Products compose it with [schema sync](../../docs/kit/kit-schema-sync.md), and `apps/example-api/migrations` applies byte-identical copies.
This Package holds the bytes, not the runtime ownership of their tables. Never edit a catalogued file: a Kit change ships as a new module.

Package tests read it through `kitSchemaFiles()` and `readKitSchemaSql(file)`, never through an App path.

## Composition

- Kit dependencies: none.
- Known consumers: `packages/auth`, `packages/comments`, `packages/flows`, `packages/notifications`, `packages/tasks`, `apps/example-api`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0012-kernel-persistence-request-context.md).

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
