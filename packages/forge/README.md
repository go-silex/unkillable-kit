# `@kit/forge`

Server-side client for the [unkill-forge](https://github.com/go-silex/unkill-forge) Directory Sync API: provision members, groups and memberships of one directory source. The HTTP contract is unkill-forge ADR-0001 § 3 (`docs/adr/0001-directory-sync-and-group-bindings.md`).

The package has no Product domain. It does not reconcile a directory, choose what to push or schedule anything; the App owns that.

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
