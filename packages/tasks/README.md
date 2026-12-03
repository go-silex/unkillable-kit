# @kit/tasks

Incubating work item contracts, visibility and persistence; it does not own application authentication or product workflows.
See [ADR-0007](../../docs/kit/architecture/adr/0007-tasks-comments-kernel.md).

## Entry points

- `@kit/tasks`: task schemas, stages, visibility and links.
- `@kit/tasks/schema`: task database tables.
- `@kit/tasks/repos`: task repositories.

## Composition

- Kit dependencies: `@kit/db`, `@kit/types`.
- Known consumers: `apps/example-api`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0007-tasks-comments-kernel.md).
- Create links through `insertLink`: endpoint ownership, cycle checks per link kind and the
  single incoming parent rule are enforced at write time. Rejected links are not stored.
  This does not inspect or repair previously stored graphs.

## Development

- Where to add: `src/schema.ts` for contracts; `src/repos.ts` for persistence; `src/stages.ts` for stages.
- Test: `bun run --filter @kit/tasks test`
- Typecheck: `bun run --filter @kit/tasks typecheck`
