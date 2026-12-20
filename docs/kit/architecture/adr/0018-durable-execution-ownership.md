---
title: 'ADR-0018 — One durable owner per durable execution'
status: accepted
normative: true
date: 2026-10-18
amended: 2026-11-21
axial: false
summary: 'One durable owner per durable execution'
---

# ADR-0018 — One durable owner per durable execution

[ADR-0005 D2](./0005-flows-platform-agentic-workflows.md#d2--cloudflare-workflows) forbids reimplementing a durable engine, including when Workflows do not suffice. A Workflow on top of a runtime that already owns an execution would be two owners. A Product cannot amend the inherited rule.

## Decision

**D1.** Every durable execution, Kit or Product, has exactly one durable owner. No exception list. Forbidden: hand-built durability, and two owners for one execution.

**D2.** The owner is the general-purpose runtime that persists progress and resumes after interruption. It was not written for that Product. Kit or Product code composes at admission and inside steps (receipts, idempotency, audit) and may call the owner's API to deliver an event or request a retry. Only the owner wakes an interrupted execution.

A queue message is one step. Redelivery follows only an attempt that could not go on, and counts against the owner's retry and dead-letter policy. A Workflow `restart()` is not a retry.

Hand-built durability resumes from a progress record of its own, in Kit code, Product code, or a package extracted from either. Extraction does not make it a general-purpose runtime. Three forms:

- Continuation: an attempt that could go on ends by `retry()` or a deliberate throw so a later re-entry does work it left untried.
- Replacement: code starts a new execution, with a fresh retry budget, for work a record selects. Acknowledging and resending the same body is replacement. Automated forwarding, cron, a standing flag or a dead-letter cycle is replacement, not a redrive.
- Restart: code discards the owner's progress so a record decides what runs again. A governed-plan Workflow restart that resets deadline or wake-count bounds is forbidden. A person restarting a non-plan Workflow is a redrive.

A receipt that skips a repeated effect is not hand-built when the owner's own retry follows an attempt that could not go on, or when an at-least-once duplicate follows a prior success. A queue with retries and a dead-letter queue is an owner. Cron is a trigger, never an owner. No Kit gate checks this. Independent review of durable-ownership changes does, including a Product ADR under D5.

**D3.** Distinct executions may have different owners and may call one another. A governed plan run is always its own execution, under the D5 owner, whatever starts it.

**D4.** Steps, conditions and retry policy may sit on the owner's primitives, inside the D2 boundary.

**D5.** Governed plan runs: Cloudflare Workflows only ([ADR-0005](./0005-flows-platform-agentic-workflows.md) D2). Another owner requires a new Kit ADR. Job messages: Cloudflare Queues; the Product consumer sets retries and a dead-letter queue; Cron only triggers. Notification delivery: one Workflow per Delivery ([ADR-0020](./0020-notification-delivery-ownership.md)). Every other pairing is an accepted ADR under `docs/product/`.

## Non-claims

Choosing an owner proves nothing about authentication, isolation, authority, budget or effect safety. It is not a second consumer for an agents-layer gate.

## Rejected

Workflows as the only owner (two owners for a conversation already owned elsewhere). A closed exception list. A Kit allowlist of Product runtimes. Kit-specified Product security obligations in this record.
