---
title: 'ADR-0019 — Notifications: rules, Inbox and external Delivery'
status: accepted
normative: true
date: 2026-10-22
axial: false
summary: 'Notifications: rules, Inbox, persistence and producer contracts'
---

# ADR-0019 — Notifications: rules, Inbox and external Delivery

## Context

Apps need an extractable notifications capability. The first consumers are task assignment and flow approval; Product notification types stay in Product apps. External delivery cannot be a queue: a missing enqueue marker does not prove the provider was never accepted, and republishing can replace a durable owner ([ADR-0020](./0020-notification-delivery-ownership.md), [ADR-0018](./0018-durable-execution-ownership.md)).

## Decision

`@kit/notifications` owns a pure registry, resolver and Channel contract, an email layout, and separate schema and repository exports. The App owns its registry, copy, source authorization, `notify`/`resolve`, HTTP, bindings and producer wiring. One Cloudflare Workflow owns each external Delivery. **Access first, then Inbox always, then external Channels.**

`orgId` is the Organization that owns the source, not the browser selection. Every recipient must be a real member of that active Organization; a typed Module also requires that recipient's effective Module read. Sender grants and support bypass never substitute. Membership and Module checks repeat at admission, Inbox access and every external attempt. The engine does not re-read the source ACL at Inbox read or delivery, so stored display parameters must be safe for that disclosure. Parameters are frozen JSON with no secrets, tokens, private comments or rendered HTML.

Inbox is admitted before and independently of external rules. No rule targets Inbox, and there is no `in_app` Delivery. V0 fan-out does not fall back, escalate or digest. Within each level the most specific rule wins (type, then category, then `all`); then a Deployment lock, else an Organization lock, else the first defined value in User, Organization, Deployment, type-default order. A User never locks. Email locked-on is invalid at every level and fails closed. `mandatory` is not in the V0 registry. Reset, magic-link and invitation mail stay on EmailPort, outside this engine.

Organization destinations are collective: one destination is one Delivery, including when there are zero Users. They are not Users, have no Inbox and do not borrow a Role. A Deployment locked-off rule is a ceiling; locked-on cannot invent a destination or bypass type opt-in.

The only Workflow input is a server-built `DeliveryRef` (`orgId`, `user` or `organization`, id). Each attempt rechecks current eligibility before send. The guarantee is durable at-least-once processing after successful admission, not exactly-once provider delivery. Admin rule and Slack destination mutations audit in the same commit as the write; User rule changes and read marks are not audited.

## Rejected alternatives

Sender or support grants as recipient authority. A notifications hub in `@kit/db`, or a provider-specific pure core. Implicit recipients, a notifications tool, or a producer callback whose exhaustion fails the business run. Queue recovery, custom leases, a one-consumer jobs package, or an exactly-once provider claim.

## Invariants

- Denied access creates neither a Notification nor a Delivery.
- Inbox does not depend on external Channel success, and fan-out never replaces it.
- Email locked-on is rejected at write and fails closed if a bad row is already stored.
- Workflow authority is the server-built reference only; a terminal or expired identity is never recreated.
- A Platform Role is never an implicit recipient. A cursor is not authorization.
