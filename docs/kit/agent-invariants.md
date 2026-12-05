# Agent constitution — invariants

This file is part of the root agent constitution. Preserve these invariants in kit and product work.

1. Grants are the sole maximum power. Plan and MCP permits may narrow, never expand, grants.
2. The runner executes a snapshot only; live plan edits do not re-arm in-flight runs.
3. Only the kit mints grants, from org module policy facts, never from client, plan body or agent self-description. The ceiling is registry tools declared `grantClass: 'mintable'`. Enforcement → [ADR-0005](architecture/adr/0005-flows-platform-agentic-workflows.md).
4. Ambient authority is default-deny: absent or empty permits with effectful tools fail closed. An `approve` step continues only with approval for its organization, run and task written by the principal-bound route; a Workflow event only wakes. Enforcement → [ADR-0005](architecture/adr/0005-flows-platform-agentic-workflows.md).
5. Every plan, run and agent tool call is org-scoped; no cross-org ambient registry.
6. Product domain stays out of `packages/**`. Each durable execution has exactly one durable owner supplied by a general-purpose runtime; do not hand-build durability. Ownership → [ADR-0018](architecture/adr/0018-durable-execution-ownership.md) criterion D2.
7. Agent tools are registry intersected with grants; this surface remains unbuilt until the agents layer. The intended dual-auth session or `sk_` surface is org-bound. `@kit/mcp` `effect` and `auth` in `packages/mcp/src/catalogue.ts` are conventions, never authorization; flows `grantClass` is an enforced ceiling.
