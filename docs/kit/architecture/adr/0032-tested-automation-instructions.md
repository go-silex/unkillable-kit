---
title: 'ADR-0032 — Tested automation instructions: immutable history, bounded trials, pinned selection'
status: accepted
normative: true
date: 2026-12-14
axial: false
summary: 'Tested automation instructions: immutable history, capped trials, pinned selection'
---

# ADR-0032 — Tested automation instructions

## Context

An Organization may tailor the instructions an Automation follows without a Product release. Three failures follow if each Product improvises that: an untested edit goes live, a retry reads different instructions than the admitted attempt, and each entry point spends trials without a shared ceiling. The rules are generic state over the App's D1 plus one inference call. The Product keeps its data, ACL, prompts, human confirmation and publication.

## Decision

`@kit/instructions` is the package. This record is its promotion basis ([ADR-0001](./0001-primary-axis-packages-compose-apps.md)). Every operation takes one scope: an Organization id from the authorized server context ([ADR-0026](./0026-request-authorization-kit-core.md)), never from a body, and an Automation key. Another scope reads as absence. The Kit authorizes nothing.

The App declares each Automation in server code: a stable key, an inference profile and positive ceilings, and a Product default version plus content. Content is non-empty UTF-8 of at most 16 384 bytes. No operation accepts a profile, ceiling or default body from the caller. A revision is immutable: Kit-minted id, sequence, parent head, content, origin, actor id and time. Append commits only when the expected head is current, in one batch. The same content twice is two revisions. Append never activates and never carries trial evidence. A default copy is an ordinary untested revision.

A trial spends one of five per Organization per UTC day, across every Automation and entry point on that D1. Ceilings come from the definition. The day is the reservation instant on the server clock. Success evidence exists only when the Kit ran the attempt and the App's validator accepted it. Failed trials are not refunded. The preview exists only in that successful result and is never stored or logged. A storage failure after the reservation exists is `TRIAL_UNCONFIRMED`, not a silent success.

Activation commits only when the revision and its success evidence are in scope, the expected selection version is current, and the target is not already active. The version starts at 0 and only increases. Rollback is an activation of an earlier tested revision. After the first activation the scope always has an Active revision. Returning to the Product default is a new copy, a trial, then an activation.

Admission pins, under a caller-chosen key reused by every retry, the Active revision at commit or, if none, the current default version. Resolution reads that pin, never the live selection or head. A missing pin is `pin-not-found`; the Kit never substitutes. Pins do not mint grants and do not change `@kit/flows`. The caller's existing durable owner carries the key ([ADR-0018](./0018-durable-execution-ownership.md)). The schema is the opt-in catalog set `instructions`, not `core`.

## Rejected alternatives

Editing instructions in place. Clearing the selection to restore a default. Letting the App record trial success. A quota per entry point, or refunding failed trials. Falling back to the latest revision when a pin is missing. Running a trial as a governed plan. Keeping previews as evidence. Resuming an interrupted trial under a second owner.

## Invariants

- History is append-only. Evidence binds to one revision, not to equal content.
- One Organization, one daily trial count. Instructions are prompt text, never authority.
- A retry of an admission resolves the same content after edit, switch, rollback or default change.
- Kit writes commit whole or not at all. Results, refusals and logs carry no instruction, prompt or output, except the read and pin resolution that return stored content, and the successful trial's own preview.
