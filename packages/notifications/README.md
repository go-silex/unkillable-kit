# @kit/notifications

Definitions, rule validation, resolution, rendering, and separate D1 schema and repository exports. It does not own application delivery orchestration. Caller rules: [ADR-0019](../../docs/kit/architecture/adr/0019-notifications-rules-inbox-and-delivery.md).

Exports: `@kit/notifications`, `@kit/notifications/schema`, `@kit/notifications/repos`.

## Composing admission with App writes

`planAdmitNotifications` and `interpretAdmitResults` place notification admission in the same D1 batch as App writes. The planner takes the raw `KitD1Database`, an `AdmissionBatch` and owner identities, validates them, and returns bound statements and parallel `kinds` without executing. Use the same binding for planning and the batch. Do not copy the statements or run them outside that batch.

Keep planned statements contiguous and in order. For each User the Notification insert precedes its User Delivery inserts; Organization Delivery inserts follow all Users. That order keeps `changes()` valid. Do not interleave other writes inside the plan.

After a successful batch, pass `interpretAdmitResults` exactly the planned statement results, in order, one `{ results: rows }` entry per kind. Exclude App and guard results. The offset follows the batch API's returned results, not its input steps. A length mismatch is an error. Returned IDs are newly created rows only. An active-identity conflict is a successful no-op; a hard constraint aborts the batch.

The App owns live producer and recipient authorization, including source ACL. When that can change concurrently, enforce it in the same batch. Planning is not authorization. Request Workflow admission for new Deliveries only after commit. `admitNotifications` still runs admission on its own.

## Restricting Inbox read marks

`markRead(db, scope, { id?, now }, selection?)` accepts an optional `InboxReadSelection` (`{ sql, params }`). The three-argument call is unchanged. The fourth argument is trusted server code, never request data or an HTTP body.

`sql` must be one self-contained read-only SELECT returning exactly one Notification ID column. It may begin with `WITH` or `WITH RECURSIVE`. It must not depend on an outer alias, inject a top-level CTE, end with a terminator, or contain another statement. Use anonymous `?` placeholders and D1-bindable `params` in order. Bind request values; do not interpolate them. Named, numbered and unfilled Drizzle placeholders are unsupported.

Kit embeds the selection in one UPDATE and intersects it with Organization, User, readable Module, unread scope, and `id` when supplied. The selection can only narrow that scope. This is not an SQL sandbox: the guarantee assumes a well-formed trusted selection. Kit sets only `readAt` and returns how many rows were newly marked. Zero is not an authorization verdict. Malformed shapes fail closed. SQL and bind errors propagate; there is no unrestricted retry.
