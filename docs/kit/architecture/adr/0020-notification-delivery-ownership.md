---
title: 'ADR-0020 — One stable-ID Workflow owns each Delivery'
status: accepted
normative: true
date: 2026-10-22
axial: false
summary: 'Stable-ID Workflow ownership for notification Delivery; Queue demo boundary'
---

# ADR-0020 — One stable-ID Workflow owns each Delivery

## Context

A queue can accept a message before the enqueue marker is written, so a missing marker is not proof the work was never accepted. Republishing can replace a job its durable owner already holds and reopen its budget, which [ADR-0018](./0018-durable-execution-ownership.md) forbids. A Workflow instance id is chosen at admission. Cloudflare refuses a second instance of that id while the first exists, including during terminal retention, but the id can be reused after retention. That justifies bounded reconciliation, not a permanent recreate loop. Delivery is not a plan run: it has its own params, guards and budget. The notifications core stays pure; the App owns bindings and entrypoints.

## Decision

One Cloudflare Workflow with a stable id owns each external Delivery, User or Organization destination. It runs the guards, the Channel call, retries and the result write. It does not publish to a queue. There is no notification queue, DLQ, finalization consumer or parking queue. The outbox intention is written in the same D1 batch as the Notification when one exists. After commit the App requests admission. Cron only requests bounded admission, observes the owner and purges; it never chooses a step or an effect. Plan runs keep their owner. This applies ADR-0018 to a new execution; it does not amend it. No `@kit/jobs` package is extracted for the demo queue alone.

Params are server-built from the persisted Delivery: Organization, kind and id only. The id mapping is stored with the intention and checked before use. A detected collision fails closed: no salt, new prefix, random fallback or overwrite opens a second execution. Deployments do not share Workflow resources.

Admission is distinct from Delivery status. The deadline is fixed at creation by the server clock and is never extended. Only positive native evidence proves admission. Reconcile with the same id for 24 hours. At the deadline without proof, admission becomes `expired` and the Delivery stays `pending`, with no invented provider failure. A `pending` status does not prove there is no owner. D1 is not a second retry authority.

The owner uses three native steps: admission, send, finalization. Send has at most five retries; finalization has its own budget and does not replay a checkpointed send. `sent` means accepted by transport, not received. An unknown interruption is retryable; permanence is not inferred from an error name. A retry hint above 86 400 seconds ends as `retry_after_exceeds_budget` instead of being clipped. A timeout is an interruption, not proof the provider accepted nothing. The 24-hour horizon is an admission window, not a receipt deadline.

Retention stays a Deployment setting, separate from the one-day admission horizon: a Notification at 90 days from `createdAt`, cascading its User Deliveries; a terminal Delivery at 30 days from `finishedAt`. `expired` admission is not a 30-day purge. Maintenance never deletes the Workflow instance to force a purge and never reuses a purged Delivery id.

## Rejected alternatives

Queue plus cron republish of missing markers. A Workflow that only enqueues a job. One-shot admission with no native recovery. A jobs package for the demo alone. A D1 retry loop, renewed ids or automatic restart.

## Invariants

- One stable id, one owner, no second execution while that id is retained.
- Absence of native proof is not absence of an owner; uncertainty after 24 hours stays visible.
- A checkpointed send is not repeated to repair a D1 write. Provider acceptance before the checkpoint can still duplicate.
- No content, address or raw provider response is stored in a step output or retry error.
