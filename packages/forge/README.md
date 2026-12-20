# @kit/forge

Server-side client for the [unkill-forge](https://github.com/go-silex/unkill-forge) Directory Sync API (ADR-0001 § 3 in that repository). No Product domain: the App projects a snapshot and decides when to sync; the package diffs and writes it.

`createForgeDirectoryClient({ manageOrigin, providerId, token })`. `manageOrigin` is an origin only: HTTPS, or HTTP for `localhost`, `127.0.0.1` and `[::1]`. `providerId` is case-sensitive, 1–64 characters. `token` is bearer syntax of at least 32 characters, kept in a Worker secret, and never appears in an error. Invalid options throw `TypeError`. `Authorization` goes only to the configured origin; redirects are not followed. Default `retryDelaysMs` is `[200, 1000]` (three attempts), at most five entries; `[]` disables retries. `listAll*` stops after `maxPages` (default 1000).

Writes set the requested state. Omitting `email` clears it. A replacement sends the whole set (at most 5,000 entries); `[]` clears it; later calls replace, they do not append. The client refuses, before sending, a subject or external ID Forge would refuse, and an invalid external type. Responses are strict Zod objects; an extra field is `ForgeTransportError` `invalid_response`. A `listAll*` walk that repeats a cursor or exceeds `maxPages` fails after yielding items already seen. Do not treat that walk as a complete inventory.

## Reconcile

`reconcileForgeDirectory` validates the snapshot before any request. Invalid input throws `TypeError` naming the path, never the value. The snapshot lists every active member and group of the source, nothing else. Group members are a flat set of snapshot subjects of that affiliation; the App resolves hierarchy first. Duplicates collapse. The replacement body must stay within Forge's 256 KiB limit.

A failed read throws before any write, so a partial inventory never archives or removes. Writes are sequential; schedule full runs from a cron, not a request. Order: members, then groups (`slugHint` only on creation), then member sets that differ (a reactivated group returns empty; a set whose group write failed is `skipped`), then archive active groups absent from the snapshot, then remove active members absent from the snapshot. With `externalTypes`, only those types are archived, and every snapshot group must use one of them. Pending and removed members are left alone.

`dryRun: true` sends no write and returns the same `planned` list. A run right after a successful one sends nothing. A failed write is recorded, passed to `onError`, and the run continues. `409 last_admin_protected` is a warning and is retried until the snapshot keeps that admin or another admin exists. Log `operation.kind`, never the operation: it carries names and emails.

## Incremental sync

`syncMemberChange`, `syncGroupChange` and `syncGroupMembers` never throw or reject. They resolve `true` only when every write was accepted, and report each failure, including invalid input, to `onError`. An `active` group change writes the group, then its member set (skipped if the group write fails); `archived` writes the group only. Keep a periodic reconcile for pushes that never ran.

`runForgeSyncBestEffort(waitUntil, task, onError)` starts `task` after the current turn, hands its settled promise to `waitUntil`, and reports a throw or rejection to `onError`. A handler that throws or rejects is ignored.

## Errors and retries

`ForgeError.operation` is the route template, never the concrete path. `status` is `null` without a response. Subclasses: `ForgeAuthError` (401), `ForgeNotFoundError` (404), `ForgeConflictError` (409, `forgeConflictCodes`), `ForgeUnprocessableError` (422), `ForgeRequestError` (other 4xx, or a key refused before send), `ForgeTransportError` (network or 5xx after retries, invalid response, cursor loop, page limit).

Every call is `GET` or set-state `PUT`. The client retries network failures, including one while reading the body, and `5xx`, then throws. It never retries a `4xx`, including `429`. `network_error` has no `cause`: a transport diagnostic may echo request headers.
