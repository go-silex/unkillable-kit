# `@kit/forge`

Server-side client for the [unkill-forge](https://github.com/go-silex/unkill-forge) Directory Sync API: provision members, groups and memberships of one directory source. The HTTP contract is unkill-forge ADR-0001 § 3 (`docs/adr/0001-directory-sync-and-group-bindings.md`).

The package has no Product domain. The App projects its own data into a snapshot of members and groups and decides when to sync; the package diffs and writes it.

## Create a client

```ts
import { createForgeDirectoryClient } from '@kit/forge'

const forge = createForgeDirectoryClient({
  manageOrigin: env.FORGE_MANAGE_ORIGIN, // e.g. https://manage.example.com
  providerId: 'team', // the directory-enabled OIDC provider ID, case-sensitive
  token: env.FORGE_DIRECTORY_TOKEN, // the source's DIRECTORY_<ID>_TOKEN value
})
```

| Option          | Meaning                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `manageOrigin`  | Origin only. HTTPS, or HTTP for `localhost`, `127.0.0.1` and `[::1]`.                                     |
| `providerId`    | 1–64 characters, percent-encoded in the path.                                                             |
| `token`         | Bearer syntax, at least 32 characters. Keep it in a Worker secret; it never appears in an error.          |
| `fetch`         | Optional `fetch` replacement, for tests or a service binding.                                             |
| `retryDelaysMs` | Wait before each retry. Default `[200, 1000]` (three attempts); at most 5 entries; `[]` disables retries. |
| `sleep`         | Optional wait function, for tests.                                                                        |
| `maxPages`      | Pages a `listAll*` walk may read. Default 1000.                                                           |

The client throws a `TypeError` for invalid options. It sends `Authorization` only to the configured origin and never follows a redirect.

## Operations

| Method                                                                                   | Request                                         |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `listMembers({ status?, cursor?, limit? })`                                              | `GET /members`                                  |
| `listAllMembers({ status?, limit? })`                                                    | every `GET /members` page                       |
| `upsertMember(subject, { name, email?, affiliation, status })`                           | `PUT /members/:subject`                         |
| `listGroups({ externalType?, status?, cursor?, limit? })`                                | `GET /groups`                                   |
| `listAllGroups({ externalType?, status?, limit? })`                                      | every `GET /groups` page                        |
| `listGroupMembers(externalType, externalId, { cursor?, limit? })`                        | `GET /groups/:externalType/:externalId/members` |
| `listAllGroupMembers(externalType, externalId, { limit? })`                              | every page of the same                          |
| `upsertGroup(externalType, externalId, { name, kind?, affiliation, slugHint?, status })` | `PUT /groups/:externalType/:externalId`         |
| `replaceGroupMembers(externalType, externalId, subjects)`                                | `PUT /groups/:externalType/:externalId/members` |
| `replaceMemberGroups(subject, groups)`                                                   | `PUT /members/:subject/groups`                  |

- A `list*` method returns one page and its `nextCursor`; pass it back with the same filters. `null` ends the list.
- A `listAll*` method is an async generator over every page. It fails with a `ForgeTransportError` `cursor_loop` when Forge repeats a cursor and `pagination_limit` after `maxPages` pages. Items already yielded stay yielded, so do not treat an interrupted walk as a complete inventory.
- Writes set the requested state. Omitting `email` clears the stored email. A replacement sends the whole set (up to 5,000 entries); `[]` clears it, and successive calls replace rather than append.
- Each path key is percent-encoded separately. The client refuses before sending a subject or external ID that Forge would refuse (empty, too long, NUL, ill-formed Unicode, `.` or `..`) and an invalid external type.
- Every response is validated against the documented shape with strict Zod objects. An undocumented field or value fails with a `ForgeTransportError` `invalid_response`.

## Reconcile a directory

```ts
import { ForgeError, reconcileForgeDirectory } from '@kit/forge'

const report = await reconcileForgeDirectory(forge, snapshot, {
  dryRun: false,
  externalTypes: ['unit'], // optional: the group types this snapshot owns
  // `operation` carries names and emails: log its kind, never the whole object.
  onError: (error, operation) =>
    log.warn('forge sync failed', {
      code: error instanceof ForgeError ? error.code : 'unexpected_error',
      kind: operation?.kind,
    }),
})
```

A snapshot lists every active member and group of the source, nothing else:

- `members`: `{ subject, name, email?, affiliation }`, each subject once.
- `groups`: `{ externalType, externalId, name, kind?, affiliation, slugHint?, members }`, each key once. `members` is a flat set of snapshot subjects of the group's affiliation; the App resolves any hierarchy first. Duplicates collapse; at most 5,000 subjects, and the replacement body within Forge's 256 KiB limit.

The snapshot is validated before any request: an invalid one throws a `TypeError` naming the path, never the value. The run then reads every member, group and needed member set, diffs, and sends only the writes that change something, in this order:

1. Create, update or reactivate members, so that member sets can name them.
2. Create, update (name, `kind`) or reactivate groups. `slugHint` is sent only on creation.
3. Replace the member sets that differ from the sets read, even when Forge would also drop a member through step 1 or 5, so a set converges when that member write fails. A reactivated group comes back empty. A set whose group write failed is not sent (`skipped`).
4. Archive active groups absent from the snapshot. With `externalTypes`, only groups of those types; every snapshot group must use one of them.
5. Remove active members absent from the snapshot. Pending and removed members are left alone. The removal keeps the stored name and email, cut or cleared when the directory API would refuse them.

| Report field        | Content                                                                     |
| ------------------- | --------------------------------------------------------------------------- |
| `planned`           | Every write of the diff, in order, as `{ change, operation }`.              |
| `applied`           | The writes Forge accepted. Empty on a dry run.                              |
| `members`, `groups` | Subjects and group keys by change: planned on a dry run, applied otherwise. |
| `warnings`          | `409 last_admin_protected`: Forge kept the last active admin.               |
| `errors`            | Every other failed or skipped write, with its `code`.                       |
| `counts`            | Number of planned and applied writes, warnings and errors.                  |

- `dryRun: true` sends no write and returns the same `planned` a real run would send.
- A run right after a successful one sends no write.
- A failed write is recorded, passed to `onError`, and the run continues; the next run retries whatever still differs. A protected admin is retried on each run until the snapshot keeps them or another admin exists.
- A failed read throws before any write: an interrupted inventory never drives archiving or removal.
- Writes are sequential; schedule full runs from a cron, not from a request.

## Incremental sync

Push a single change right after the App's own mutation, and keep the periodic reconcile to repair whatever a push missed. These helpers never throw or reject: they resolve `true` when Forge accepted every write and report each failure, including invalid input, to `onError`.

| Helper                                                            | Writes                                                                                                   |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `syncMemberChange(forge, { ...member, status })`                  | `PUT /members/:subject` with `active` or `removed`.                                                      |
| `syncGroupChange(forge, { ...group, status })`                    | `active`: the group, then its member set (skipped if the group write fails). `archived`: the group only. |
| `syncGroupMembers(forge, { externalType, externalId }, subjects)` | The group's whole member set.                                                                            |

`runForgeSyncBestEffort(waitUntil, task, onError)` starts `task` after the current turn, hands its settled promise to `waitUntil` and reports any throw or rejection to `onError`. A handler that throws or rejects is ignored.

```ts
await saveUnit(unit) // the App's own mutation
runForgeSyncBestEffort(
  (promise) => ctx.waitUntil(promise),
  () => syncGroupChange(forge, { ...projectUnit(unit), status: 'active' }, { onError }),
  onError,
)
```

## Errors

Every failure is a `ForgeError` with `operation` (the route template, never the concrete path), `status` (`null` without a response), `code` and `detail` (Forge's `error.message`, when present).

| Class                     | When                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `ForgeAuthError`          | `401`: missing, malformed or unknown token.                                                                 |
| `ForgeNotFoundError`      | `404`: unknown or disabled source, unknown route, missing member or group.                                  |
| `ForgeConflictError`      | `409` with a documented `code` (`forgeConflictCodes`), such as `last_admin_protected` or `group_archived`.  |
| `ForgeUnprocessableError` | `422`: unknown, inactive or other-source entries in a replacement set.                                      |
| `ForgeRequestError`       | Other `4xx` (`400 invalid_input`, `413`, `415`), or a key the client refuses (`status: null`).              |
| `ForgeTransportError`     | Network failure or `5xx` after the retries, unexpected status, invalid response, cursor loop or page limit. |

## Retries

Every operation is a `GET` or a set-state `PUT`, so the client retries network failures, including one while reading the response body, and `5xx` responses with the configured delays, then throws. It never retries a `4xx`, including `429`. A `network_error` carries no `cause`: a transport diagnostic may echo the request headers.
