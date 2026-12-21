# @kit/flows

Incubating governed plan and run primitives; it does not own application workflow wiring. See [ADR-0005](../../docs/kit/architecture/adr/0005-flows-platform-agentic-workflows.md).

## Entry points

- `@kit/flows`: plan checking, authority and snapshot primitives.
- `@kit/flows/schema`: flow database tables.
- `@kit/flows/repos`: plan and run repositories.
- `@kit/flows/run`: run execution and persistence helpers.

## Composition

- Kit dependencies: `@kit/db`.
- Known consumers: `apps/example-api`, `apps/example-web`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0005-flows-platform-agentic-workflows.md).

## Invariants

These extend the cross-cutting invariants in [`AGENTS.md`](../../AGENTS.md#invariants):
Organization isolation, fail closed (grants are the maximum power; permits only narrow them), one durable owner and generic packages.
Read them before designing, implementing, reviewing or operating plans, runs, grants, permits, approvals, snapshots, agent tools, registries or MCP metadata.
Enforcement → [ADR-0005](../../docs/kit/architecture/adr/0005-flows-platform-agentic-workflows.md).

1. **Snapshot only.** The runner executes a snapshot only; live plan edits do not re-arm in-flight runs.
2. **Kit-minted grants.** Only the Kit mints grants, from Organization module policy facts, never from the client, a plan body or an agent's self-description. The ceiling is registry tools declared `grantClass: 'mintable'`; flows `grantClass` is an enforced ceiling.
3. **Approvals and wake-ups.** An `approve` step continues only with an approval for its Organization, run and task, written by the principal-bound route. A Workflow event only wakes a run; it never authorizes.
4. **Agent tools.** Agent tools are the registry intersected with grants; this surface remains unbuilt until the agents layer. The intended dual-auth session or `sk_` surface is Organization-bound. `@kit/mcp` `effect` and `auth` in `packages/mcp/src/catalogue.ts` are conventions, never authorization.

## Development

- Where to add: `src/check.ts` for plan checks; `src/repos/` for persistence; `src/run/` for execution.
- Test: `bun run --filter @kit/flows test`
- Typecheck: `bun run --filter @kit/flows typecheck`
