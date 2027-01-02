# Changelog

New entries go under `Unreleased`. A release moves them under a `<component>/vX.Y.Z` section; tagged sections are not rewritten. Start a bullet with `**Product action:**` when Products must act because of a migration, an API or behaviour change, or new required configuration.

## Unreleased

## unkillable-kit/v0.42.0 — 2027-01-02

- **Product action:** [Check the starting pin](docs/kit/product-consumer-contract.md#starting-from-an-older-pin)
  before upgrading. Older pins need `unkillable-kit/v0.41.0` first. The Bash launchers for
  CI install, worktree setup and teardown, and schema sync are gone. Use their `.ts` counterparts
  from the root with `bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install`.
  Take the inherited `worktree.setup`, keep your `worktree.copy` entries and check your own
  `commands.worktree_teardown` separately: the stack check does not compare it. The upgrader
  refreshes the Dependabot header. After a manual merge, [regenerate the scan](docs/kit/product-consumer-contract.md#product-dependabot-configuration)
  with `configure-product-dependabot.ts` instead of the CommonJS launcher.
  Replace sourced branch and SHA guards with the [deploy commands](docs/kit/deploy-verify.md#branch-guard).
  Export any guard inputs set in the script and stop on failure (`|| exit` without `set -e`).
  The pre-install Bun version reader is unchanged (unkillablecompanies/unkillable-kit#308).
- An App can limit its tracked OpenID sessions from the time the person authenticated at the issuer,
  not from its own sign-in: opened on day 29 of 30, it has one day left, and a silent check does not
  extend it. Opt-in with `oidcSignIn: 'tracked-auth-time'` and `authenticationLifetimeMs`: Apps that
  use it sync and apply the `oidc_session_auth_time` schema set (`0047_oidc_session_auth_time.sql`)
  after `oidc_sessions`; others, including those on `'tracked'`, are unchanged. `client.start` accepts
  `{ reauthenticate: true }` to ask for a new authentication
  ([adoption and rollback](packages/auth/README.md#limit-sessions-from-the-time-of-authentication),
  unkillablecompanies/unkillable-kit#1170).

## unkillable-kit/v0.41.0 — 2027-01-01

### Auth

- **Product action:** With `loginAddresses: { enabled: true }`, a password reset now sends mail only
  when it names the User's current primary address. A verified secondary, including the former
  primary after a promotion, gets the same neutral response as an unknown address and no mail; it
  still signs in by password, magic link and linked Google Account. Update App help text and
  support guidance that tells Users to request a reset with any verified address. No setting,
  schema or migration change; Products that leave the option off need no change
  ([sign-in and recovery](packages/auth/README.md#sign-in-and-recovery-through-a-verified-address),
  go-silex/unkillable-kit#1089).
- `@kit/auth/oidc-client` adds an optional confidential OpenID client for Worker Apps: pinned
  issuer, exact callback URL, PKCE S256 and an allowed local return destination. It returns a
  verified identity to an App policy and creates no User, session or grant. It requires the
  `openid-client` peer; Apps that do not import it are unchanged
  ([OpenID client](packages/auth/README.md#openid-client-opt-in),
  go-silex/unkillable-kit#1042).
- An App can bind a verified OpenID subject to one existing User with
  `@kit/auth/repos/oidc-bindings`, and open its own session for that User with
  `@kit/auth/oidc-sign-in` and `createBetterAuth({ oidcSignIn: true })`. A subject never links by
  email, moves between Users or signs in a disabled User. Opt-in: Apps that use it sync and apply
  the `oidc_subjects` schema set (`0044_oidc_subjects.sql`) first; others are unchanged.
  Subjects issued by Google are refused; use native Google sign-in for them
  ([sign in an existing User](packages/auth/README.md#sign-in-an-existing-user),
  go-silex/unkillable-kit#1043).
- With the opt-in OpenID provider, discovery, signing-key reads and client-authenticated code
  exchanges no longer spend the sign-in budget of the people behind an address. Exchanges are
  limited per authenticated client, public reads and refused exchanges per address; interactive,
  session and e-mail limits are unchanged.
- **Product action:** `auth` is now required in the `throttleBetterAuthRequest` input, with or
  without the OpenID provider. An App that mounts Better Auth without `createBetterAuthHandler`
  passes the handle that serves the request, or typecheck fails. Others need no change
  ([OpenID server requests](docs/kit/auth-abuse-response.md#openid-server-requests),
  go-silex/unkillable-kit#1129).
- An App can bound how long it relies on a session opened from an OpenID sign-in, revalidate it with
  the issuer without showing a page, and receive back-channel logout notices. A notice closes one
  browser's session or all earlier sessions of the subject; it never suspends the User or touches API
  keys and grants. Opt-in with `oidcSignIn: 'tracked'`, `@kit/auth/oidc-session` and
  `@kit/auth/oidc-logout-receiver`: Apps that use them sync and apply the `oidc_sessions` schema set
  (`0045_oidc_sessions.sql`) first and install the `jose` peer; others are unchanged
  ([revalidate sessions](packages/auth/README.md#revalidate-sessions-and-receive-logout),
  go-silex/unkillable-kit#1044).
- Existing Users can enroll passkeys and sign in with them. Opt-in with
  `createBetterAuth({ passkeys: createPasskeys({ rpName, origin }) })` from `@kit/auth/passkeys`:
  Apps that use it sync and apply the `passkeys` schema set (`0046_passkeys.sql`) first and install
  the `@better-auth/passkey` peer; others are unchanged. The App supplies the screens and the
  recovery policy ([passkeys](packages/auth/README.md#passkeys-opt-in),
  go-silex/unkillable-kit#1106).

### Slack

- An App can make Slack User links one to one within an installation with
  `createSlack({ exclusiveUserLinks: {} })`. The write that saves the link then also checks the
  flow, the User's session and membership, and an optional App `guard`. Handle the new
  `link_authority_lost` and `link_conflict` codes when you opt in; code that lists every
  `SlackErrorCode` must add them. Without the option, links behave as before. No migration
  ([guarantees](packages/slack/README.md#guarantees)).

### Tasks and items

- Switching Organizations clears the selected task without discarding its comment draft.
- Editing the catalogue refreshes filtered and unfiltered lists. Item and User searches now
  treat `%` and `_` as literal characters, not wildcards.
- **Product action:** `@kit/tasks` no longer defaults an omitted `CreateTaskInput.done` to `false`.
  Apply the selected stage's completion hint when `done` is absent, or pass `false` explicitly to
  keep a task open. To clear a task's scope, send both `scopeKind` and `scopeId` as `null`.
  Clearing just one now fails validation.
- **Product action:** Check the result of `updateTask` from `@kit/tasks/repos` before applying
  side effects. It returns the stored board and stage, or `null` if the task was not found in
  the Organization or the resulting stage does not belong to the board.
- The example API rejects task moves that leave the stage on another board, even during
  concurrent edits, and item updates with a whitespace-only label. Both return 400 without
  applying the patch.

### User directory and forms

- A failed first load no longer shows a count of zero on the dashboard or admin pages.
  Invitation expiry dates use the selected language.
- Staff can search and page through the directory even when they belong to more than 100 Organizations or share them with more than 100 Users. Only Users in shared Organizations are listed.
- If the next page fails to load, the directory keeps the current rows and lets you retry that page.
- A failed save no longer shows duplicate error notifications. Field errors stay next to the affected fields.

### Runs and integrations

- A plan with an optional field explicitly set to `undefined` now survives a JSON round trip
  without a digest mismatch. Slack delivery attempts appear in the same counter as email attempts.
- A saturated exception exporter no longer uses up the next report's quota.
- Run details show `Started` rather than `Unknown` while a task is in progress.
- A storage failure during a retried read no longer marks the tool itself as failed.
- If an HTTP 200 inference response is interrupted, the connector reports `MALFORMED_ANSWER`. An instruction trial stops rather than retrying with unknown token usage.
- Slack history no longer repeats a reply returned in both the channel and a thread on the same page. Long mentions preserve whole characters and escaped entities at the cutoff.

### MCP

- `@kit/mcp/hosted` adds the optional, deny-only `authorizeAdmission`: an App applies its current
  policy to a User and client right before a new OAuth grant is created or replaced, with or without
  a consent page. A refusal or an unavailable answer redirects to the client with a standard error
  and leaves earlier grants usable. Omitted, nothing changes
  ([hosted shell](packages/mcp/README.md#hosted-shell), go-silex/unkillable-kit#1167).

### Product checks

- Moving a file between protected paths no longer hides the source deletion. Local changed-App coverage also considers the original path of a moved file.

### UI

- `NavUser` keeps non-ASCII initials. Vertical toggle groups respond to the up and down arrow
  keys. An unsupported gallery language or viewport falls back to a valid preview.
- `CommandPalette` and `ChangelogView` call `scrollIntoView` directly. Product tests that render
  them in a DOM without this method, such as jsdom, must stub it; browsers and happy-dom are
  unaffected (go-silex/unkillable-kit#1068).
- `bun run gallery` also writes `.gallery/guidance.md`: the resolved visual values and their
  sources, layout and component slots, Skin gaps and links to previews, for coding agents
  (go-silex/unkillable-kit#805).

### Observability

- `decideApplicationAlerts` in `@kit/production-alerts/application` returns the decisions of the
  scheduled application alerts as typed data, with the next checkpoint to persist, so a Worker can
  apply its own delivery policy. It needs no Slack setting and never writes or sends. The scheduled
  evaluator, its stored state and its messages are unchanged
  ([structured decisions](docs/kit/observability.md#scheduled-application-alerts-opt-in),
  go-silex/unkillable-kit#1016).
- `purgeExpiredTelemetry` in `@kit/otel/repos` accepts an optional `earlyEvents` SQL relation, so an
  App can expire log events it no longer needs before their Organization's retention, in the same
  bounded purge. Without it the purge is unchanged
  ([early event expiry](packages/otel/README.md#early-event-expiry-opt-in),
  go-silex/unkillable-kit#1022).
- Scheduled application alerts now fail before writing or sending when `targets` changed and the
  tick would skip windows; an operator must then intervene. Late ticks with the same targets still
  catch up as before
  ([scheduled application alerts](docs/kit/observability.md#scheduled-application-alerts-opt-in)).
- `createOtelIngestApp` in `@kit/otel/hono` accepts an optional `select.omitLogAttributes` rule that
  names top-level attributes to leave out of a kept log's stored JSON. The event, its columns and
  the response counts stay the same; names that alerts and trace links read are refused. Omitted
  values cannot be recovered. Without the rule nothing changes, and there is no migration
  ([record selection](packages/otel/README.md#record-selection-opt-in),
  go-silex/unkillable-kit#1123).
- **Product action:** with an Organization's content capture off, `@kit/otel` now stores attribute
  text only under metadata names the Kit recognizes or the App declares; any other text is removed,
  nested or malformed JSON included. Before upgrading, declare each custom text attribute your
  views, `select` rules or alerts read with
  `createOtelIngestApp({ textMetadata: defineTextMetadata({ … }) })`: text dropped at ingestion
  cannot be recovered. Error text is stored as `[redacted]`, in `error_message` too, so error
  counts do not change; group errors by `error_type`. Rows already stored are not rewritten. No
  database setting, schema or migration change; Organizations with capture on are unchanged
  ([privacy](packages/otel/README.md#privacy)).
- **Product action:** with content capture off, declare with `defineTextMetadata` each text
  attribute your rules, views or early expiry read as a failure, such as `error_reason`: under an
  undeclared name, refused text leaves no trace. `@kit/otel` now stores a top-level object or array
  emptied under a recognized name as `{}` or `[]`, so it no longer reads as absent, and drops
  attributes whose name holds a recognizable credential. A declared `identifier` holds up to 192
  characters instead of 128; list items and fixed values stay at 128
  ([privacy](packages/otel/README.md#privacy)).
- **Product action:** with an Organization's content capture off, `@kit/otel` no longer names a log
  event after a `name` attribute whose text it masks, such as a sentence; that event is stored as
  `log`. If your views, `select` rules or alerts match such a name, send a stable `eventName` or
  `event.name` instead. Stored rows are not rewritten
  ([log event names](packages/otel/README.md#log-event-names)).

### Dependencies

- Refresh compatible Bun dependencies: TanStack Table 9.3.3, Vite 8.4.5 and
  `@cloudflare/workers-types` 5.20261216.1 (replaces go-silex/unkillable-kit#998). TanStack Table
  now resolves `use-sync-external-store` to 1.7.0, already at the root of the lockfile, instead of
  its nested 1.6.0 copy. Bun types stay at 1.4.5, the pinned Bun version.
- Move the Kit from Hono 4.13 to Hono 5.0.5 and `@hono/zod-openapi` to 1.6.5, which ships the
  Zod locale fix itself, so the Kit patch of that package is gone. `@kit/auth` and `@kit/otel`
  now require `hono` 5 as a peer. Better Auth sessions stay valid: Better Auth signs its own
  cookies, so Hono's new signed-cookie format does not reach them. `fastmcp` and the MCP SDK
  stay on Hono 4, now 4.13.28, so an MCP Worker bundles both versions.
- **Product action:** Move every Product App that depends on `hono` to `^5.0.5` and a pinned
  `@hono/zod-openapi` to 1.6.5, then run `bun install` and `bun run typecheck`. An App left on
  Hono 4 next to the Kit packages gets type errors, and requests that use an API key,
  Impersonation or hosted dispatch can answer 500.
- **Product action:** In Product code, follow what Hono changed from
  v4 to v5 ([migration guide](https://github.com/honojs/hono/blob/main/docs/MIGRATION.md)). Check
  route and guard paths that contain `*`: a `*` inside a segment (`/x*y`) no longer matches as a
  wildcard, a middle segment that is only `*` matches exactly one non-empty segment, and an
  optional parameter right after a wildcard is refused. A final `/*` still covers every path below.
- **Product action:** Set again any cookie written with `hono/cookie` `setSignedCookie`: those
  issued before the upgrade are rejected.
- **Product action:** Type `c.req.json()`, which now returns `unknown`, and handle `undefined`
  values from `c.req.query()` without a key. A non-`Error` throw now reaches `onError`, and
  `c.json(undefined)` throws. Import runtime adapters such as `hono/bun` from `@hono/*`, and
  replace the removed `app.mount()`, `c.req.routePath` and `c.req.matchedRoutes`.
- **Product action:** In an `@kit/mcp/hosted` `register` callback, `server.getApp()` is still a
  Hono 4 app. A middleware imported from `hono` or a Kit package no longer type-checks there:
  write it inline in that callback. Do not move it to the Product's own app, which never receives
  the `/mcp` requests.

### Tooling

- Rerunning `kit-upgrade` after it stopped past the merge commit now finishes the Product scan
  refresh and `zero-edit` instead of reporting `already up to date`. On a commit the Product already
  contains, the command now runs `zero-edit`. If that fails at the recorded `upstreamCommit`, it
  refreshes the scan, which needs the repository identity, and checks again; otherwise it stops
  ([Pulling kit upgrades](docs/kit/product-consumer-contract.md#pulling-kit-upgrades),
  go-silex/unkillable-kit#1147).
- Ready Kit PRs to `main` that match the [browser workflow](docs/kit/testing/phased-tooling.md)
  now run Chromium. Merge on Green waits for the check and re-evaluates on success.
  Products keep their own optional journeys (go-silex/unkillable-kit#641).
- **Product action:** On upgrade, take the Kit's `worktree.setup` command in `.dev/stack.yml`,
  drop `commands.worktree_setup` and keep your `worktree.copy` additions. Older checkouts can
  still call the Bash script ([stack map](docs/kit/product-consumer-contract.md#stack-map-devstackyml),
  go-silex/unkillable-kit#308).
- **Product action:** If your inherited pin lacks `kit_only`, use the incoming upgrader
  instead of the Product's old command, which would keep Kit-only files
  ([first adoption](docs/kit/product-consumer-contract.md#starting-from-an-older-pin),
  go-silex/unkillable-kit#1145).
- **Product action:** With health targets in `config/product/deploy-verify.json`, the Deploy gate now
  promotes a commit only once every target serves the one already on `deploy/<branch>`. It waits up to
  `timeoutMinutes`, then fails and holds. Check that no build watch path skips a listed Worker, sync
  the default branch before `staging`, and use the new `past_unserved_sha` dispatch input when a
  commit can never be published. The gate job runs on `ubuntu-latest` instead of `ubuntu-slim`.
  Promotions without health targets are unchanged
  ([held promotion](docs/kit/deploy-cloudflare.md#held-promotion); go-silex/unkillable-kit#1121).
- PR merges and release preparation no longer interpret a closing keyword inside a word
  such as `unresolved`, `hotfix` or `préfixes` as an instruction to close an issue.
- `kit-upgrade --ref <tag|commit>` upgrades a Product to a published release, or to any commit
  reachable from `upstream/main`, instead of the latest `upstream/main`. It reads local refs only:
  run `git fetch upstream` first. It also works with `--check`. Without `--ref`, the script still
  fetches and targets the latest `upstream/main`
  ([Pulling kit upgrades](docs/kit/product-consumer-contract.md#pulling-kit-upgrades)).

- `create-product` gives every new Product an editable visual identity in
  `config/product/identity/`, optionally from a DESIGN.md (`--design`) or a local Skin (`--skin`,
  `--skin-adapter`). It checks them before changing the clone. Web Apps read the generated
  projection, and a surface added later can use the same source
  ([visual identity](docs/kit/playbooks/create-product-day0.md#visual-identity)). Existing Products
  are unchanged.

- A `CI` run that takes more than 300 seconds, queueing and cleanup included, now gets one warning
  even if each job is shorter. It appears in the Merge on Green run, in the new `ci-duration` job,
  and never changes a verdict or a merge. Cost: one short `ubuntu-slim` job per completed `CI`
  attempt ([CI runtime budget](docs/kit/testing/ops-model.md#ci-runtime-budget);
  go-silex/unkillable-kit#1007).

- A Product push no longer runs the Kit's own self-tests. When the tooling lane is selected, the
  pre-push hook runs the 21 live probes, the two merge-gate suites and the five opt-in capability
  suites. What selects or skips the lane, `validate:full`, the upstream guard and the secret scans
  are unchanged, and so are Kit pushes
  ([local lanes](docs/kit/testing.md); go-silex/unkillable-kit#939).

## unkillable-kit/v0.40.0 — 2026-12-24

### Slack

- `@kit/slack/huddles` exposes the verified end of a completed huddle as `endedAt`, in Unix
  milliseconds like `startedAt`, in the proof from `inspect` and the document from `read`. The
  document reflects the last check before the text request. A later change may go undetected if
  Slack omits it from the response. No new scope or request is needed
  ([personal huddle access](packages/slack/README.md#personal-huddle-access)).
- **Product action:** `read` now requires `endedAt` in the approval and refuses one that lacks it or
  differs. For each stored approval without it, call `inspect` again and renew the approval; do not
  fill in the end yourself. Code that builds a `HuddleApproval`, `HuddleProof` or `HuddleDocument`,
  test fixtures included, must add the field.

### Dependencies

- Update Wrangler to 4.176.0 with regenerated Worker declarations for every Kit Worker
  (go-silex/unkillable-kit#931). The new declarations add `QuotaExceededError` and make the
  `TextDecoder` options optional; no type is removed. Kit Worker configuration is unchanged.
  The `@kit/auth` and `@kit/db` tests move to Miniflare 5.20261216.0, the version this Wrangler
  uses.
- **Product action:** If a Product Worker App commits its Wrangler declarations and checks them
  with `wrangler types --check`, run `bun run types` in that App after the upgrade and commit the
  result. Apps scaffolded by the Kit generate their declarations before each `typecheck`.
- Refresh the Kit Bun dependency group: Base UI 1.10.0, Lucide React 1.94.0,
  tw-animate-css 1.5.0, TanStack Query 5.108.9, TanStack Markdown 1.2.3, Vite 8.4.4,
  FastMCP 4.30.39, `@cloudflare/workers-oauth-provider` 1.5.0, TypeScript 7.1.2, Turbo 2.11.17,
  Knip 6.57.0 and playwright-core 1.66.1 (replaces go-silex/unkillable-kit#946). The `@kit/mcp`
  peer range for `@cloudflare/workers-oauth-provider` stays `^1.4.2`. Bun types stay at 1.4.5, the
  pinned Bun version.
- `typecheck:reference` reports a divergence only when `tsc` and `bun check` disagree on success.
  TypeScript 7.1 exits with 2 on type errors where 7.0 exited with 1.

### Tables

- `ActivatableTableRow` now also forwards the `detail` and position of the click to the row
  action. `detail` was always 0 before, so an App could mistake a click on the row for a keyboard
  activation.

## unkillable-kit/v0.39.1 — 2026-12-23

### Tables

- `@kit/ui` adds `ActivatableTableRow`: a click on a table row, outside its other controls, triggers
  the link or button the row marks `data-row-action`. The Example App task list uses it: the task
  title is now a button, and the row is no longer a keyboard stop
  ([UI kit exports](docs/kit/ui-kit.md#exports)).

## unkillable-kit/v0.39.0 — 2026-12-23

### UI

- **Product action:** while a `ConfirmationDialog` action runs, both buttons are `aria-disabled`
  instead of natively `disabled`, so focus stays in the dialog. Update any test or selector that
  relies on `disabled`.
- **Product action:** an overlay opened inside another one now ignores its `container` and mounts with
  its parent. If you pass `container` to a nested `AlertDialogContent`, `AlertDialogPortal` or
  `DialogPortal`, check the styles and tests that expect to find it in that element.
- `ConfirmationDialog` always focuses Cancel first, even when its content has a link. A late success
  no longer closes a dialog opened again since; a late failure still calls `onError`.
- `ConfirmationPrompt` is a controlled confirmation for Apps that track the action themselves. It
  can stay dismissable while pending and supports non-destructive actions. `ConfirmationDialog` and
  the `FormOverlay` discard prompt now use it.
- `DialogContent`, `SheetContent`, `FormOverlay` and both confirmations accept a portal `container`;
  the default is unchanged. `data-form-overlay`, `data-confirmation-prompt` and the
  `form-overlay-*` slots give stylesheets stable targets
  ([confirmations and forms](docs/kit/ui-kit.md#confirmations-and-forms)).

### MCP

- **Product action:** a catalogue tool that fails with a public infrastructure error now returns
  `{ code, message }` in `structuredContent` and as JSON text, with `isError: true`, on stdio and
  hosted transports. Clients can read `INVALID_ARGUMENTS`, `UNAUTHORIZED`, `BAD_CONFIG`,
  `UNREACHABLE`, `UNAVAILABLE` or `INTERNAL_ERROR` without parsing the message. Update any code
  that matches the former text, and any test that expects the `execute` registered by
  `registerAll` to throw: it now resolves to that result. Invalid arguments no longer list the
  failing fields. Input is now parsed once, not twice, before `execute`, which matters to a
  schema whose validation has a side effect or whose transform is not idempotent. `toolRefusal`
  payloads are unchanged, and so is `tools/list`, except that a root schema with `.meta({ id })`
  may be wrapped in `allOf`
  ([tool results and errors](packages/mcp/README.md#tool-results-and-errors),
  go-silex/unkillable-kit#984).

### Forms

- `@kit/ui` adds `FieldControl`: it wires a label, a single control and a hint or error message,
  including the control `id`, `aria-describedby` and `aria-invalid`
  ([UI kit exports](docs/kit/ui-kit.md#exports)).

## unkillable-kit/v0.38.0 — 2026-12-23

### Inference

- `@kit/infer` `complete` now returns an optional `finish` (`InferFinish`): `stop` or `length`
  from the first choice's `finish_reason`. It is absent when the reason is missing, null,
  malformed or unrecognized; treat absence as unknown, never as a normal stop. Text, tokens,
  fallback, failure codes and the flows `infer` port result are unchanged
  (go-silex/unkillable-kit#910).

### Lint

- **Product action:** `biome.json` now enables the Biome 2.6 Wave 1 safety rules at `error`
  (Drizzle delete/update without `where`, non-Error promise rejections, import cycles,
  undeclared dependencies, TanStack Query and React pitfalls, focused or skipped tests, test-hook
  order, `noParameterAssign`, `noEnum`). Run `bun run lint` after the Kit upgrade and fix the
  findings in Product code. The example Apps
  also enforce `routes ↛ repos` in `import-boundary` (R8) and ban native `<select>` in
  `apps/example-web`; Product Apps are not affected (go-silex/unkillable-kit#888).
- To mitigate Root core timeouts, lint temporarily stops flagging floating promises,
  misused promises and `await` on non-thenables (`noFloatingPromises`, `noMisusedPromises`,
  `useAwaitThenable`). Check these cases in review. Restore the rules when hosted Kit and
  Product runs with them enabled meet the Root core budget (go-silex/unkillable-kit#590,
  go-silex/unkillable-kit#953).
- **Product action:** `import-boundary` rule R4, which forbids importing `cloudflare:workers` and
  `cloudflare:email` in browser Apps, now covers `apps/starter-web-shell` and every `apps/*-web`,
  not only `apps/example-web`. If one of your web Apps imports either module, move that code to a
  Worker (go-silex/unkillable-kit#966).

### Documentation gates

- **Product action:** the Kit no longer tracks `.claude/settings.json`, and it is no longer a
  protected path. Keep editor and assistant settings local, or commit your own copy as a
  Product-owned file after the upgrade. Retired with it: the Markdown line and file-size ratchet
  (`config/kit/doc-hygiene-baseline.json` and the `--init-baseline`/`--regenerate-baseline`
  flags of `check-doc-hygiene.ts`) and the `check:bar-ssot`/`test:bar-ssot` checker
  (`scripts/kit/check-bar-ssot.ts`, `scripts/kit/test-check-bar-ssot.ts`,
  `scripts/kit/lib/bar-ssot-push-fixture.ts`). Remove any call to those commands or flags from
  Product scripts. `doc:check` still fails on broken internal links, a missing index, an
  unindexed non-ADR Kit document, a bare issue reference, invalid ADR frontmatter or a stale ADR
  index; `docs/kit/architecture/index.md` is the only ADR list (go-silex/unkillable-kit#897).
- **Product action:** Kit documentation paths retired by the documentation split
  (go-silex/unkillable-kit#889): `docs/kit/agent-invariants.md` is replaced by the invariants in
  `AGENTS.md` and the [flow invariants](packages/flows/README.md#invariants), and
  `docs/kit/architecture/design-notes/0021-slack.md` by ADR-0021. Update links to them in
  Product-owned docs such as `docs/product/AGENTS.md`. In a Product-owned `.dev/stack.yml`
  copied from the Kit, point `standards.issue_management` at `docs/agents/issue-tracker.md` and
  `standards.contributing` at `CONTRIBUTING.md` (go-silex/unkillable-kit#901).
- In a Product tree, `doc:check` keeps failing on broken links in Kit-owned Markdown, including
  links into omitted Kit Apps, a missing `AGENTS.md` or `README.md`, an unindexed non-ADR Kit
  document and a missing `.dev/stack.yml` target. It no longer runs the ADR frontmatter and ADR
  index checks, the bare issue reference check or `release-prepare.ts`, and `adr:index` no longer
  rewrites the Kit ADR index. A checkout without the Product marker, a Kit fork included, still
  runs all of them, now through `doc:check:kit`. A Product's own CHANGELOG grammar stays opt-in
  through `--check-changelog --product`
  ([ADR-0034 D3](docs/kit/architecture/adr/0034-public-kit-contract-vs-internal-delivery-tooling.md#d3--surgical-split-of-documentation-and-code-hygiene-gates),
  go-silex/unkillable-kit#883).
- A Product inheritance marker that exists but cannot be read, for example behind a directory
  without search permission, no longer counts as absent: `adr:index`, `doc:check` and every
  other reader of `resolve-tree-identity.ts` stop with `cannot read inheritance` instead of
  treating the checkout as the Kit and rewriting the Kit ADR index. Only a missing marker means
  no marker (go-silex/unkillable-kit#921).

### Design

- Install, compare, update or remove a pinned local Skin. Adoption requires the preview's ID,
  detects local changes and publishes the whole copy at once. Builds need no source repository;
  return to committed versions through Git (go-silex/unkillable-kit#800).

### CI

- Quality jobs, coverage parts and `ci` are now cancelled at eight minutes instead of five. The
  target stays 300 seconds: `ci` emits one warning for each job of the run that lasted longer,
  without changing the result. It replaces the coverage part margin warning
  (go-silex/unkillable-kit#958).

- Tooling spreads its checks across jobs using recent hosted Kit timings. The Kit now runs
  the two longest Root gate suites on separate jobs and starts fewer processes for coverage
  self-tests. The checks, job counts and timeouts are unchanged (go-silex/unkillable-kit#590).

- **Product action:** hosted Product CI no longer runs the Kit's own self-tests. When the Tooling
  lane is selected, it runs the 21 live probes and, unless the pull request is eligible for
  `product-compat`, the two merge-gate suites, on two shards instead of four. If the Product uses
  release preparation, deployment promotion, staging pins, deployment verification or production
  alerts, add the matching suites to its validation script in the upgrade pull request
  ([opt-in capability suites](docs/kit/testing/ops-model.md#opt-in-capability-suites)). Local
  `validate:tooling`, Kit CI and the `ci` check are unchanged (go-silex/unkillable-kit#938).

- **Product action:** the root scripts `smoke:quickstart`, `test:e2e:ci` and
  `test:e2e:design-system` are removed. If Product scripts or workflows call them, use the direct
  commands in [Browser E2E](docs/kit/testing/ownership.md#browser-e2e). The Kit E2E workflow keeps
  its triggers, jobs and Kit-only selection (go-silex/unkillable-kit#936).

- `tsconfig-orphans:check` lists the compiler inputs of four projects at a time instead of one,
  which shortens the serial part of Root core and local `validate:full`. Every project is still
  listed and validated; verdicts and refusals are unchanged (go-silex/unkillable-kit#590).
- Sped up `test:product-root-gate` and `test:root-gate` without reducing assertions, coverage
  floors, or production gate checks: concurrent native fixture/local suites and parallel 7/8
  partition verification in `product-root-gate.test.ts`, concurrent independent probes in
  `root-gate-env.test.ts`, cached single-process Git fixture templates and single-fixture
  `refuseCoverageListing` in `root-gate.test.ts`, and updated `toolingSeconds`/`wideTasks`
  shard packing (go-silex/unkillable-kit#590).
- The live Product probes have one inventory, `scripts/kit/root-gate-product-probes.ts`, apart
  from shard layout. The Root gate refuses a `validate:tooling` recipe that lacks one, instead of
  running the remaining tasks, and the Better Auth probes no longer read that recipe
  (go-silex/unkillable-kit#935).

- When `scripts/kit/select-tooling.ts` selects the Tooling lane, eligible hosted Product pull
  requests run the `product-compat` subset of `validate:tooling` (21 tasks, including root
  tool-config checks, live gallery previews, live preflight tests, live launch-tested scanners
  `test:stack-contract`/`test:doc-hygiene`/`test:bun-version`, and all five Better Auth probes
  under ADR-0027) across two shards instead of all 58 tasks across four shards (skipped Tooling
  runs zero shards; `select-tooling.ts` is not modified; working-tree Coverage enrollment now
  enforces fatal UTF-8 and the 64 MiB cap on App manifests while committed-blob `hasAppManifestAt`
  requires an exact regular UTF-8 blob within 64 MiB). Kit mode,
  synthetic Product-mode outer proof, `workflow_dispatch`, `bun.lock`, `.github/dependabot.yml`,
  root tool configs, App manifests, `.gitattributes`/`.gitmodules`, coverage/lock configs, Kit
  upgrades, symlinks, omission or exception edits, and invalid or out-of-scope carried exceptions
  plan the full recipe, which go-silex/unkillable-kit#938 reduces to the Product contract in
  hosted Product CI
  ([ADR-0024 D5](docs/kit/architecture/adr/0024-root-single-quality-gate.md#d5--producers-join-and-adr-0023),
  go-silex/unkillable-kit#584).

- The Merge on Green comment preflight logs one fixed reason when a comment fails validation:
  `wrong-pr`, `not-a-receipt` or `untrusted-issuer`. Which comments wake an evaluation is
  unchanged (go-silex/unkillable-kit#933).

- Merge on Green holds a granted pull request that GitHub tracks in a stack instead of reporting
  it as unreadable. The diagnostic names the stack number and the operator procedure: run
  `gh stack unstack <number>`, then dispatch Merge on Green on the default branch; retargeting
  alone does not dissolve a stack. The gate never unstacks or merges asynchronously, because
  unstacking changes every pull request in the stack; exact-head receipts are unchanged
  ([merge residual](docs/kit/testing/ops-model.md#merge-residual-github-free-private),
  go-silex/unkillable-kit#541).

### Observability

- `createOtelIngestApp({ select })` lets a Product keep or exclude each normalized log record and
  metric point before storage, per Organization, through synchronous predicates. Excluded records
  count in OTLP `partialSuccess`, excluded points get D7 loss markers, a failing predicate stores
  nothing, and spans are never selected. Without `select` nothing changes
  ([ADR-0030 D8](docs/kit/architecture/adr/0030-otel-otlp-ingestion.md#d8--opt-in-record-selection-for-logs-and-metric-points),
  go-silex/unkillable-kit#877).

- Scheduled application alerts read the evaluated windows with their own budget, newest first,
  apart from the regression history: points of several releases during a gradual rollout can no
  longer leave the current window incomplete and unalerted. A truncated history still makes its
  windows incomplete, so no release comparison is drawn across it
  (go-silex/unkillable-kit#858).

### MCP

- `createHostedMcpWorker` accepts an optional `instructions` string that the hosted MCP
  endpoint returns as `result.instructions` on `initialize`, in JSON and SSE responses alike.
  Guidance for the client model only, never authorization. Omitted, `initialize` is unchanged
  byte for byte; every other reply is unchanged either way (go-silex/unkillable-kit#863).
- **Product action:** when `createHostedMcpWorker` has no `refreshTokenTTL`, an OAuth grant now
  expires after 90 days without use instead of 30 days after its code exchange. Each refresh
  restarts the period, so a client in use stays connected and no absolute cap bounds a stolen
  refresh token. Existing grants follow the new rule from their next refresh. If your Product keeps
  revocation or denial records for a limited time, keep them more than 90 days, or a revoked grant
  could work again. An explicit `refreshTokenTTL` is still a fixed lifetime that no refresh extends;
  to adopt the default, remove it and update any consent text that names the old duration.
- An OAuth grant revoked through the hosted MCP worker now stays revoked: the worker records the
  revocation in `OAUTH_KV` and refuses the grant and its tokens from then on. A revocation that
  cannot be recorded fails instead of answering success, and so does a new authorization that
  cannot revoke the grant it replaces. No Product change or migration is needed;
  the [storage limits](packages/mcp/README.md#known-oauth-storage-limits) still apply.

### Auth

- `endOidcUserSessions(auth, userId, sessionIds)` ends only the listed sessions, so a logout
  decided earlier and finished in deferred work leaves a later sign-in active. Calls without
  `sessionIds` are unchanged (go-silex/unkillable-kit#948).

### Email

- The Cloudflare transport sends a plain address when the sender has no display name
  (go-silex/unkillable-kit#978).

### Dependencies

- **Product action:** Kit workflows move `actions/create-github-app-token` from 3.4.0 to 3.5.0
  (go-silex/unkillable-kit#929), so `kit-upgrade` stops before the merge. Establish the effective
  `CI_APP_ID` mode with the Kit's [CI App setup](docs/kit/ci-app-setup.md#trust-and-setup), then
  complete the [manual Kit sync](docs/kit/product-consumer-contract.md#pulling-kit-upgrades)
  (“For a new token pin…”).
- Refresh the Kit Bun dependency group: oxc-parser 0.163.0, Lucide React 1.92.0, React
  types 19.3.4, Vite 8.4.3, FastMCP 4.30.35 and Cloudflare Workers types 5.20261211.1
  (replaces go-silex/unkillable-kit#862).

## unkillable-kit/v0.37.4 — 2026-12-18

### Observability

- New opt-in `@kit/observability` package exports handled server exceptions and browser errors
  as `kit.exception` OTLP/HTTP JSON logs with a closed error type, a stable fingerprint and no
  message, stack, URL or user data. Browsers report through a session-guarded relay and never
  hold an ingestion key. The Example Apps capture nothing until configured; Products see no
  change (go-silex/unkillable-kit#841).
- Opt-in request tracing: `@kit/observability/server-trace` and `/browser-trace` correlate a
  browser request, its Worker handler and explicit database and outbound child spans under one
  W3C trace id, export them as bounded OTLP/HTTP JSON traces and link captured exceptions to
  their span. Incoming context is validated, sampling and attribution stay on the server and
  `traceparent` goes only to approved origins, on requests that do not follow redirects. Only
  Kit-owned calls are traced: `trace.fetch` on the server and the new `@kit/api-client` `trace`
  option in the browser; `fetch` is never wrapped. `@kit/otel` keeps log records' trace links and
  `listOtelEvents` filters on `traceId`. Nothing changes until configured
  ([request tracing](docs/kit/request-tracing.md), go-silex/unkillable-kit#843).
- `@kit/otel` keeps a log record's `deployment.environment.name`, `kit.fingerprint` and
  `kit.runtime` ahead of its trace link when `maxAttributesBytes` truncates `attributes_json`, so a
  traced `kit.exception` stays counted by scheduled application alerts under a small cap
  (go-silex/unkillable-kit#853).
- `@kit/observability/diagnose` offers an opt-in, advisory diagnosis of one grouped
  `kit.exception` incident through `@kit/infer`: a likely cause, a confidence, a verification
  step and, only when the group fingerprint confirms it, a code location from a server-owned
  allowlist. The model picks closed values; the Kit words the hypothesis and the step. It sends no source, stack, message or user data, requires a non-logging profile,
  bounds calls and tokens, and never acts on the answer. Nothing calls it by default
  ([incident diagnosis](docs/kit/observability.md#incident-diagnosis-opt-in),
  go-silex/unkillable-kit#842).

### Production alerts

- `compareReleases` compares error rates and latency for one Organization, service and environment
  across a release change, from versioned aggregates or a server-recorded release transition.
  Sparse, partial, mixed-version or contradictory evidence never counts as a regression or a clean
  result. Opt-in: the existing evaluator and Worker are unchanged
  ([release regression comparison](docs/kit/observability.md#release-regression-comparison),
  go-silex/unkillable-kit#839).
- `@kit/production-alerts` exports an opt-in incident policy: `advanceIncidents` groups
  application errors per Organization, service, environment and signal or exception
  fingerprint, and returns one `opened`, `recovered` or `reopened` notification per episode
  instead of one per occurrence or overlapping window. Missing data and windows without traffic
  never count as recovery. The scheduled Worker and the CLI do not use it yet, so their
  behaviour is unchanged ([incident grouping](docs/kit/observability.md#incident-grouping-policy-opt-in),
  go-silex/unkillable-kit#840).
- `@kit/production-alerts/application` adds opt-in scheduled application alerts: a Cron
  evaluation reads `kit.exception` groups and `cloudflare.worker.*` aggregates from the OTLP
  store, advances the incident policy, compares releases and posts incidents, recoveries,
  regressions and degraded monitoring to Slack once, with confirmed, refused or ambiguous
  receipts and no replay. `example-api` runs it only when `APPLICATION_ALERTS_CONFIG` is set; the
  provider alerts Worker is unchanged. Adopters sync the new `application_alerts` schema set
  ([scheduled application alerts](docs/kit/observability.md#scheduled-application-alerts-opt-in),
  go-silex/unkillable-kit#844).

### Telemetry

- `@kit/otel` can receive OTLP/HTTP traces on `/v1/traces`, in JSON or protobuf, identity or
  gzip, once a Product passes `traces: true` and syncs the new opt-in `otel_traces` schema set
  (`0041_otel_traces.sql`). Each span keeps its ids, timing, kind, status, service, release,
  environment and operation family, never its name, status message, URL, query text or
  attributes. `getOtelTrace`, `listOtelSpans` and `purgeExpiredTraces` read and expire spans per
  Organization. Products that do not opt in see no change (go-silex/unkillable-kit#838).
- `@kit/otel` records where it rejected metric points (past the batch cap or without a usable
  value) once a Product applies the new opt-in `otel_metric_losses` schema set
  (`0043_otel_metric_losses.sql`): at most 32 markers per request, per Organization, service,
  environment, metric and 5-minute bucket, never a value, written in the same transaction as the
  accepted points. `purgeExpiredMetricLosses` expires them. Without the set, stored data and
  responses are unchanged (go-silex/unkillable-kit#852).
- Scheduled application alerts read these markers: a window whose points the ingest partly
  rejected is partial, so a catch-up batch that stores one release and drops another never
  feeds a release comparison or a monitoring recovery. The set also marks each stored point
  with whether its receiver recorded its losses; windows up to an hour after the latest point
  stored without (history, a rollback, an older version still serving) count as possibly lost.
  Adopters sync `otel_metric_losses` with `application_alerts`; the evaluation fails without it
  (go-silex/unkillable-kit#852).

### Tooling

- `bun run fix:staged` applies safe Biome fixes to fully staged files without staging the
  results. It refuses partial edits before writing. Pre-commit still only checks the snapshot
  and now cleans up even if setup fails (go-silex/unkillable-kit#718).
- Product builds can use a [DESIGN.md](docs/kit/playbooks/design-document.md) as the editable
  source of Visual Identity tokens and export a portable snapshot. An invalid Document applies
  nothing and names the failing path (go-silex/unkillable-kit#792).

### Dependencies

- Update Lefthook to 2.3.3 so Git hook arguments containing spaces or quotes stay intact
  (go-silex/unkillable-kit#351). Refresh Biome, Knip, TanStack Markdown and React Hotkeys,
  Lucide React, React DayPicker, FastMCP and Cloudflare Workers types.

## unkillable-kit/v0.37.3 — 2026-12-16

### Forge

- New `@kit/forge` package: `createForgeDirectoryClient` calls the seven unkill-forge Directory
  Sync endpoints for one directory source, with paged and walked reads, strict response
  validation, typed errors and bounded retries of network failures and `5xx`. Products that do
  not sync a Forge directory see no change (go-silex/unkillable-kit#788).
- `reconcileForgeDirectory` converges a Forge directory source to an App's snapshot of active
  members and groups, with a dry run, archiving scoped to owned external types and a report of
  planned, applied and failed writes; a run right after a successful one sends no write.
  `syncMemberChange`, `syncGroupChange`, `syncGroupMembers` and `runForgeSyncBestEffort` push
  one change after a mutation and report failures without throwing
  (go-silex/unkillable-kit#789).

## unkillable-kit/v0.37.2 — 2026-12-16

### CI

- Product Apps can declare seven or eight coverage parts after inheriting the Kit. Each part
  above six adds one CI job, so this adds capacity, not a guaranteed faster run. Timeouts,
  runner class, coverage floors and the merge proof stay unchanged. Prove coverage equality
  and hosted duration in the Product before adopting the declaration
  (go-silex/unkillable-kit#831).
- A coverage part's timeout warning no longer suggests a count above 8 or above the App's
  discovered test files; at that ceiling it points to weights and slow test files instead
  (go-silex/unkillable-kit#831).

### Example App

- The admin catalog previews consent, local authorization errors and transactional email from
  their Package renderers, read-only and with synthetic data (go-silex/unkillable-kit#804).

### Tooling

- `bun run gallery` writes a local, read-only page previewing Kit surfaces and opted-in App
  surfaces in each mode, locale and visual context, without a server, session or credential.
  Starter APIs keep the maintenance identity in `src/maintenance/identity.ts`
  (go-silex/unkillable-kit#804).

## unkillable-kit/v0.37.1 — 2026-12-16

### Example App

- The web gallery demonstrates Home and Work compositions from a local Skin, with a
  partial-skin fallback and a native comparison (go-silex/unkillable-kit#799).

### MCP

- Browser authorization errors for invalid requests and expired or invalid consent show the
  same Visual Identity as consent and explain how to start again in the MCP client.
  OAuth redirects and non-HTML responses are unchanged (go-silex/unkillable-kit#803).
- `@kit/mcp/hosted` type-checks again in a Worker without the DOM library: consent locale
  selection uses the request-only display preferences entry, and the package check now runs
  without DOM declarations (go-silex/unkillable-kit#826).

## unkillable-kit/v0.37.0 — 2026-12-16

### CI

- Root coverage rebalances ordinary groups using recent Kit workspace timings. The full Kit
  bar uses three groups instead of two. Product Apps, partitions and omissions determine the
  inherited job count. The five-minute timeout, coverage floors and required receipts are unchanged.
- **Product action:** Run Deploy verify manually from the default branch and use the `branch`
  input to choose `main` or `staging`. Dispatches from other refs fail before verification.
  Deploy verify runs the verifier and Bun from the default-branch workflow revision and reads
  only the JSON config from the deployed commit. Each branch notifies Slack independently and
  checks for a prior successful post before sending a queued alert for the same revision.

### Documentation

- **Product action:** Keep inherited Kit files and code-scanning checks unchanged, report inherited
  alerts privately to the Kit maintainers, and verify the upstream fix after upgrading.

### Email

- Transactional authentication, address proof, welcome and invitation messages share a
  neutral layout. Products can apply one Visual Identity to the default templates without
  replacing localized copy or existing renderers (go-silex/unkillable-kit#795).

### Example App

- The Example API and API starter expose a named `Health` entrypoint for private, uncached
  Worker-to-Worker liveness. Existing public health and Deploy verify contracts are unchanged.
  Adoption and environment-specific bindings: [private Worker liveness](apps/starter-api/README.md#private-liveness).
- The command palette reuses downloaded notes while it stays open. Reopening it or changing
  notes refreshes the results on the next search (go-silex/unkillable-kit#768).

### Testing

- Pre-push shares the available CPUs between concurrent validation lanes. Web Apps and
  starters use a shared three-second Testing Library wait limit that Product Apps can
  import into their test setup (go-silex/unkillable-kit#777).

### Tooling

- On macOS without ripgrep, the banlist no longer flags allowed `/api/me` references in the
  Example App. Direct calls outside the allowed files still fail the check.

### UI

- Standalone renderers can resolve a typed visual identity and generate CSS through
  `@kit/ui/visual-identity` without importing React. Existing UI styles keep their neutral
  palettes and font choices (go-silex/unkillable-kit#791).
- Build callers can opt into a [pinned local Skin](scripts/kit/skin/README.md), inspect missing
  bindings before publishing, and remove the Skin to restore neutral presentation
  (go-silex/unkillable-kit#793).
- Web Apps use a supported browser language when there is no valid saved locale.
  Standalone documents can resolve the same display choices without sign-in, with
  optional HTTPS cookie sharing on the App host (go-silex/unkillable-kit#796).

## unkillable-kit/v0.36.0 — 2026-12-15

### Dependencies

- Update Better Auth to 1.7.30 (go-silex/unkillable-kit#579). Better Auth's cookie and
  `getSession` modules and Better Call's signed-cookie code are unchanged from 1.7.28. The OIDC
  logout plugin accepts the after-commit queue entries of core 1.7.30.
- **Product action:** When OIDC is enabled, the provider now requires `better-auth`,
  `@better-auth/core` and `@better-auth/oauth-provider` at exactly `1.7.30`; otherwise the first
  auth request fails. Raise each App's `better-auth` range to `^1.7.30` and regenerate the Product
  lock with Bun 1.4.5; keep the inherited `@better-auth/core` override and Better Auth's exact
  `better-call` dependency.
- Update Wrangler to 4.173.1 with regenerated Worker declarations for every Kit Worker
  (go-silex/unkillable-kit#748). Only the workerd version in the header changes to 1.20261208.1;
  no types are added or removed. Kit Worker uploads and configuration are unchanged.
  Wrangler now requires Node.js 22.19.0 or later. The Kit already uses Node.js 26.
- **Product action:** If a Product Worker App commits its Wrangler declarations and checks them
  with `wrangler types --check`, run `bun run types` in that App after the upgrade and commit the
  result. Apps scaffolded by the Kit generate their declarations before each `typecheck`.

### Automation instructions

- Added `@kit/instructions` with the opt-in `instructions` schema set and its first module,
  `instruction_history` (ADR-0032). Server code declares Automations, then lists, reads and
  appends immutable instruction revisions per Organization and Automation; an append commits
  only against the current head. An optional precondition and a planned form let the App guard
  the append or record it in the same D1 batch. Products that do not adopt the set are
  unaffected.
- **Product action:** Products that adopted the `instructions` set get its second module,
  `instruction_trials` (`0039_instruction_trials.sql`), at their next schema sync. Apply it
  before deploying code that calls `runInstructionTrial`, `readInstructionTrial` or
  `listInstructionTrials`. Products that do not adopt the set are unaffected.
- `@kit/instructions` runs bounded trials of a revision (ADR-0032 D5): at most 5 per
  Organization and UTC day across all Automations, reserved atomically before any inference,
  through the definition's Profile only with log collection off and token ceilings. Only a valid,
  bounded output records success evidence for that Organization, Automation and revision; no
  content is stored or logged. An optional precondition guards the reservation, and
  `TRIAL_UNCONFIRMED` names the trial to read after an interruption.
- **Product action:** Products that adopted the `instructions` set get its third module,
  `instruction_selection` (`0040_instruction_selection.sql`), at their next schema sync. Apply it
  before deploying code that activates revisions or admits pins. Products that do not adopt the
  set are unaffected.
- `@kit/instructions` activates and rolls back revisions (ADR-0032 D6): a compare-and-set on the
  selection version of one Organization and Automation, accepted only for a revision with a
  stored successful trial in that scope, with an optional precondition and a planned form whose
  App write commits exactly with the activation. Admission pins (D7) freeze, under the caller's
  admission key, the Active revision at commit or the explicitly versioned Product default;
  `resolveInstructionPin` returns that content on every replay, retry or resume, and never
  substitutes another.
- `@kit/infer` exports `configuredProfile`, the server profile rule `complete` applies, without
  a call. `complete` now refuses a missing gateway id or a malformed profile entry with
  `CONFIG_INVALID` before any call.

### Authentication

- **Product action:** To adopt verified login addresses, run the read-only compatibility
  check, apply the `login_addresses` set (0036 and 0037) and deploy to every Worker sharing
  the auth D1. Verify routing, then set `loginAddresses: { enabled: true }` on all Better Auth
  mounts together. Products that leave the option off need no change.
- A signed-in User can verify a second address and make it primary. Both addresses keep the
  same User and sign-in methods, including an existing Google link. Password recovery goes
  only to the current verified primary. Proof and recovery mail carry a `purpose` on
  `EmailPort.send`; neither purpose permits a send or changes transport restrictions.

### CI

- The Kit temporarily runs Chromium journeys on manual dispatch only. The clean quickstart
  still runs on pushes to `main`. Product workflows are unchanged.

### Example web

- The example-web dev server listens on `127.0.0.1` only instead of every network interface
  (go-silex/unkillable-kit#761). `http://127.0.0.1:5173` and `http://localhost:5173` still
  reach it. `bun run dev` refuses to start when another server already holds port 5173 on
  `[::1]`, as it did before.
- **Product action:** A Product web App whose Vite config sets `server.host: true` exposes its
  dev server to the local network. Set it to `'127.0.0.1'` and add the start guard from
  `apps/example-web/vite.config.ts` (`kit-ipv6-loopback-guard`); without it,
  `http://localhost:<port>` can reach another server already listening on `[::1]`.

## unkillable-kit/v0.35.0 — 2026-12-14

### Authentication

- **Product action:** The `login_addresses` set gains the `login_address_requests` module
  (0037); Deployments that adopted the set must apply 0037 before deploying code that reads it.
  `@kit/email` adds `buildAddressProofEmailText` and the optional `EmailPort.send` `purpose`
  field; ordinary mail carries no purpose. Holder operations (list, request and prove) exist
  only through internal composition and are not yet activatable. Products that do not adopt
  the set are unaffected.

- Added the opt-in `login_addresses` schema set and read-only login address checks in
  `@kit/auth/repos/login-addresses` (ADR-0031). With the set, the database refuses to give an
  address to a second User whatever the writer, and accepts printable ASCII addresses only.
  Before adopting it, run its read-only adoption check and resolve any collision or unsupported
  address, then apply the migration before deploying; Products that do not adopt it are
  unaffected.
- The Example App adopts the set. Admin provisioning and invitations now find an existing User
  whatever the case or surrounding whitespace of its stored address, instead of failing or
  creating a second User. Invitations do not disclose reservations outside the Organization.
  Accepting through a different spelling of the primary requires that primary to be verified.

### Documentation

- Added a Product theme recipe for `@kit/ui`, including light and dark tokens, contrast and design-system mapping.
- The root README now presents the Kit for new readers: what it provides, a screenshot of the
  Example web App, an architecture diagram and the steps to build a Product on it. The local
  setup section is now `#quickstart`.

### Tasks

- The Example API initializes and repairs the default board catalog atomically, retaining tasks linked to duplicate stages.
  A retired duplicate stage ID is rejected as `Stage not on board`; clients should reload the board's stages.
- Creating an Example App task now rolls back the task and assignees if notification admission fails, so a retry does not duplicate the task. The error response remains a generic HTTP 500.

### Example App

- Added accessible state blocks, confirmation dialogs, sortable headers and segmented controls to `@kit/ui`, with Example App adoption.
- Removed the legacy showcase domain from production configuration. Public signup stays closed,
  and an Example App web deployment now requires an explicit API URL.
- Task comment drafts stay with the Organization and task they were written for.
- The demo now uses Unkillable Kit branding, clearer copy, a styled missing-page screen and
  sample work for the suggested account.

### Tooling

- `create-product --web-shell` generates the web App from the new Kit App `apps/starter-web-shell`:
  an application shell on `@kit/ui` with sign-in and sign-out, an Organization switcher that drops
  cached App data, App-defined sidebar navigation, theme and language choices, and loading, error
  and not-found pages. Its identity lives in `src/identity/`. `--web` still generates the minimal
  starter. Products carry the new Kit App after an upgrade unless they declare it omitted.
- Pre-commit checks staged content without rewriting the index or worktree. Formatting and lint
  errors stop the commit with a fix command.
- **Product action:** Fix the reported files and stage them before retrying the commit.
- **Product action:** Root `bun run dev` now starts only the Example API and web Apps.
  Start Product Apps with their own filtered development commands.
- The Example API starts locally without a Cloudflare login; remote Workers AI is opt-in.
- Pre-push self-tests now accept a symlinked temporary directory on macOS. Cases that
  create non-UTF-8 filenames run on Linux, where those names can be created.

### CI

- A coverage part that ends less than 25 % under its five-minute job timeout emits one warning
  annotation naming the App, part, duration and threshold. The part's result, RAW evidence and
  merge are unchanged (go-silex/unkillable-kit#684).
- **Product action:** None unless a part warns. Then raise that App's count in
  `config/product/coverage-partitions.txt` (up to 6) or recalibrate its
  `config/product/coverage-file-weights.json` entry before the part times out.
- Re-running only the failed jobs of a CI run is still unsupported, but no longer fails without
  explanation. At a later attempt, a coverage merge refusal for a missing part, and a Root or
  Tooling join refusal for a missing receipt or a failed producer, keep their cause and add that a
  rerun of only the failed jobs cannot pass: use "Re-run all jobs" (`gh run rerun` without
  `--failed`) on the same SHA. Evidence from earlier attempts is still never reused, and a
  complete later attempt joins normally (go-silex/unkillable-kit#527).
- The Root Better Auth self-test runs its release-input cases as their own Tooling task,
  `test:root-gate-better-auth:inputs`, apart from `test:root-gate-better-auth:issuers`, so CI
  can place them on different shards. The non-issuer probe's request matrix runs against an
  in-process listener through the same check, and one mounted Core run remains for each
  refusal. `better-auth:check` is unchanged (go-silex/unkillable-kit#590).

### Slack

- `@kit/slack` `checkChannelAudience` accepts an optional second argument,
  `{ audiencePolicy: 'private_workspace_bots' }`, for one call. In a private, unshared channel
  it also admits active bots of the installation's workspace; a public channel is refused as
  `audience_unreadable`. Workspace membership does not show who runs a bot or where it
  processes data. The input and outcome types are unchanged, and calls without the second
  argument keep their behaviour (go-silex/unkillable-kit#682).
- **Product action:** None unless the method is passed by reference where the caller supplies a
  second argument, such as `addresses.map(slack.checkChannelAudience)`. Then wrap it as
  `(input) => slack.checkChannelAudience(input)`.

### Dependencies

- Update Wrangler to 4.172.1 with regenerated Worker declarations for every Kit Worker
  (go-silex/unkillable-kit#580). The workerd 1.20261207.1 declarations add the
  `federated_credentials` binding types (`AwsCredentialBinding`, `GcpCredentialBinding`,
  `AnthropicCredentialBinding` and `OpenAiCredentialBinding`), type `TextEncoder.encode()` as
  returning `Uint8Array<ArrayBuffer>`, and remove `PubSubMessage` and `JsonWebKeyWithKid`.
  Worker uploads now include source maps by default only when the Worker enables
  observability: the alerts Worker (`apps/example-alerts`), which disables it, no longer uploads
  them, and the other Kit Workers are unchanged. Set `upload_source_maps = true` to keep them.
  Wrangler configuration is unchanged.
- **Product action:** If a Product Worker App commits its Wrangler declarations and checks them
  with `wrangler types --check`, run `bun run types` in that App after the upgrade and commit the
  result. Apps scaffolded by the Kit generate their declarations before each `typecheck`.
- Separately from the Wrangler update, refresh the Kit Bun dependency group with 26 of its 27
  updates and regenerate `bun.lock` with the pinned Bun (go-silex/unkillable-kit#734). Package
  D1 tests now run on Miniflare 5.20261208.1 and workerd 1.20261208.1. Lefthook stays at
  version 2.2.2, as 2.3.2 passes hook arguments to the shell unescaped. Better Auth is unchanged.
- The Kit patch of `@hono/zod-openapi` moves to 1.6.4, whose patched module is byte-identical
  to that of 1.6.3; Worker entry bundles still hold only the English Zod locale.
- **Product action:** A Product App that pins `@hono/zod-openapi` to exactly 1.6.3 no longer gets
  the Kit patch. Update it to 1.6.4 to keep the smaller Worker bundle.

## unkillable-kit/v0.34.1 — 2026-12-12

### Telemetry

- Codex response-completed logs retain input, output and cached token counts in the existing
  typed columns without storing the alternate attributes (go-silex/unkillable-kit#675).

## unkillable-kit/v0.34.0 — 2026-12-11

### Auth

- Products can opt in to admitting new Google Users at the verified OAuth callback
  with `google.admit`. Refusals leave no User, Account, or session; existing linking
  and public sign-up are unchanged (go-silex/unkillable-kit#666).
- **Product action:** None unless opting in. Set a read-only `google.admit` policy in the factory.
- A Deployment can set `DISABLE_PASSWORD_AUTH = "true"` to unmount native password sign-in,
  sign-up, reset and change. Existing sessions and configured passwordless sign-in are
  unchanged. Root checks the mode declared for each enrolled Worker (go-silex/unkillable-kit#665).
- **Product action:** None unless opting in. Set `DISABLE_PASSWORD_AUTH = "true"` in the
  Deployment's tracked Wrangler vars. Also spread `betterAuthOptionsFromEnv` into the enrolled
  factory call, or set `disablePasswordAuth: true` in a direct factory call for that Deployment.
  Root checks that the mounted password routes return 404 in the declared passwordless mode.

### Telemetry

- New logs whose `eventName` is a Rust tracing source location use the `event.name` or `name`
  attribute instead. If neither is set, they use a valid body name only when content capture is
  enabled, or `log` otherwise. Other explicit names still take precedence
  (go-silex/unkillable-kit#667).
- **Product action:** Update exact-match `listOtelEvents` filters and alerts that use Rust
  source-location event names. Existing rows keep their old name, so query the old and new
  names separately to span the upgrade.
- `@kit/otel` accepts OTLP/HTTP protobuf on `/v1/logs` and `/v1/metrics`, with the same gzip,
  byte limits and privacy rules as JSON. Exporters can use `http/protobuf`
  (go-silex/unkillable-kit#668).

### CI

- Product Apps can declare five or six coverage parts after inheriting the Kit.
  Timeouts, runner class and coverage floors stay unchanged. Prove coverage equality and
  hosted duration in the Product before adopting the declaration (go-silex/unkillable-kit#633).
- **Product action:** Coverage now refuses an App whose declared parts exceed the test files
  Vitest discovers, including existing two- to four-part declarations. Lower that count in
  `config/product/coverage-partitions.txt`, or remove the line and its
  `config/product/coverage-file-weights.json` entry to return the App to unpartitioned coverage.
- `create-product` aligns the generated Product CI action pins with live Kit workflows.
  New Products no longer fail day-zero validation after a Kit action update
  (go-silex/unkillable-kit#658).

## unkillable-kit/v0.33.0 — 2026-12-11

### Upgrade notes

- **Product action:** Deploying this version signs every user out once in staging and production.
  The Kit now issues and reads its auth cookies as `__Host-<name>` (for example
  `__Host-kit_session` and `__Host-better-auth.state`) and no longer reads the `__Secure-<name>`
  cookies browsers still hold, so users sign in again and sign-ins in progress at deploy time
  restart. No configuration changes.
- **Product action:** If your App carries its own copy of `originGuard`, detect
  `__Host-<SESSION_COOKIE_NAME>` where it detected `__Secure-<SESSION_COOKIE_NAME>`, keeping the
  unprefixed name for development and tests, or import `originGuard` from `@kit/auth`. A copy that
  still looks for `__Secure-` no longer sees the session cookie and silently stops rejecting
  cookie-authenticated mutations without `Origin`. Code that reads the session token itself must
  read exactly `__Host-<SESSION_COOKIE_NAME>` in staging and production, or use the Kit snapshot
  or `auth.api.getSession`; `parseSessionCookie` also accepts the unprefixed name. Any cookie
  reader must trim only spaces and tabs around a name, not JavaScript `trim()`. Update tests and
  fixtures that assert `__Secure-` wire names.

### Inference

- **Product action:** Live inference is `@kit/infer` (go-silex/unkillable-kit#610). A product
  Workflow step calls `complete`; a flows run adapts it to the existing `infer` port, as
  `apps/example-api` does. Configure the Workers AI binding, `AI_GATEWAY_ID` and
  `AI_INFER_PROFILES` on the server. Do not put a provider key in a plan, an output or a log.
  Products that do not infer do nothing.

### Telemetry

- **Product action:** To adopt `@kit/otel` (go-silex/unkillable-kit#654), sync the `otel`
  schema set (`0035_otel.sql`), compose `otelDrizzleSchema` from `@kit/otel/schema`, and mount
  `createOtelIngestApp` from `@kit/otel/hono`. Configure exporters for OTLP/HTTP JSON with a
  write-only `otlp_` ingest key. Use `@kit/otel/repos` for key management and org-scoped queries.
  Schedule a Product Cron job to call `purgeExpiredTelemetry` and repeat while `hasMore` is true;
  the configured retention window does not delete rows by itself.
  See the ADR-0030 [OTLP ingestion](docs/kit/architecture/adr/0030-otel-otlp-ingestion.md) decision.
  Products that do not ingest OTLP do nothing.

### Auth

- **Product action:** Sync and apply the additive `organization_representation` and
  `organization_representation_confirmation` core modules through normal Kit schema sync.
  The Kit supplies server-side actor confirmation, live read-only admission and recovery,
  plus the App activity hook and additive `/api/me` state. Installation does not enable
  any App or change Platform Impersonation V1. For opt-in, retain `audit` and `rbac`,
  document the Deployment's security-audit retention for the subject journal, and
  follow the [composition contract](packages/auth/README.md#organization-representation)
  (go-silex/unkillable-kit#630, go-silex/unkillable-kit#631).
- **Product action:** Before opting an App into Organization representation, expose the
  retained journal to the subject's own unrepresented web session and apply the Deployment's
  security-audit retention. The Example App demonstrates the member confirmation and
  explicit return, and Settings shows who represented the signed-in User and when.
  Only the local demo seed opts in; installing the schema leaves the capability off
  (go-silex/unkillable-kit#632).
- In staging and production every Better Auth cookie the Kit sets carries the `__Host-` prefix
  (`Secure`, `Path=/`, no `Domain`), so a page on a sibling subdomain can no longer set or shadow
  the session cookie or OAuth state with `Domain=<registrable domain>`. The OIDC provider's logout
  confirmation cookie is now served on `Path=/`. Kit cookie readers, including Better Call's parser
  (patched) and the hosted MCP consent cookie, trim only spaces and tabs around a name, as browsers
  do, so a sibling-set name such as `\u00a0__Host-kit_session` is not read as the `__Host-` one.
  A sibling subdomain can still flood the domain with cookies; see ADR-0002 [D9](docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md#d9--auth-cookies-are-__host-)
  (go-silex/unkillable-kit#612).
### Product setup

- **Product action:** Allow merge commits only in each Product repository: run
  `gh repo edit <owner>/<product-repo>` with `--enable-merge-commit`, `--enable-squash-merge=false`
  and `--enable-rebase-merge=false`. Name the Product explicitly: without an argument, `gh` can
  resolve the `upstream` parent. A Kit upgrade landed by squash or rebase drops the Kit tip from
  the Product history, and `zero-edit` then refuses the inheritance marker. `create-product` lists
  the setting among the deferred operator steps (go-silex/unkillable-kit#618).

### Kit upgrade

- `kit-upgrade` stops before the merge only when the incoming Kit tree holds an
  `actions/create-github-app-token` pin that the Product tree lacks. A step that moves with an
  unchanged pin no longer stops the upgrade (go-silex/unkillable-kit#613).

### Local gates

- The pre-push wrapper `.lefthook/pre-push/validate.sh` clears the variables listed by
  `git rev-parse --local-env-vars` before it starts the gate, so a push from a linked worktree no
  longer passes the hook's `GIT_DIR` and `GIT_INDEX_FILE` to the test lanes. Shipped in
  `unkillable-kit/v0.32.2` without an entry (go-silex/unkillable-kit#605).

### Slack

- **Product action:** To use `@kit/slack` channel history, set `history: true` in `createSlack`
  and reinstall each existing Slack installation that will read history to grant
  `channels:history` and `groups:history`. Products that leave history off do nothing.
  `readChannelHistory` reads one bounded page. `postMessage` accepts an optional event type
  and opaque ID returned by that read. Message text is not written to logs or errors
  (go-silex/unkillable-kit#611).
- `@kit/slack` can check whether a Slack channel's listed members are internal before an
  App posts. The check refuses shared, guest, external, oversized or unreadable audiences
  without returning member identities. No new scopes or reinstall
  (go-silex/unkillable-kit#624).
- **Product action:** Keep App route guards and pass `createSlack` the primary D1 binding
  containing both the Kit auth tables and Slack tables. Install and reinstall now recheck
  the installer's session and Organization Role in the write. Handle `installer_authority_lost`
  and update custom audit sinks to accept `slack.installation_refused` with `installationId: null`
  on a refused first install. A refusal leaves any existing installation intact
  (go-silex/unkillable-kit#623).

### CI

- CI packs selected unpartitioned Product Apps and Kit workspaces into shared coverage
  jobs with an estimated 90-second budget. An unmeasured Product App is estimated at
  30 seconds. Coverage floors and per-workspace receipts are unchanged. Products can
  carry or omit `example-api` without declaring a partition. Existing declarations
  are still validated and exercised when selected for coverage. The Kit runs
  `example-api` in ordinary, unpartitioned coverage. The Kit-only partition proof
  cannot replace a Product's adoption proof (go-silex/unkillable-kit#646, go-silex/unkillable-kit#652).
- **Product action:** If you retire a Product App's coverage partition, remove its line
  from `config/product/coverage-partitions.txt` and its matching entry, if present, from
  `config/product/coverage-file-weights.json` in the same change (go-silex/unkillable-kit#646).
- On a Product PR or verified pre-push, unrelated edits to a Product App manifest can skip
  Tooling. Changes to its `scripts`, its `kitBetterAuth*` fields or its Better Auth
  dependencies, including aliases, still select it. Uncertain inputs retain Tooling
  (go-silex/unkillable-kit#644).
- Deploy verify discovers existing `deploy/main` and `deploy/staging` branches before starting
  verification jobs; only a 404 means absent. Deploy gate skips unsuccessful workflow
  completions. PR Title runs on Ready PRs, including when marked Ready; Secret scan still runs
  on drafts (go-silex/unkillable-kit#643).
- The new browser E2E workflow observes Kit Example App journeys on `main` and dispatch; it is
  not a Product browser proof or a PR gate. Its runner handles ANSI-formatted readiness output
  (go-silex/unkillable-kit#647, go-silex/unkillable-kit#650).

### Root

- CI Core and local `validate:full`, including pre-push, run independent read-only checks two
  at a time on complete checkouts, then run the remaining checks serially. Partial clones stay
  serial; receipts retain recipe order. Tooling self-tests and planner timings are also updated;
  the four synthetic outer-proof Tooling runners remain and go-silex/unkillable-kit#590 remains
  open (go-silex/unkillable-kit#653).

### Testing

- `@kit/db/testing` offers cached migrated SQLite templates and independent clones with foreign
  keys enabled. `@kit/auth/testing` can issue a signed session cookie for a seeded User in a
  disposable test database, without password verification. Both are opt-in test helpers; keep
  real sign-in tests for authentication and seed behavior (go-silex/unkillable-kit#642).

## unkillable-kit/v0.32.2 — 2026-12-09

### Auth

- `authorization.view(c).identity` for an API key carries `keyId`, the ID of the key that
  authenticated the request, on REST and on App routes dispatched from the hosted MCP `/mcp-key`
  route; never the key value or hash. An exact comparison of that identity now sees the new field
  (go-silex/unkillable-kit#602).

### Documentation

- The hosted MCP guide states the answers on [paths under `/mcp-key/`](packages/mcp/README.md#organization-bound-keys-on-the-mcp-key-route-opt-in):
  `404` with `apiKeyBearer` off; with it on, the key-route refusals, then `404` for an admitted
  key. Key admission is unchanged (go-silex/unkillable-kit#598).

## unkillable-kit/v0.32.1 — 2026-12-08

### CI

- Merge on Green evaluates successful completions of `CI` or `Product CI` instead of every
  workflow completion. Other wakeups remain; if a different check finishes last, an authorized
  default-ref dispatch can recover a waiting PR (go-silex/unkillable-kit#601).

- Product pushes to `main` and `staging` now carry a light plan and Core proof; coverage and
  Tooling remain selected on Ready PRs and dispatch as specified by ADR-0024. A green push `ci`
  therefore no longer proves coverage or Tooling for the deployed SHA: direct pushes and
  merge-only regressions can reach deployment without that proof. Kit pushes are unchanged
  (go-silex/unkillable-kit#600).

### MCP

- Hosted MCP can serve Organization-bound API keys as Bearer credentials on a dedicated, opt-in
  `/mcp-key` route, through guarded App dispatch; `/mcp` stays OAuth-only
  (go-silex/unkillable-kit#596).

### Auth

- API keys can be restricted to REST, MCP or both; existing keys remain REST-only. The Example
  API mint accepts optional `surfaces`, defaulting to REST (go-silex/unkillable-kit#596).

## unkillable-kit/v0.32.0 — 2026-12-08

### Auth

- **Product action:** Check that the App passes its own pages, including the OpenID `loginPage`
  and `consentPage`, as same-origin paths or absolute URLs on a trusted origin; no code change is
  needed. The auth mount from `createBetterAuth` now refuses a `callbackURL`, `errorCallbackURL`,
  `newUserCallbackURL` or `redirectTo` whose redirect would take a browser off the trusted origins,
  with HTTP 403 and the code returned for an untrusted origin. It answers HTTP 403
  `INVALID_REDIRECT_URL` instead of a relative redirect that would resolve on another origin
  (go-silex/unkillable-kit#585).

### CI

- A Product run selecting the `Tooling` lane of `ci` now runs four shards instead of three,
  adding one job; Kit keeps three. Products are not subject to the Kit's 20-job check. Jobs
  above the account's concurrent-job limit (20 on GitHub Free) queue, and queue time counts
  against the 300-second budget (go-silex/unkillable-kit#590).

- Partitioned App coverage parts can balance the native test files using versioned measured
  durations. Missing or invalid weights retain native sharding; floors, isolation and the
  per-App merged receipt stay unchanged (go-silex/unkillable-kit#542).

- The `Tooling` shards of `ci` are planned from task durations re-measured on ten recent Kit runs.
  The plan's check now bounds the estimated wall time of a shard, two tasks at a time, at 210 s,
  instead of the sum of its durations. With the three-shard Kit plan, the slowest shard
  was estimated at 116 s instead of 133 s. Products inherit the plan with the Kit upgrade
  (go-silex/unkillable-kit#586).

## unkillable-kit/v0.31.1 — 2026-12-07

### CI

- The `Tooling` jobs of `ci` time out after eight minutes instead of five. In a Product on
  v0.30.0, the longest tooling shard took 296 to 315 s over three runs, so a push could fail on
  time alone and hold back promotion; Kit-mode shards took 105 to 201 s. Shards, tasks and other
  jobs are unchanged. Products inherit the workflow with the Kit upgrade
  (go-silex/unkillable-kit#581).

## unkillable-kit/v0.31.0 — 2026-12-07

### Local gates

- **Product action:** Disable sparse checkout and clear skip-worktree and assume-unchanged flags
  in the checkout and initialized submodules before running local content gates. The gates refuse
  Git-hidden entries. They also refuse a submodule path in HEAD or the index that is not valid
  UTF-8; rename that submodule path.
- **Product action:** Repair a root TypeScript project that exits nonzero and remove LF-named
  entries from directories holding compiler inputs before running the orphans gate. When the gate
  reports that a listed input's directory is gone, rerun it once the checkout is stable, and repair
  the input path if the error persists.

## unkillable-kit/v0.30.0 — 2026-12-07

### Changed

- **Product action:** Adopt the S, M, L and XL issue size labels and review budgets in the inherited issue tracker contract. In the 2026-12-07 migration, the operator renames existing labels in place (`size:F-lite` → `size:M`, `size:F-full` → `size:L`) and creates `size:XL`; renaming preserves their issues. A Product adopting later runs `issue-triage init` after upgrading the plugin, which maps the old labels.

### Added

- `PasswordField` in `@kit/auth/react` for controlled password inputs with validation.
- `@kit/auth` exports `betterAuthOptionsFromEnv` to map a Worker environment to Better Auth issuer options.

### Fixed

- Auth password fields no longer place entered passwords in DOM value attributes.
- Example API: a failed welcome-email resend now invalidates the set-password link it
  issued; the User and any newer link are kept.

### Local gates

- Root gate join diagnostics encode artifact and filesystem text so it stays plain log text.
- **Product action:** Drop `--self-test` invocations of the file-length and folder-size gates.
- **Product action:** The `agents-adr:check` advisory and
  `scripts/kit/check-agents-adr-hygiene.ts` have been removed. Remove references to both
  from Product-owned scripts and docs, and unset `AGENTS_ADR_FILE` and `AGENTS_ADR_MODE`.
  The Kit stack tables no longer mirror lockfile package data; `stack-contract:check`
  continues to validate stack status vocabulary, configuration and Product inheritance.
- **Product action:** Drop `--compare` and `--trace=…` from invocations of the merge-gate
  test command; it now exits with status 1 when either is passed. The suite exercises the
  current Bun gate and recorded HTTP exchanges.
- Checkout scanners stream Git index and HEAD metadata, so that metadata is no longer
  limited by the 64 MiB output buffer. Path listings keep that buffer.
- The dependency license policy accepts EPL-2.0, including dual-licensed packages
  used under EPL-2.0 (go-silex/unkillable-kit#566). The license gate now rejects malformed
  SPDX `WITH` clauses that could previously pass.
- **Product action:** If shipping an EPL-2.0 package in a client bundle, list it in
  third-party notices and follow the [distributor obligations](docs/kit/third-party-notices.md#product-dependencies-under-epl-20).

## unkillable-kit/v0.29.0 — 2026-12-06

### Local gates

- File-length quality gate now scans `scripts/kit/` (with kit exemptions for existing
  oversize helpers and self-tests), so growth in gate scripts is no longer invisible.
  Product-owned `scripts/product/` stays out of scope. Staged checks include rename destinations
  and skip paths whose worktree parent has been replaced by a file.
- **Product action:** If a gate reports a violation in an ignored file left on disk after
  `git rm --cached`, fix the file or remove it from disk before running the gates. The
  tsconfig-orphans, qualified-refs, import-boundary and banlist scanners include such files
  while HEAD still tracks them. Actual moves and deletions do not produce stale file findings.
  An omitted Kit App still counts as present while HEAD holds its paths; commit the omission
  declaration and its deletions in the same commit. The tsconfig-orphans, qualified-refs and
  import-boundary scanners follow live links to regular files. Content scanners read working-tree
  bytes, not HEAD blobs; the banlist keeps its strict checks on live links.
- **Product action:** Remove entries targeting missing files or directories from
  `config/product/file_exemptions.txt` and `config/product/folder_exemptions.txt` before
  upgrading. The gates reject stale exemption paths and report them.
  The staged file-length gate checks targets against the Git index; tree checks use the worktree.
- **Product action:** `migration-prefixes:check` now runs in `validate:full` and fails when two
  D1 migration files of one journal share a numeric prefix. Do not rename a group that is already
  applied to D1: before or with the kit sync merge, add one line per group to
  `config/product/migration-prefix-grandfathered.txt`, `<prefix> <file> <file>…` with every
  member's repo-relative path in its discovered journal, including configured journals outside
  `apps/`, for example `1013 apps/<app>/migrations/1013_a.sql apps/<app>/migrations/1013_b.sql`.
  The failing gate prints the exact line to copy; special characters in paths use `@`-prefixed
  percent encoding. Only that exact set of files passes: a new file on that prefix,
  or any new collision, takes the next free prefix. A missing register accepts nothing; there is
  no warn-only mode, which would leave every Product without a register unguarded. No action
  without an existing duplicate (go-silex/unkillable-kit#530).
- `biome.json` `$schema` names the schema shipped in the installed `@biomejs/biome`
  (`./node_modules/@biomejs/biome/configuration_schema.json`), so a Biome bump needs no
  `biome.json` edit. `test:biome-strict` refuses any other value (a versioned schema URL
  included) and fails when that local schema file is missing even if the value is correct
  (go-silex/unkillable-kit#408).

### Root

- **Product action:** If an enrolled Better Auth App has a Wrangler configuration that does not
  issue sessions, add `"kitBetterAuthNonIssuers": ["wrangler.mcp.toml"]` beside `kitBetterAuth`
  in its Product-owned `package.json`, replacing the example with the exact App-root filename.
  The declaration covers the default and all named environments. No action is needed when all
  configurations issue sessions. Root keeps building and inspecting every target and locally
  probes declared non-issuers; see the [release-target proof contract](docs/kit/playbooks/migrate-request-authorization.md#non-issuer-release-targets)
  for requirements and limits (go-silex/unkillable-kit#520).

### Auth

- Google sign-in can opt in to any Google-authoritative account instead of an
  explicit domain allowlist. With public sign-up disabled, an unverified user
  who has never signed in (no linked account and no session) can link on first
  sign-in in either mode (go-silex/unkillable-kit#509).
- **Product action:** None, unless the App relies on `emailVerified: false` to keep Users from signing in when Google sign-in is configured and public sign-up is disabled, or does not deliver password-setting tokens only to the intended User's address: mark Users who must not sign in yet disabled, and never deliver those tokens through a screen or channel the inviter or administrator can read (go-silex/unkillable-kit#509).
- The Google sign-in callback has a separate per-address limit. Returning
  from Google no longer spends the shared budget for starting sign-in
  (go-silex/unkillable-kit#512).
- Qualifying Google redirect starts and callbacks each have a 40 per 15-minute address
  budget. A successful password sign-in can repay its address charge; e-mail and session
  charges remain (go-silex/unkillable-kit#514).
- **Product action:** In a custom Better Auth mount, keep the function returned by
  `throttleBetterAuthRequest` and `await settle?.(response, auth)` on the final
  response from the same request before returning it; see the [mount contract](docs/kit/product-consumer-contract.md#better-auth-mount).
  The shared wrapper already settles. No schema or configuration changes.

### MCP

- Hosted `tools/list` now reports the declared MCP annotations for tools registered
  through the catalogue or directly with `addTool` (go-silex/unkillable-kit#519).

## unkillable-kit/v0.28.0 — 2026-12-05

### Root

- Root's Better Auth check accepts optional `kitBetterAuthAdmitUser`: one SQL statement, run after
  the fixture credential is seeded, that must not change any Better Auth `user`, `account`,
  `session` or `verification` row or the schema, checked on every fixture database including each
  mounted target (go-silex/unkillable-kit#503).
- **Product action:** None, unless the App's mount admits Users through product state; then set `kitBetterAuthAdmitUser` beside `kitBetterAuth` ([enrollment](docs/kit/playbooks/migrate-request-authorization.md#enroll-shipping-better-auth-apps-in-root)).

### Production alerts

- The **Production alerts** GitHub workflow no longer runs on a schedule. Manual dispatch on
  the default branch uses `PRODUCTION_ALERTS_QUALIFICATION_ENABLED` for read-only qualification;
  it never posts to Slack or sends a heartbeat (go-silex/unkillable-kit#466).
  Dry runs no longer need the Slack token or channel; the live Worker still requires both.
- **Product action:** If the effective legacy `PRODUCTION_ALERTS_ENABLED` Actions variable is
  `true`, [put the alerts Worker into service before upgrading](docs/kit/observability.md#upgrade-from-scheduled-github-alerts)
  or you will lose production alerts. Use the intermediate Kit pin in that procedure if your
  Kit predates the Worker. Keep the legacy gate off after draining it; a Kit upgrade does not
  enroll a Worker.

## unkillable-kit/v0.27.3 — 2026-12-05

### Documentation

- The hosted MCP guide explains how Products can [budget or mock the grant write wait in tests](packages/mcp/README.md#testing-the-grant-write-wait)
  without changing runtime behavior (go-silex/unkillable-kit#499).
- The [public-safe publication rules](CONTRIBUTING.md#public-safe-publication) now explicitly
  exclude private Product names, their clients’ names, and private Product repository references
  from public GitHub issues, pull requests, and comments.

## unkillable-kit/v0.27.2 — 2026-12-05

- Hosted MCP adds about one second of latency to every successful `/token` code exchange or
  refresh, spacing its grant rewrite from the next request of a client that waits for that
  successful response (go-silex/unkillable-kit#495).

### Documentation

- The production alerts runbook now explains how to [verify 5xx counts against independent evidence](docs/kit/observability.md#qualify-the-provider-reads)
  and [qualify and commission the heartbeat](docs/kit/observability.md#qualify-and-switch-writers):
  measure missed-tick reporting from the omitted UTC slot and correlate both Cron analytics datasets
  with attributable monitor receipts. The Workers Builds runbook adds [pre-import and first-build checks](docs/kit/deploy-cloudflare.md#3-connect-workers-builds-api--kit-head-only)
  and verifies [cutover](docs/kit/deploy-cloudflare.md#cutover-once-per-repository) with a Deploy
  gate push that matches the watch paths, not a dashboard retry or Deploy Hook (go-silex/unkillable-kit#490).

## unkillable-kit/v0.27.1 — 2026-12-05

- Secret-scan findings show the detector, location, line and verification status without the matched values.
  Git hooks and CI fail on incomplete-scan diagnostics or unreadable finding output even when
  TruffleHog exits successfully and no findings are reported.
- Hosted MCP gives the authorization grant write a one-second KV write window before returning the
  code for exchange (go-silex/unkillable-kit#491).

## unkillable-kit/v0.27.0 — 2026-12-04

- Products can opt in to a dedicated [production alerts Worker](docs/kit/observability.md#production-alerts)
  with an external heartbeat for missed evaluations, as specified by [ADR-0028](docs/kit/architecture/adr/0028-production-alerts-heartbeat.md)
  (go-silex/unkillable-kit#466).
  This release keeps the inherited GitHub schedule. Its removal is a separate Kit change after live
  verification of the Worker and the switch to the new sender.

### Documentation

- Kit docs and ADRs now state what the code does where they contradicted it (go-silex/unkillable-kit#474). Agents never skip Git hooks; a human may only in an emergency with a written reason, and never deny-upstream.
- `docs/kit/testing/pyramid.md`, `docs/kit/testing/anti-patterns.md` and `docs/kit/testing/quick-links.md` are removed; their content remains in `docs/kit/testing.md` and its other pages.
- The v0.26.0 auth runbook now explains how to [pause and drain the fleet](packages/auth/README.md#pause-and-drain-the-fleet)
  for cutover, rollback, and D1 recovery. The hosted MCP guide documents [OAuth storage limits](packages/mcp/README.md#known-oauth-storage-limits)
  (go-silex/unkillable-kit#467).
- The deployment runbooks now explain how to [verify the serving Worker version after secret changes](docs/kit/deploy-verify.md#routing-after-a-worker-secret-change)
  and how to verify the serving versions, D1 binding, and access checks when [retiring hosted MCP grants](packages/mcp/README.md#retire-hosted-grants)
  (go-silex/unkillable-kit#479).

### CI

- **Product action:** Before upgrading, migrate any Product-owned workflows that declare
  `pull_request_target` to supported triggers. Root validation now rejects that event in all live
  workflow files (go-silex/unkillable-kit#478).
- Merge on Green uses workflow completions and other trusted events to reevaluate PRs.
  Dependabot Auto-merge and automatic Dependabot Slack notices wake on completed PR CI runs;
  Auto-merge uses only the first attempt. Public Products need no Actions event-policy exception for
  the inherited workflows. With the CI App configured, stale `reviewed` hints can be cleared at
  evaluation rather than at push time (go-silex/unkillable-kit#478).
- **Product action:** If automatic Dependabot Slack notices relied on the default channel, set the
  Actions variable `SLACK_CHANNEL_BUGS_ALERT` to the intended channel. Keep the existing
  `SLACK_FLINT_BOT_TOKEN` Actions secret (go-silex/unkillable-kit#478).
- The secret scan requires the Kit detector configuration to be a regular file before starting.

## unkillable-kit/v0.26.0 — 2026-12-04

### Auth

- **Product action:** Sync the [Kit `core` schema](https://github.com/go-silex/unkillable-kit/blob/14506f28ded1a689fc4db1d87c34d36409c08499/docs/kit/kit-schema-sync.md)
  and apply `session_credential_generation` during the [fleet cutover](https://github.com/go-silex/unkillable-kit/blob/14506f28ded1a689fc4db1d87c34d36409c08499/packages/auth/README.md#cut-over-to-v0260).
  Do not backfill session stamps. v0.26.0 does not accept pre-upgrade sessions; Users sign in again.
- **Product action:** If you use hosted MCP, [retire grants for all Users](https://github.com/go-silex/unkillable-kit/blob/14506f28ded1a689fc4db1d87c34d36409c08499/packages/mcp/README.md#retire-hosted-grants)
  after verifying that all Workers have switched and before reopening traffic. After reopening,
  affected clients authorize again. On v0.26.0, grant retirement also ends Better Auth web
  sessions; API keys are unchanged.
- **Product action:** Review the [password-change UI contract](https://github.com/go-silex/unkillable-kit/blob/14506f28ded1a689fc4db1d87c34d36409c08499/packages/auth/README.md#session-credential-generation).
  A successful password change ends all other sessions. `revokeOtherSessions: true` requests a
  replacement session; `false` or omitted keeps the initiating session.

For code-only rollback, follow the [v0.25.0 rollback runbook](https://github.com/go-silex/unkillable-kit/blob/14506f28ded1a689fc4db1d87c34d36409c08499/packages/auth/README.md#roll-back-to-v0250).
For D1 recovery, follow the [auth reconciliation procedure](https://github.com/go-silex/unkillable-kit/blob/14506f28ded1a689fc4db1d87c34d36409c08499/packages/auth/README.md#reconcile-authentication-after-a-d1-restore).

## unkillable-kit/v0.25.0 — 2026-12-04

### Auth

- **Product action:** Before deploying the updated ticket API (if used) or hosted MCP Worker,
  confirm Better Auth D1 already has the [Kit `credential_generation` migration (0029)](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/packages/db/kit-schema/0029_credential_generation.sql).
  The identity port now returns `AttestedMcpIdentity` (`{ userId, email?, credentialGeneration }`).
  Use the User ID unchanged and the generation from the statement that found the session live,
  as in [`attestRequestSession`](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/packages/auth/src/snapshot.ts#L37-L55).
  Before the updated Worker receives any traffic, the updated ticket API, if used, must serve
  all ticket issuance and redemption traffic. Follow the [Example API's issuance and redemption](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/apps/example-api/src/routes/mcp-identity.ts#L79-L135):
  issue the ticket with the generation attested for the same session and User that passed
  the policy check, [store it with the ticket](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/apps/example-api/src/services/mcp-identity-ticket.ts#L9-L38),
  and return the stored value on redemption. The [identity port forwards it unchanged](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/apps/mcp-example/src/identity-port.ts#L27-L74).
  If Product ticket storage cannot already retain that value, migrate it before deploying the
  updated ticket API.
  Restart authorization for any ticket without an attested generation.
  The [`/authorize` handler](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/packages/mcp/src/hosted/authorize.ts#L183-L206)
  returns `500` before consent or a code if the port returns an identity object without a valid
  generation. It forwards a `Response` from the port unchanged; the reference port returns
  `401` if the redemption response omits the generation. The shell binds the grant only while
  the attested generation is still current (go-silex/unkillable-kit#456).
- **Product action:** After the updated ticket API (if used) and Worker serve all traffic
  in an affected Deployment, [retire existing hosted grants](https://github.com/go-silex/unkillable-kit/blob/0a139bd8a61add51ca92570bca2f26e5993e59d7/packages/mcp/README.md#retire-hosted-grants)
  there before relying on the new binding for all grants. Affected MCP clients must authorize
  again (go-silex/unkillable-kit#456).

## unkillable-kit/v0.24.1 — 2026-12-03

- Products can opt in to [production alerts](https://github.com/go-silex/unkillable-kit/blob/db82dc01ca0f0b6a7540cc8c20004f7e85c4b912/docs/kit/observability.md#production-alerts) for
  Worker HTTP 5xx bursts, D1 overloads and resets, and expensive D1 statements. It requires no
  App changes and is off by default.

### Fixed

- When the gate handles SIGHUP, SIGINT, SIGTERM or SIGPIPE, it stops the active scanner process
  group and exits. If a pass finishes on its own before the handler runs, another pass can still
  start. A pass interrupted by SIGQUIT fails even if TruffleHog exits zero. Any remaining pass
  still runs, then the gate exits 183.
  The gate gives TruffleHog a dedicated `TMPDIR` and removes it on exit, including when it
  handles a fatal signal. SIGKILL sent to the gate bypasses cleanup and can leave that directory
  and the isolated scanner subprocess behind (go-silex/unkillable-kit#450).
- Production alerts now count Worker HTTP 5xx responses when Workers Logs SQL would
  silently return no matches for bound numeric status values (go-silex/unkillable-kit#454).

## unkillable-kit/v0.24.0 — 2026-12-03

### Upgrade notes

- **Product action:** If your App uses the `notifications` schema set, run schema sync and apply
  the migration from `0031_notification_retry_deadline.sql` to D1 before deploying the updated
  code. Schema sync adds the file; it does not apply it. Both User and Organization Delivery
  reads require the new column, including on the email path.
- **Product action:** If your App calls `insertLink` from `@kit/tasks/repos`, handle
  `TaskLinkWriteError` for rejected TaskLinks. In addition to checking that both tasks belong
  to the Organization, the write now refuses self-links, duplicates, a second parent, and
  cycles within a link kind (go-silex/unkillable-kit#440).
- **Product action:** To adopt Slack, sync the `slack` schema set and apply the migration
  from `0030_slack.sql` to D1 before deployment. For App composition, see the Example API
  changes in [go-silex/unkillable-kit#425](https://github.com/go-silex/unkillable-kit/pull/425/files)
  for the schema and journal and [go-silex/unkillable-kit#431](https://github.com/go-silex/unkillable-kit/pull/431/files)
  for the runtime wiring. For mentions, the Delivery wiring is updated in
  PR [go-silex/unkillable-kit#435](https://github.com/go-silex/unkillable-kit/pull/435/files).
  Start with the Example API's [Slack setup](https://github.com/go-silex/unkillable-kit/blob/8d4ce40ac5eef9dbcfdeb3dec2b4db75cb0ff9e1/apps/example-api/src/lib/slack-app.ts).
  Set the required `SLACK_*` variables from the [environment example](https://github.com/go-silex/unkillable-kit/blob/8d4ce40ac5eef9dbcfdeb3dec2b4db75cb0ff9e1/apps/example-api/.dev.vars.example)
  (see the [environment schema](https://github.com/go-silex/unkillable-kit/blob/8d4ce40ac5eef9dbcfdeb3dec2b4db75cb0ff9e1/apps/example-api/src/env.schema.ts));
  the previous key is optional. Register the callbacks built by the Slack setup, and use
  the [bot scopes](https://github.com/go-silex/unkillable-kit/blob/8d4ce40ac5eef9dbcfdeb3dec2b4db75cb0ff9e1/packages/slack/src/config.ts)
  and [User-link scope](https://github.com/go-silex/unkillable-kit/blob/8d4ce40ac5eef9dbcfdeb3dec2b4db75cb0ff9e1/packages/slack/src/authorize.ts)
  declared by the Package. Products not adopting Slack need no Slack configuration.
- **Breaking:** `DeliveryRow` from `@kit/notifications/repos` now requires
  `retryNotBefore: number | null`. If your code constructs a row, supply `null` when it has no
  retry deadline.

### Slack and notifications

- The new server-only `@kit/slack` Package lets an Organization connect one Slack workspace,
  resolves Users through an OIDC link or verified email, and lets server code list Slack
  channels and post Block Kit messages. The Example API already mounts the Slack and
  Organization destination routes and delivers Notifications through the Slack Channel
  (ADR-0021, go-silex/unkillable-kit#425, go-silex/unkillable-kit#431).
- Slack bot credentials are stored in AES-256-GCM envelopes. The previous key can still open
  them after rotation. Disconnect suspends sends before requesting revocation in Slack; if
  the result is inconclusive, the installation stays suspended until an admin retries
  (go-silex/unkillable-kit#425).
- A post to an Organization's Slack channel can mention an App User by their App User ID.
  The Package rereads Organization membership before calling Slack and only accepts a channel
  destination, not a direct or group message. It calls `users.info` at most once to validate a
  candidate from an OIDC link or verified email. With neither, an otherwise valid post uses
  the escaped display name when usable, without a mention token or a `users.info` call. Only a
  revalidated `U` or `W` ID can become a mention token
  (go-silex/unkillable-kit#430, go-silex/unkillable-kit#435).
- A stored provider retry deadline prevents a resumed Delivery attempt from sending early.
  The Example API stores the deadline on a best-effort basis; if that write fails, the
  Workflow's native retry delay still uses an eligible provider hint (go-silex/unkillable-kit#431).

### Organization and task writes

- The Example API now creates an Organization, its owner membership, system Organization Roles,
  and initial Module settings and grants in one D1 transaction using the new
  `provisionOrganization` export from `@kit/auth/repos/orgs` (go-silex/unkillable-kit#441).
- The Example API checks a task's Organization ownership and visibility when inserting a
  comment. Deleting the task and its comments now commits as one D1 transaction
  (go-silex/unkillable-kit#442).

### Package APIs

- `@kit/core` exports `isCivilDate`, `instantToCivilDate`, and `addCivilDays`. The Package
  README describes how to calculate French national holidays; it does not add a holidays API
  (go-silex/unkillable-kit#445).
- `@kit/db` exports `prepareD1BatchAssertion` and `executeD1Batch` for guarded D1 batches.
  Assertions can abort the transaction, and the batch preserves native statement metadata
  (go-silex/unkillable-kit#447).

### Delivery and diagnostics

- The Kit's inherited delivery rules now recognize a current, recorded, revocable standing
  mandate within its scope and require rechecking authorization before merge admission
  (go-silex/unkillable-kit#436).
- Harden error logging by limiting logs on the updated paths to allowlisted diagnostic fields
  (go-silex/unkillable-kit#446, go-silex/unkillable-kit#448).

## unkillable-kit/v0.23.0 — 2026-12-01

### CI

- `better-auth:check` gives its Wrangler builds and issuer probes one temporary Node compile
  cache per run, removed when the check ends. In a paired hosted Kit run, the check was about
  one and a half seconds faster per invocation (go-silex/unkillable-kit#208). It accepts and
  refuses the same cases. Products need no action.

### Kit App omission

- A Product may now also omit the Kit App `example-api` (ADR-0027 tranche 2,
  go-silex/unkillable-kit#366). Where it is carried, `apps/example-api 2` stays the Kit partition
  self-proof; a Product that omits it holds no Kit partition and validates its own declarations
  instead (ADR-0023 D1, D6, D8 and D10 and ADR-0024 D5 amended). Root then skips `openapi:check`
  and the `example-api` checks of `env:check`, while the root `.env.example` keys and secret scan
  still run. The `extract-dry-run` composition proof runs in a temporary App built from the same
  Packages and Kit SQL, and `wrangler-migrations:check` accepts a tree without any Wrangler
  configuration only when every Kit App that ships one is omitted. Root tooling no longer takes
  modules or Worker types from `example-api`. `lock-ranges:check` also accepts the
  `patchedDependencies` entry that `bun install` drops with the omitted rows, today that of
  `@hono/zod-openapi`, and `kit-upgrade` merges a Kit change to such an entry without manual
  resolution. The loader also refuses a partition line that is not a Product App's. The outer
  proof now builds a Product that omits all five Kit Apps and carries one partitioned Product App.
- **Product action:** None to keep `example-api`. To omit it, first upgrade to a Kit commit whose
  `omittable_apps` lists it, then, in a single commit of a dedicated pull request, add it to
  `config/product/omitted-kit-apps.json`, delete `apps/example-api/` and declare at least one
  partition of your own in `config/product/coverage-partitions.txt`, as
  `apps/<product>-<name> <N>` with N in 2-4 on a Product App that writes the coverage summary.
  Without that partition the loader refuses the declaration, because a push needs a non-empty
  partition plan. Packages and the Kit SQL in `packages/db/kit-schema` stay; root commands such
  as `openapi`, `db:migrate` and `db:seed` then fail loudly. See the Kit apps zone and _Omitting
  Kit Apps_ in the consumer contract (`docs/kit/product-consumer-contract.md`).

## unkillable-kit/v0.22.0 — 2026-12-01

### CI

- Root `CI` coverage packs the unpartitioned Kit-owned workspaces into jobs of about 90 seconds
  of measured work, `coverage-1` to `coverage-N`, instead of one job per Kit App plus `packages-N`
  groups of four (go-silex/unkillable-kit#279). Each workspace keeps its own Vitest run, floors
  and receipt; each unpartitioned Product App keeps its own job, and partitioned Apps are
  unchanged. The full Kit bar goes from 8 coverage jobs to 3, and a Kit run with the outer proof
  from 23 jobs to 18. Product runs shrink the same way: on the Product consumer whose runs set the
  weights, a complete run is expected to go from 27 jobs to 22. The exact count depends on the
  Product's Apps, partitions and omitted Kit Apps.
- **Product action:** If a ruleset or branch protection rule of your Product requires a check named
  `Root coverage packages-N` or `Root coverage apps__<kit-app>`, replace it with `ci` before
  merging the upgrade, or remove it if `ci` is already required: those checks no longer report,
  so the upgrade pull request would wait on them. Do not require a `Root coverage coverage-N`
  check instead; their number follows the selected workspaces. A Product that requires only the
  `ci` check needs no action.
- In the Kit tree, the Root `CI` plan now fails when the selected run would schedule more than
  20 jobs, the GitHub Free concurrency limit, and names the jobs of each kind
  (go-silex/unkillable-kit#401). The limit is shared by the whole organization, so queueing behind
  other runs still counts toward the 300-second budget. Products are not checked and need no
  action.

### Local gates

- The tooling lane selector now writes on stderr which rule ran or skipped the lane, for example
  a new branch, a Kit push to `main`, the first changed path that matched or the number of paths
  checked: `tooling lane: run (new branch: "refs/heads/topic")`. Local pre-push shows that line;
  the decision, the `tooling lane: run|skip` line on stdout and the exit status are unchanged
  (go-silex/unkillable-kit#218). Products need no action.

### Example App

- **Product action:** Apply the same rate limits to any copied Example API flows. The Example API now
  limits invitations to 20 per hour per authenticated inviter across Organizations, in addition to
  the existing 20 per hour per Organization, and limits Organization creation to 10 per day per
  authenticated User (go-silex/unkillable-kit#411).

### Auth

- **Product action:** Sync and apply the `credential_generation` Kit schema migration before
  deploying this release; the migration is additive, so the previous release keeps working on the
  migrated schema. Hosted MCP clients must authorize once after the upgrade. A password reset, a
  signed-in password change or an account disable now retires every earlier hosted MCP grant, and
  re-enabling the account does not restore it (go-silex/unkillable-kit#412).
- **Product action:** If your Product copied the Example API MCP identity ticket routes, record
  the User's current credential generation when minting a ticket and refuse redemption when it has
  changed. The Example API now does both: a password reset, a signed-in password change or an
  account disable retires earlier unspent tickets, and a mint whose generation read is unavailable
  answers the generic `503` without issuing a ticket (go-silex/unkillable-kit#416).

## unkillable-kit/v0.21.0 — 2026-12-01

### Kit App omission

- A Product may now omit the Kit Apps `example-web`, `mcp-example`, `starter-api` and
  `starter-web` (ADR-0027 tranche 1, go-silex/unkillable-kit#365). Zero-edit then accepts only the
  deletion of their inherited paths. Root runs no proof whose subject is an omitted App, and
  Packages stay covered. Wrangler and migration discovery never enter an omitted App, and
  `kit-upgrade` prunes upstream changes to it. The Kit still proves every App, including an outer
  proof that builds a Product omitting all four. The root manifest now declares `wrangler` as a
  devDependency for the tooling self-tests.
- **Product action:** Run `kit-upgrade` with Git 2.38 or later whenever the checkout holds ignored
  files, such as `node_modules`. Before merging, it now previews the merge so that Git never
  overwrites an ignored file. An older Git stops it before the merge with "Git 2.38 or later is
  required to preview the merge for ignored files", and the checkout is left unchanged.
- **Product action:** None to keep every App; omission is opt-in. To omit Apps, first upgrade to a
  Kit commit that lists them in `omittable_apps`, because eligibility is read from the inherited
  zones file. Then, in a single commit of a dedicated pull request, add
  `config/product/omitted-kit-apps.json` as a regular file of strict JSON, for example
  `{ "version": 1, "apps": ["example-web", "mcp-example"] }`: `version` is 1, `apps` lists
  distinct Kit App names in any order, and no other key is allowed. Delete each listed
  `apps/<name>/` with `git rm -r`, and move out or remove any other file left on disk under it;
  ignored `node_modules`, `dist`, `.turbo`, `.wrangler` and `coverage` content may stay. Check
  that no remaining workspace depends on an omitted App's package, and that no Product coverage
  tier, partition or zero-edit exception names a path under an omitted App, then run the full bar.
  Leave the omitted workspaces' `bun.lock` rows alone: `kit-upgrade` and `lock-ranges:check`
  accept both lock states, those rows still present or pruned by `bun install`. With a
  declaration, `kit-upgrade` merges without rename detection. It resolves a `bun.lock` conflict
  itself only when the Product's lock pruned omitted-App rows; otherwise it stops for manual
  resolution, as without a declaration. To carry an App again, restore it from the inherited
  commit and drop its entry in one commit, deleting the declaration when that was its last entry
  and rerunning `bun install` if it had pruned the App's lock rows. See _Omitting Kit Apps_ and
  _Pulling kit upgrades_ in the consumer contract (`docs/kit/product-consumer-contract.md`).

### Dependencies

- Update Wrangler to 4.169.0 with regenerated Worker declarations for every Kit Worker
  (go-silex/unkillable-kit#362). The workerd 1.20261127.1 declarations add the OIDC token and
  RealtimeKit binding types and remove no declaration. Worker uploads now send `database_id` for
  D1 bindings; Wrangler configuration is unchanged.
- **Product action:** If a Product Worker App commits its Wrangler declarations and checks them
  with `wrangler types --check`, run `bun run types` in that App after the upgrade and commit the
  result. If the regenerated file exceeds the line cap of its entry in
  `config/product/file_exemptions.txt`, raise that cap in the same commit: the staged file-length
  check refuses the commit otherwise. Apps scaffolded by the Kit generate their declarations before
  each `typecheck`.

### Local gates

- After a `bun.lock` change, `bun install --frozen-lockfile` is enough for local Vitest runs to
  match a clean install: Vitest no longer keeps modules transformed against the previous
  dependency tree in `node_modules/.vitest-cache`. Every install now has the next Vitest start
  clear that cache, without removing it under a run in progress; that first run has no cached
  modules. A run before the install still tests the old tree (go-silex/unkillable-kit#381).
  Products inherit the change with the Kit upgrade and need no action
  (go-silex/unkillable-kit#377).
- Import-boundary rules R1 to R6 now check every file under `packages/` and `apps/` that Git
  tracks, that `HEAD` holds or that Git would track, whatever its directories are named; a file in
  a nested `build/`, `dist/` or `coverage/` directory was skipped (go-silex/unkillable-kit#389).
  Output that an ignore rule keeps untracked is still left out. R1 to R6 read the non-test source
  files of that list; R7 reads all of its Package code, tests and fixtures included. A new file is
  checked before it is committed. The check runs at the top of a Git work tree and exits 2
  anywhere else.
- **Product action:** If a Product App keeps files that Git tracks or does not ignore under a
  directory named `build`, `dist`, `coverage`, `.turbo`, `.wrangler` or `node_modules`, run
  `bun run import-boundary` after the upgrade. Fix any import it reports; if those files are
  generated output, ignore them in `.gitignore`, stop tracking them with `git rm --cached` and
  commit both before running the check again: it still reads every file that `HEAD` holds.
- `bun run test:ci-join-no-node` no longer fails in a Product clone whose `bun.lock` holds a
  source listed only in `config/product/lock-policy.json` (go-silex/unkillable-kit#395). Its Kit
  fixture copied the Product lock and judged it with the Kit lock policy alone. In a Product clone
  the fixture now uses the `bun.lock` of the Kit commit named in `config/product/inheritance.json`;
  the Product lock is still judged by `lock-provenance:check`. Products need no action.

### Kit schema

- The Kit SQL source moves from `apps/example-api/migrations/` to Package data at
  `packages/db/kit-schema/` (go-silex/unkillable-kit#364). Each file keeps its name and bytes, and
  each catalog id and `kitSha256` is unchanged. `@kit/db/kit-schema` exposes the directory, so no
  Package test reads `apps/`. `migrations-contract:check` judges the source as its own chain in the
  Kit and in a Product, and import-boundary rule R7 refuses a literal Kit App path in Package code.
  Products need no action: the Kit journal `apps/example-api/migrations/` keeps the same files,
  Product copies keep their `kit-source:` headers, and `scripts/kit/kit-schema-sync.ts --check` on
  a Product synced before the move exits 0.

### Validation

- Importing `@hono/zod-openapi` as an ES module no longer keeps every Zod locale in a Worker
  bundle. A Kit patch of `@hono/zod-openapi@1.6.3` hands `extendZodWithOpenApi` the Zod `ZodType`
  alone instead of the Zod namespace object, and `example-api` imports Zod as
  `import * as z from 'zod'` instead of taking `z` from `@hono/zod-openapi`. The `example-api`
  production upload now holds the English locale only and drops from 3,244.35 KiB (601.08 KiB
  gzip) to 2,705.72 KiB (533.04 KiB gzip). Code that reads `z.locales` still bundles them all.
  The OpenAPI document, the exported `z`, Zod issues and message text are unchanged.
  `zod-locales:check` runs in `validate:full`: it builds each deploy profile of the Kit Worker
  Apps but `mcp-example` and fails when its Worker entry bundle holds a Zod locale other than
  `en`; modules uploaded beside that bundle are not read. The patch goes away at the first
  `@hono/zod-openapi` release that ships the change proposed in honojs/middleware#2286; a
  Product that resolves another version does not get it (go-silex/unkillable-kit#224).
- **Product action:** The lint rule on Zod imports now covers every App, Product Apps included,
  and also refuses `z` imported from `@hono/zod-openapi`. Replace `import { z } from 'zod'`,
  `import z from 'zod'` and `z` imported from `@hono/zod-openapi` with
  `import * as z from 'zod'` (`import type * as z from 'zod'` where only types are used). A
  module that calls `.openapi()` on a schema and has no other runtime import of
  `@hono/zod-openapi` adds `import '@hono/zod-openapi'`; an import that brings only types does not
  load it, so `.openapi()` can be undefined when that module loads first.
  `bun run zod-locales:check apps/<app>` checks that the Worker entry bundle of a Product App holds
  the `en` locale only.

### Release notes

- `doc:check` now refuses a change to a released CHANGELOG section
  (go-silex/unkillable-kit#383). After a release, merging `main` into an older branch can move
  that branch's `## Unreleased` entries into the new release section without a conflict.
  `release-prepare.ts --check-changelog` compares each release section with its text at its own
  tag, or at the oldest merged tag that carries it, and names the line and section that differ.
  It reads local tags only: a clone without tags or a shallow clone prints that nothing was
  compared, and a tag whose CHANGELOG fails the current grammar is skipped and listed.
- **Product action:** `--check-changelog --product` applies the same rule to the Product
  CHANGELOG with the Product's own tags, and refuses the removal of a Product CHANGELOG that a
  merged tag publishes. If it reports a section that differs from its tag, restore the tagged
  text and move newer entries under `## Unreleased`.

### UI

- Add `FormOverlay` to `@kit/ui` for creation on the owning screen: use a Dialog for short forms,
  a Sheet for long forms, and a Popover only for tiny anchored actions. Notes and tasks demonstrate
  the pattern, including `returnFocusRef` for triggers that do not receive focus on click.

## unkillable-kit/v0.20.0 — 2026-11-30

### Dependencies

- Update `@cloudflare/workers-oauth-provider` to 1.4.0 in `@kit/mcp` and the MCP Example App
  (go-silex/unkillable-kit#350). A new authorization from a client resolved from a Client ID
  Metadata Document (CIMD) no longer revokes the User's earlier OAuth grants from that client:
  that `client_id` is shared by every installation of the client, so an earlier OAuth grant may
  belong to another device or agent still in use. A registered client still replaces the User's
  earlier OAuth grant for that client and resource. A reauthorization test in `@kit/mcp` pins
  both.
- **Product action:** Raise the `@cloudflare/workers-oauth-provider` range of each App that
  imports `@kit/mcp/hosted` to `^1.4.0` and regenerate the Product lock with Bun 1.4.5. Earlier
  CIMD OAuth grants now persist until they are revoked or expire. A Product that relied on
  reauthorization to retire them revokes them explicitly, as the `@kit/mcp` README describes
  (`listUserGrants`, `revokeGrant`). A rollback to 1.3.x does not reliably make reauthorization
  retire the CIMD OAuth grants that 1.4.0 wrote: revoke them explicitly there too.

### Auth

- Purge expired `rate_limit_buckets` rows for every key, including keys never charged again, such
  as a third party's e-mail typed once (go-silex/unkillable-kit#238). `purgeExpiredRateLimits`
  (`@kit/auth/repos/rate-limit`) deletes up to 500 rows per run whose window started 25 h ago or
  more, off the request path; the Example and Starter APIs call it from an hourly Cron.
  `assertRateLimit` now answers 500 for a window longer than 24 h (`RATE_LIMIT_MAX_WINDOW_MS`). No
  D1 migration.
- **Product action:** In each App that uses `assertRateLimit` or mounts Better Auth, add the
  hourly schedule `"0 * * * *"` to the cron list in effect in each deployed environment:
  `[triggers]` in its `wrangler.toml` and every `[env.<name>.triggers]` that replaces it, as the
  Example API's `[env.production.triggers]` does. Keep the schedules already listed; staging keeps
  `crons = []` unless it lists the purge. In the App's `scheduled` export, run
  `await purgeExpiredRateLimits(createDb(env.DB, schema))` when `controller.cron` is
  `'0 * * * *'`; an existing `scheduled` handler routes that schedule to the purge beside its
  current work. See the D1 rate limit row of `docs/kit/product-consumer-contract.md`. A run deletes
  up to 500 rows and may read the whole table: before enabling it or raising its frequency, check
  that the account's D1 daily read and write allowance leaves room for it beside request traffic
  and every Worker that shares the account. Move any `assertRateLimit` window over 24 h to 24 h or
  less first.

### CI

- A Product coverage declaration names Product Apps only (ADR-0024 D2). `test:coverage` refuses a
  line of `config/product/coverage-order.txt` that names any other workspace and a line of
  `config/product/coverage-partitions.txt` that names a Kit App, in local runs, pushes, both
  pull-request Coverage plans and the join (go-silex/unkillable-kit#294). Such a line let a
  Product-only pull request change a Kit workspace's CI coverage topology without running it. A
  package in a kit-mode clone no longer takes its tier from the Product file.
- **Product action:** Only where a coverage declaration names a workspace this release refuses.
  Before upgrading, remove each line of `config/product/coverage-partitions.txt` that names a Kit
  App and each line of `config/product/coverage-order.txt` that names anything but a Product App.
  A kit-mode clone that tiered a package in `coverage-order.txt` moves that tier to a `COVERAGE_*`
  array in `scripts/kit/test-coverage.ts`. A Product without such lines has nothing to do.

## unkillable-kit/v0.19.0 — 2026-11-30

### Dependencies

- Update Wrangler to 4.168.0 with regenerated Worker declarations for every Kit Worker
  (go-silex/unkillable-kit#355).
- **Product action:** If a Product Worker App commits its Wrangler declarations and checks them
  with `wrangler types --check`, run `bun run types` in that App after the upgrade and commit the
  result. Apps scaffolded by the Kit generate their declarations before each `typecheck`.
- Update Better Auth to 1.7.28 (go-silex/unkillable-kit#356). Session cookie signing and
  `getSession` are unchanged. `POST /api/auth/revoke-session` now answers `{ status: false }` when
  the owned session survives the deletion, and makes one more D1 read.
- **Product action:** When OIDC is enabled, the provider now requires `better-auth`,
  `@better-auth/core` and `@better-auth/oauth-provider` at exactly `1.7.28`; otherwise the first
  auth request fails. Raise each App's `better-auth` range to `^1.7.28` and regenerate the Product
  lock with Bun 1.4.5; keep the inherited `@better-auth/core` override and Better Auth's exact
  `better-call` dependency. A Product that calls `/api/auth/revoke-session` directly reads the
  response `status` rather than relying on HTTP 200, and allows one more D1 read in any budget
  for it.

### CI

- The Dependabot alert notifier's App token requests only read access to Dependabot alerts.
  `actions-pin:check` refuses an `oven-sh/setup-bun` step without `no-cache: true` in any job that
  mints a CI App token or may write, steps of local composite actions and Product workflows
  included (go-silex/unkillable-kit#347).
- **Product action:** A Product that copied `product-release-prepare.example.yml` adds
  `no-cache: true` to its `oven-sh/setup-bun` step; `actions-pin:check` refuses the copy
  otherwise. If the copy pins `actions/create-github-app-token` differently from the other
  workflows of its tree, align it: the check already refuses diverging pins of one action, and
  the template now carries the Kit's pin.
- The merge gate writes text read from the GitHub API to the step log in one escaped form that
  never reads as a workflow command, and forwards guard stderr as one line. Its authorization read
  holds a PR whose comment history passes 1,000 comments or 11 list requests as unreadable, without
  holding other PRs (go-silex/unkillable-kit#353). No Product action.

## unkillable-kit/v0.18.0 — 2026-11-30

### Deploy

- The Cloudflare guards work again when a Product script sources them, as the v0.16.0 showcase
  scripts did. `scripts/kit/cf-builds/require-deploy-branch.sh` is restored as a sourced shim for
  `require_deploy_branch`; `require-deploy-sha.sh` and `require-bun-version.sh` again define
  `require_deploy_sha`, `require_bun_version` and `package_bun_version` when sourced, instead of
  replacing the calling shell, and still run as before (go-silex/unkillable-kit#341). The sourced
  `require_*` guards now run Bun: without `bun` on `PATH` they fail with status 127, which stops
  the script like a refusal (the SHA assignment only under `set -e`, as before). A script that
  installs Bun under `$BUN_INSTALL` puts `$BUN_INSTALL/bin` on `PATH` before it calls a sourced
  guard.
- **Product action:** In a Product script that sources a Kit guard, replace each guard call with
  its Bun command, with absolute `$ROOT` paths because a dashboard deploy command does not
  guarantee the working directory, then remove the `source` lines the script no longer needs.
  Replace `require_deploy_branch "$ROOT" deploy` with the command in `docs/kit/deploy-verify.md`
  § Branch guard (`build` in a build script), after the script's existing branch-variable
  cleanup, for example `unset CF_PAGES_BRANCH`, then `unset WORKERS_CI_BRANCH` when `WORKERS_CI`
  is empty. Replace
  `DEPLOY_SHA="$(require_deploy_sha "$ROOT")"` with
  `DEPLOY_SHA="$(bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" "$ROOT/scripts/kit/cf-builds/require-deploy-sha.ts")"`
  and `require_bun_version "$ROOT"` with
  `bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" "$ROOT/scripts/kit/cf-builds/require-bun-version.ts"`.
  The sourced functions stopped the script on refusal; without `set -e`, end each command, the SHA
  assignment included, with `|| exit`. The commands read only exported variables: export
  `WORKERS_CI_BRANCH`, `CF_PAGES_BRANCH`, `WORKERS_CI` and `WORKERS_CI_COMMIT_SHA` when the script
  sets them itself. A script that calls `package_bun_version` to install Bun keeps sourcing
  `require-bun-version.sh` until it has its own pin reader, which it needs before
  go-silex/unkillable-kit#308 removes these shims.

### Local gates

- A push whose every update deletes a remote ref, such as `git push origin --delete <branch>` or
  a tag deletion, no longer runs `validate:full` or the tooling lane: it sends no object of the
  repository. The upstream guard and the secret scan still run. A deletion beside any other
  update, or a push Git reports with no update, keeps both lanes. Submodule commits that a
  recursive push sends were never validated by these lanes, and still are not.
  Products inherit the hook with the Kit upgrade (go-silex/unkillable-kit#338).

### Root

- `bun.lock` gives 80 rows the `libc` or `hasInstallScript` value that the registry publishes;
  versions are unchanged. A Product upgrading across this Kit version now inherits rows that its
  own `lock-provenance:check` accepts as new (go-silex/unkillable-kit#330). In the Kit tree,
  `lock-provenance:check` requires each field wherever the registry publishes it, on every row it
  checks, because a Dependabot Bun update removes both from every row it writes. A Product still
  accepts their absence on a row whose ID is in its base. No Product action.

## unkillable-kit/v0.17.0 — 2026-11-30

### Example Web

- On a protected 401, the app closes the protected screen and checks the session. An expired
  session returns to sign-in; a valid session reloads the screen without retrying in a loop.
  Changing principals also closes open dialogs from the previous session
  (go-silex/unkillable-kit#262).

### CI

- Jobs that hold a CI App token (deploy gate, release preparation, staging pin, Dependabot alerts)
  install a fresh Bun instead of restoring one from the Actions cache, as deploy verification
  already does. No Product action.
- The Product Dependabot scan ignores version updates for dependencies declared in Kit workspaces
  (root and workspace manifests). Product-only dependencies keep weekly updates; alerts are unaffected
  (go-silex/unkillable-kit#337).
- **Product action:** The Kit upgrade scan refresh regenerates `.github/dependabot.yml`; after a
  manual merge, run the generator as documented in the Product consumer contract. Close open
  Product Dependabot PRs for Kit-declared dependencies.

### Root

- **Product action:** Run `bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/configure-product-dependabot.ts`
  instead of `node scripts/kit/configure-product-dependabot.cjs`. The old path delegates to Bun until
  go-silex/unkillable-kit#308; upgrade scripts already using it still work. Run
  `bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/resolve-tree-identity.ts` to classify the checkout.
- Merge on Green and Dependabot Auto-merge now run on Bun, with the same v1 authorization
  receipts and CI App configuration (go-silex/unkillable-kit#307).
- **Product action:** In a quiet window, drain queued and running Merge on Green and Dependabot
  Auto-merge jobs. Upgrade the workflows and Kit scripts together on every protected base: the
  default branch and `staging` if present. After landing on all bases, check again for old gate
  runs and drain them before resuming activity that triggers either gate. Do not rerun old jobs.
  No configuration change is required.
- **Product action:** Products may switch Cloudflare dashboard build commands and deploy scripts
  to the `require-bun-version.ts` and `require-deploy-sha.ts` commands documented in the deploy
  runbooks. The corresponding `.sh` paths remain compatibility shims until go-silex/unkillable-kit#308.
- The ordered coverage and local one-shot design-system smoke runners now use Bun and TypeScript.
  `bun run test:coverage` and `bun run test:e2e:ci` are unchanged (go-silex/unkillable-kit#306).
- The file-length, folder-size, Zod-major, AGENTS ADR and Wrangler migrations checks now run on Bun. Existing package commands, environment controls and Product exemption registers are unchanged (go-silex/unkillable-kit#306).
- The Lefthook hooks, the TruffleHog check, actionlint, CI install, the inheritance preflight, the
  staging push and the worktree helpers run on Bun and TypeScript (go-silex/unkillable-kit#306).
- **Product action:** Before go-silex/unkillable-kit#308, point Product CI at
  `scripts/kit/ci-install.ts` and `.dev/stack.yml` `commands.worktree_teardown` at
  `scripts/kit/worktree-teardown.ts`, launched with
  `bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install`. Leave
  `commands.worktree_setup` and `worktree.setup` unchanged: the stack contract pins them to the
  inherited Kit values, which still call `scripts/kit/worktree-setup.sh`. The old paths delegate to
  Bun until removal (go-silex/unkillable-kit#306).
- Kit gate self-tests now run on Bun with the existing `bun run test:*` commands
  (go-silex/unkillable-kit#306).
- Product lifecycle tooling (extraction, onboarding, upgrades and schema sync) runs on Bun.
  Existing `bun run` task names are unchanged (go-silex/unkillable-kit#306).
- **Product action:** In Product workflows and copied validation scripts, replace
  `bash scripts/kit/kit-schema-sync.sh` with
  `bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts`,
  keeping all arguments. Point any root-discovery probes at the new `.ts` file as well.
  The old path forwards until Products migrate (go-silex/unkillable-kit#308).
- Root gate tasks drop inherited `ROOT`, `*_ROOT`, and `QG_*`, including quality-check opt-outs.
  They also drop Git checkout, object-store and ancestry overrides; repository identity outside
  GitHub Actions; debt and extraction policy overrides; alternate zero-edit zones and AGENTS
  files; and harness overrides and file-length scratch state. Direct scanner calls still accept
  fixture settings (go-silex/unkillable-kit#273).
- **Product action:** `bun run zero-edit` now runs on Bun. Use the existing `bun run` commands
  for the migrated scanners and keep the inherited pre-push hooks (go-silex/unkillable-kit#306).

## unkillable-kit/v0.16.0 — 2026-11-29

### Root

- `bun run kit-upgrade` commits the Kit merge as `chore(kit): merge Kit <first 12 hex of the tip>`,
  which the inherited commitlint hook accepts. Git's default `Merge commit '<sha>'` was refused
  and left the merge open (go-silex/unkillable-kit#258).
- **Product action:** None once a Product has this fix. The upgrade that brings it still runs the
  older script, which stops at commitlint: commit that open merge with
  `git commit -m 'chore(kit): merge Kit'`, then run the Dependabot scan refresh and `zero-edit`
  as `docs/kit/product-consumer-contract.md` § Pulling kit upgrades describes
  (go-silex/unkillable-kit#258).
- `create-product` consistently refuses exported `LEFTHOOK*` overrides, and the Dependabot
  workflow no longer skips matching security PR alerts if the text writer gets a broken pipe
  (go-silex/unkillable-kit#271).

## unkillable-kit/v0.15.0 — 2026-11-29

### Root

- `lock-provenance:check` accepts a young version that the Product lists under the optional
  `minimumReleaseAgeExcludes` key of `config/product/lock-policy.json`: exact `name@version`
  entries, with the grammar of the Kit list in `bunfig.toml`. The Kit refuses that key in either
  policy file, so its own exemptions always reach Products through `bunfig.toml`. The age check
  now covers every new or changed registry row, a changed source or registry included; rows that a
  `sources` entry admits are not age-checked. When the settings get stricter against the base (the
  last exemption of a locked version dropped, a higher `minimumReleaseAge`), it also covers the
  locked registry rows they reach. From a compliant base, every checked `main` tip thus keeps its
  registry rows within its own policy, and a Product syncing `upstream/main` never waits for rows
  the Kit already admitted (go-silex/unkillable-kit#296).
- **Product action:** None to keep current behaviour: an existing `config/product/lock-policy.json`
  needs no change. To exempt a young Product dependency, only for a security fix or an explicit
  operator decision, list each exact version, young transitives included, under
  `minimumReleaseAgeExcludes` in `config/product/lock-policy.json`; a new file also needs the keys
  `sources`, `scopes` and `trustedDependencies`, empty when unused. The PR records the exact list,
  why it cannot wait and when each version passes the three-day gate. Resolve with Bun's one-shot
  `--minimum-release-age-excludes` flag: since v0.14.0 the flag alone no longer passes the check.
  Remove an entry once its version passes the gate; dropping the last exemption of a younger
  locked version is refused (go-silex/unkillable-kit#296).

## unkillable-kit/v0.14.0 — 2026-11-29

### Root

- Before it plans or runs anything, in every mode, the Root gate checks `bun.lock` and the
  root install settings offline: package rows use the default registry; root `.npmrc` and the
  root `.env*` files Bun loads set no package source, proxy, TLS, cache, config-path or script
  setting that Bun reads; `trustedDependencies` is an explicit array; every package row is
  reachable from the workspaces; and each non-workspace dependency edge of a row resolves by
  name (and range, except peers) to a locked row, where a missing optional or peer row is allowed.
  Version 1 and 2 locks are read; a version 3 lock (written for scoped overrides) is refused.
  `bun run lock-provenance:check` runs the same check; exceptions are listed in
  `config/kit/lock-policy.json` and, in a Product, `config/product/lock-policy.json`
  (go-silex/unkillable-kit#265).
- **Product action:** None for a Product whose locked packages all come from the default
  registry, whose `bun.lock` is not version 3 (scoped overrides), that trusts no dependency, and
  whose root `.npmrc` and `.env*` files set no package source, proxy, TLS, cache, config-path or
  script setting that Bun reads. The `.env*` scan reads lines on their own, so such a key on a
  line inside a quoted multiline value is refused too. Otherwise remove scoped overrides and
  regenerate `bun.lock`, remove any setting that cannot be listed, and add
  `config/product/lock-policy.json` with all three keys `sources`, `scopes` and
  `trustedDependencies` to keep the rest: each scope registry under `scopes` (its `.npmrc`
  credential is then accepted), each other approved row (git, tarball, `file:`, `link:` or
  another URL) under `sources` with the exact `id`, `url` and `integrity` of its lock row (`""`
  for an absent slot), and each trusted package under `trustedDependencies`. The policy admits
  rows; it configures no install and enables no script (go-silex/unkillable-kit#265).
- The strict JSONC reader that Root checks share keeps a `"__proto__"` key as an ordinary key.
- `bun run lock-provenance:check`, the first task of `validate:full` and now also a step of the
  CI `coverage-plan` job, before any install, checks each `bun.lock` registry row that is new or
  changed against a base with the registry: the pull request's merge parent, the pushed
  `before` commit, or locally the merge base with `origin/HEAD`; without a base, every registry row.
  Integrity, dependency maps, `bin`, `os` and `cpu` must be what the registry published, and a
  version new to the lock must be at least `minimumReleaseAge` old unless listed in
  `minimumReleaseAgeExcludes`. Rows are selected, and the registry queried, for a new or changed
  registry row, a changed registry setting, a missing base, or `--all`, which selects every
  registry row; workspace rows and rows listed under `sources` are never queried. Without a
  selected row the check needs no network access (go-silex/unkillable-kit#266).
- **Product action:** These checks also apply on the default registry. A young version resolved
  with the one-shot `--minimum-release-age-excludes` flag is refused: wait until it is old enough,
  or upstream its exemption to the Kit. A selected row that `packageExtensions` extends is
  refused; the rule lives in the Kit-owned root `package.json`, so its removal goes through the
  Kit. A root `.npmrc` registry credential must reference an environment variable, one line per
  listed HTTPS registry, such as `//<registry>/:_authToken=${NAME}`; a literal credential, one
  that also applies to an `http:` registry (directly or from a parent path) and one in a registry
  URL path in `.npmrc` or `lock-policy.json` are refused. Export the variable locally. Inherited
  CI passes no registry credential to this check or to installs: if either needs authentication,
  defer the upgrade until the Kit supports it (go-silex/unkillable-kit#266).

### UI

- `PopoverContent` and `AlertDialogContent` accept an optional `container` for the portal. When omitted, placement is unchanged.
- `DropdownMenuContent` accepts an optional portal `container`; the default is unchanged.

### CI

- New opt-in `Staging pin` workflow: after each `deploy/main` promotion by the CI App, it does
  nothing when `staging` already contains `deploy/main`, fast-forwards `staging`, or pushes a
  merge whose tree equals `deploy/main`; it fails red without a push on a conflict, a different
  merged tree or a missing `staging`. It checks the sender before checkout and skips
  superseded sources; normal `deploy/staging` checks still apply (go-silex/unkillable-kit#281).
- **Product action:** `bun run kit-upgrade` stops before the merge, whether or not the Product
  opts in: the new `staging-pin.yml` adds a line that uses `actions/create-github-app-token`, at
  the pin the other Kit workflows already use. Establish the effective `CI_APP_ID` mode, then run
  the script's merge lines by hand, as `docs/kit/product-consumer-contract.md` describes for a
  new token pin (go-silex/unkillable-kit#281).
- **Product action:** To opt in, on a trunk + staging pin Product (never a staging-train) whose
  CI App already runs the Deploy gate: create `staging` from an admitted commit if it is
  missing, check that the rules of `staging` let the CI App push to it, set the repository
  variable `HEAD_AUTH_BOT_USER_ID` to the CI App bot's numeric user ID, and add
  `config/product/staging-pin.json` with `{"enabled": true}` on `main`. If the pin fails on a
  conflict or a different tree, reconcile `staging` manually without rewriting history
  (go-silex/unkillable-kit#281).
- The short jobs of `PR Title`, `Close linked issues`, `Release preparation`, `Deploy gate`,
  `Dependabot Auto-merge`, `Dependabot alert → Slack` and `Secret scan`, and the first job of
  `Deploy verify`, run on the 1-vCPU `ubuntu-slim` runner instead of `ubuntu-latest`. Their steps
  and timeouts are unchanged, all at 15 minutes or less. In a private repository, GitHub bills a
  slim runner minute at a third of a standard one. The `Deploy verify` job that waits for a deploy
  stays on `ubuntu-latest`: a slim runner stops a job at 15 minutes (go-silex/unkillable-kit#280).
- A tooling selector that cannot load, that throws before it decides, or that ends without its
  decision now runs the tooling lane, in the pre-push hook and in the CI step _Select tooling
  lane_, which also writes a warning. Before, Bun's status 1 for such a selector read as a decision
  to skip. Only the selector's decision skips the lane: status 3 with the line
  `tooling lane: skip`; 2 still refuses a push. Whatever the selector reports, the hook now
  refuses an update that does not push the checked-out commit, which its lanes check. Products
  inherit the hook and the workflow with the Kit upgrade (go-silex/unkillable-kit#272).
- `Merge on Green` skips the evaluation job of a workflow completion when the completed run is
  from this repository, was not dispatched, and its payload `pull_requests` is an explicit empty
  list: the webhook lists no pull request. In the Kit that covers push runs on the default
  branch, runs started by another completion (`Deploy gate`, `Deploy verify`,
  `Release preparation`) and closed pull requests' runs (`Close linked issues`). The skipped
  evaluation starts no runner. Runs that list a pull request, dispatched runs, fork runs and
  payloads without a list evaluate as before, and every evaluation still reads authorization and
  checks afresh. Skipped completions no longer rescan open pull requests by chance: after a
  transient hold, a pull request waits for its next wakeup or a dispatch. Replayed over
  November, 39 % of the Kit's completions would have been skipped (go-silex/unkillable-kit#277).
- The three `Merge on Green` jobs also run on `ubuntu-slim`; the evaluation job's 15-minute
  timeout equals the slim job limit (go-silex/unkillable-kit#277).
- On a Product pull request, Root coverage keeps the Kit-owned workspaces when the pull request
  upgrades the Kit: `upstreamCommit` in `config/product/inheritance.json` differs between the base
  and the checkout, or the base marker is missing or holds no full commit SHA. A Product checkout
  whose marker is missing or unreadable still fails preflight first. A padded or uppercase SHA
  reads as the same commit. A symlink in the base or checkout tree also keeps the full bar, since
  Git paths no longer show what a check reads (go-silex/unkillable-kit#278).
- On a Product pull request, and on a pre-push proven to one, the tooling selector runs the lane
  only for a Kit upgrade, a symlink in either tree, a zero-edit exception covering a tooling
  input, a path that coverage selection does not count as Product-owned, or a Product file that a
  self-test reads: App manifests,
  `config/product/coverage-order.txt`, `config/product/coverage-partitions.txt`, the inheritance
  marker, the exceptions file and any path a self-test names, fixture paths included. Other
  Product configuration, scripts, documents and `product-*` workflows no longer run it; CI push
  selection is unchanged. With selection `false`, a pull request now skips the three `Tooling`
  jobs instead of starting them to skip their steps, and `ci` accepts that skip only for that
  exact, case-sensitive value (go-silex/unkillable-kit#278).

## unkillable-kit/v0.13.0 — 2026-11-29

### Auth

- `createBetterAuth` (`@kit/auth/factory`) reads its options and checks its configuration when
  called, as before, and builds the Better Auth instance, its Drizzle database, the provider
  composition and the plugins on the first use of the handle it returns. Request authorization
  reads the session cookie issuer without building it, so a request that does not reach Better
  Auth no longer constructs it: in the reference composition, every route outside `/api/auth/*`.
  Each call still builds and owns its own instance from the options as they were at the call;
  `createOidcProvider` likewise reads its login and consent pages when called. Nothing is shared
  across requests (go-silex/unkillable-kit#226).
- An error thrown while building the instance, by Better Auth or by the provider composition, now
  surfaces on the first use of the handle, not from `createBetterAuth`, and a route that never uses
  the instance no longer fails on it. The Kit's configuration checks (secret, trusted origins,
  e-mail, base URL, Google sign-in) still throw from the call. The OIDC provider's version check
  still runs when the instance initialises its context, which now happens only after first use.

### Changelog page

- New `@kit/changelog`: a changelog page whose GIFs, videos and images live in the Product's own
  R2 bucket. The root validates a source-controlled catalog (`defineChangelog`) and localizes it
  (`changelogView`, `changelogViewSchema`); `@kit/changelog/server` serves only the media keys the
  catalog lists, with `HEAD`, `ETag`, byte ranges and a revalidated private cache, so a browser
  without a valid session cannot reuse them; `@kit/changelog/react` renders the page. The Kit
  mounts no route and adds no table: a Product composes it from the package README, and nothing
  changes for a Product that does not (go-silex/unkillable-kit#257).
- `bun run changelog:media -- --config <wrangler.toml> …` uploads media to the Product bucket under
  content-addressed keys with the App's own Wrangler, without prompting, and refuses a bucket with
  Basin Catalog enabled; `--json` prints a machine-readable result.
- Example API serves `GET /api/changelog` and `GET /api/changelog/media/{key}` behind the browser
  session; Example Web's What's new page reads them, also when the API has its own origin. Its
  release notes no longer ship in the SPA bundle.
- `@kit/storage`: `KitR2Bucket.get` and `StorageClient.get` accept an optional byte range, and
  `head` reports the object size and HTTP ETag when the binding does. Existing callers and test
  doubles are unchanged.

### CI

- A Tooling CI job runs two tasks of its shard at a time, and its log keeps one block per task.
  On the hosted Kit runner the slowest `Validate tooling` step took 93.5 s instead of 132 s, and
  the last Tooling job ended 128 s into the run instead of 160 s (medians of six runs each).
  Product runners were not measured (go-silex/unkillable-kit#233).
- `test:root-gate` is now four tooling tasks, one per self-test file: `test:root-gate`,
  `test:ci-preflight`, `test:root-gate-ci-context` and `test:product-root-gate`, each with its
  own `root-gate:task` record. The shard plan weighs all 44 tasks by their median duration with
  two tasks at a time (go-silex/unkillable-kit#235).
- The Tooling shard plan is made for two tasks at a time. It deals the four Better Auth groups
  first, so that they are spread over the shards: two groups side by side take about twice as
  long each. A shard starts with its longest other task and its Better Auth groups, then runs
  the rest, longest first, instead of following the recipe; its log blocks and its receipt
  follow that order. On the hosted Kit runner the slowest `Validate tooling` step took 87 s
  instead of 95 s, and the last Tooling job ended 115 s into the run instead of 126.5 s
  (medians of six runs each; the slowest step ranged from 76 to 96 s, and from 88 to 103 s
  before). Product runners were not measured (go-silex/unkillable-kit#235).

### Deploy

- **Product action:** Workers Builds reads `package.json#packageManager`; Bun bumps need no
  dashboard change, and existing `BUN_VERSION` variables can be removed there. Keep `BUN_VERSION`
  on Pages only and update it to match the pin on each Bun bump: the Pages build image documents
  no Bun version file ([deploy runbook](docs/kit/deploy-cloudflare.md#4b-bun-and-node-versions),
  go-silex/unkillable-kit#213).

### Product generation

- Freshly generated Products no longer inherit unused Starter API budget helpers. The helpers
  stay with the Starter-only D1 budget tests; the generated API still gets its HTTP test fixture.

### Local gates

- Pre-push gates use Kit-owned Lefthook scripts so they still run when pushing
  another ref from a checkout with no changes against the remote default branch.
  Products inherit the wrappers with the Kit upgrade.
- Pre-push runs `validate:full` and the tooling lane at the same time on a machine with at least
  eight logical processors, and a local `validate:tooling` run takes four tasks at a time, in
  recipe order, each with its log block and its record. One lane script asks the tooling
  selector first, then starts both lanes; each runs to its end and one failure refuses the push,
  and after a failed task the tooling lane starts no further one. With fewer processors, or a
  count that cannot be read, the lanes run one after the other, as before; the hook prints the
  count it read. On a 24-thread workstation, with other work loading
  the machine, five pushes through the hook went from a median of 276 s to 90 s; pinned to 8
  logical CPUs a push went from 255 s to 125–131 s, and pinned to 4, where the lanes follow
  each other, from 317 s to 230–233 s. With the machine idle and the two lanes called directly,
  the wait went from 219–225 s to 76 s. No Product clone was measured. Products inherit the
  hook with the Kit upgrade (go-silex/unkillable-kit#248).
- Tooling self-tests no longer read what `validate:full` writes in the checkout while it runs
  beside them. `test:wrangler-migrations` and `test:extract-dry-run` keep to their fixtures: the
  live tree stays checked by `wrangler-migrations:check` and `extract-dry-run`, whose package
  scripts now unset the variable that points the scanner at a fixture; the migrations-dir scan
  fails when it finds no Wrangler config. `test:falsify` leaves the build log out of its copy of
  `packages/auth`, and the pinned actionlint binary reaches its cache path by a rename within
  that folder. [`testing.md`](docs/kit/testing.md) states the rule for a new self-test
  (go-silex/unkillable-kit#248).

### Root

- The Root gate runner, its dispatch of each task, and the Kit scripts that lane package scripts
  launch with Bun (`env:check`, `license:check`, `openapi:check` and the TypeScript self-tests)
  run with `--no-env-file --config=config/kit/bunfig.gates.toml`, like the gate scanners. The
  runner also gives each task `BUN_OPTIONS=--no-env-file`, so a Bun runtime that a task starts
  with the inherited environment loads no cwd `.env`; such a runtime still reads the tracked root
  `bunfig.toml` unless it is launched with the gates config. A cwd `.env` or `bunfig.toml`
  preload no longer reaches the Kit gate scripts through the environment that every task
  inherits, including the scanners' `*_ROOT` overrides. The runner refuses a lane recipe that
  launches it any other way. A gate task that needs a variable gets it from the environment, as
  in CI; `lock-ranges:check` still resolves the Bun cache like the invoker's `bun install`
  (go-silex/unkillable-kit#242).
- The Root gate refuses to run when the root `bunfig.toml` sets anything but the `[install]`
  release-age keys (`minimumReleaseAge`, `minimumReleaseAgeExcludes`), or does not parse, before
  any task runs or any plan is printed. Bun applies other settings to gate launches that do not
  use the gates config. **Product action:** none for an unchanged Kit-owned `bunfig.toml`; a
  zero-edit exception that adds another setting there now fails the Root gate
  (go-silex/unkillable-kit#252).
- The Root gate also refuses a `bunfig.toml` in a Kit-owned workspace (`packages/*` and the Kit
  apps), where turbo and `bun run --filter` start workspace tasks, and a root `workspaces` it
  cannot list (an entry other than a plain path or `<path>/*`, or a second `workspaces` key). A
  Product app (`apps/<product>-*`, not a symlink) may carry one. **Product action:** none
  (go-silex/unkillable-kit#259).

### UI

- `@kit/ui` accepts optional `closeLabel` on `DialogContent`, `DialogFooter`, and `SheetContent`,
  `mobileTitle` and `mobileDescription` on `Sidebar`, and `toggleLabel` on `SidebarTrigger` and
  `SidebarRail`. English defaults are unchanged (go-silex/unkillable-kit#202).
- `@kit/ui` exports `toast` and the `ExternalToast` options type from the same Sonner instance
  as its `Toaster`. No Product action is required; the exports are available at the next Kit
  upgrade.

## unkillable-kit/v0.12.0 — 2026-11-27

### Auth

- `createBetterAuth` (`@kit/auth/factory`) builds on the `better-auth/minimal` initializer with
  the same options, Drizzle adapter, hooks and plugins. It leaves out Kysely, its Better Auth
  adapter and the built-in migration runner, so a Worker with no other importer no longer bundles
  them; the instance cannot run Better Auth migrations, and schema changes stay Drizzle
  migrations (go-silex/unkillable-kit#214).
- `better-auth:check` accepts the factory's Better Auth server import from `better-auth` or
  `better-auth/minimal`; a Wrangler alias that moves either outside the installed package still
  fails it.
- **Product action:** A Product test that mocks `better-auth` to replace the initializer behind
  `createBetterAuth` mocks `better-auth/minimal` instead.

### Validation

- Kit packages and examples import Zod as `import * as z from 'zod'`, so a Worker bundles the
  English locale only, not every Zod locale. Issues and message text are unchanged. A lint rule
  keeps `import { z }` and the default Zod import out of Kit paths; Product paths are not
  checked. A Product's own `import { z } from 'zod'`, and dependencies that import Zod that way
  (`@hono/zod-openapi`, `fastmcp`), still bundle every locale (go-silex/unkillable-kit#214).

### MCP

- `@kit/mcp/hosted` evaluates its shell (OAuth provider, FastMCP Edge server, consent page) on
  the first request to a reserved path of the pinned origin. Product routes reach `fallthrough`
  without evaluating it or building a provider, on every origin and configuration, and the
  shell's answers are unchanged. A bundled Worker still uploads the shell, and the lazily
  evaluated modules tree-shake less: the upload is larger than with an eager shell, by about
  75 KiB raw in a co-located fixture and 145 KiB in the dedicated MCP example
  (go-silex/unkillable-kit#214).

## unkillable-kit/v0.11.1 — 2026-11-27

### UI

- `@kit/ui` ships a command palette with shell-scoped sources, keyboard navigation, and
  cancelable async search. The Example App registers navigation and notes search
  (go-silex/unkillable-kit#201).

## unkillable-kit/v0.11.0 — 2026-11-26

### Deploy

- Deploy verify (`.github/workflows/deploy-verify.yml`) checks after each Deploy gate run that
  evaluated a branch that every Worker listed in `config/product/deploy-verify.json` serves the
  commit of `deploy/<branch>`, and posts a Slack alert when one does not by the deadline, once
  per branch and commit across automatic runs. The deadline is the promotion time plus 20 minutes
  by default, derived from observed Workers Builds durations. Opt-in: without the file, a notice
  and nothing verified. It holds no Cloudflare credential and only reads the repository.
  Runbook: `docs/kit/deploy-verify.md` (go-silex/unkillable-kit#215).
- Outside Workers Builds, `require-deploy-sha.sh` refuses any uncommitted or untracked file, even
  when `WORKERS_CI_COMMIT_SHA` names `HEAD`. Deploy break-glass from a fresh checkout: ignored
  files are not checked.
- The showcase `api-deploy.sh` tags each Worker version with its verified commit
  (`wrangler deploy --tag`) and refuses before migrate when it cannot verify it. The Example API
  declares the `version_metadata` binding and its health response gains `versionTag`, sent with
  `Cache-Control: no-store`.
- **Product action:** To adopt Deploy verify, tag the version in each Product deploy script with
  `sha="$(bash scripts/kit/cf-builds/require-deploy-sha.sh)"` as its own assignment under
  `set -e`, after the branch guard and before migrate, then `wrangler deploy --tag "$sha"`.
- **Product action:** In each Wrangler environment a verified Worker deploys, declare the
  `version_metadata` binding `CF_VERSION_METADATA` (`[version_metadata]` at top level,
  `[env.<name>.version_metadata]` in a named environment; bindings are not inherited), and return
  its `tag` as the top-level `versionTag` field of the public health response, `null` without it.
  Send that response with `Cache-Control: no-store` and keep its URL out of Cloudflare cache
  rules.
- **Product action:** Once every target reports its commit, add
  `config/product/deploy-verify.json`: per source branch (`main`, `staging`), the health URLs to
  check, and optionally `timeoutMinutes`. It applies once promoted to `deploy/<branch>`. Then run
  Deploy verify by hand from the default branch for each configured branch and expect the notice
  `Deploy verify: N target(s) serve <sha> (deploy/<branch>)`, not only a green run.
- **Product action:** For the Slack alert, set the repository secret `SLACK_FLINT_BOT_TOKEN` (a
  bot token with `chat:write` that can post to the Slack channel) and the repository variable
  `SLACK_CHANNEL_BUGS_ALERT` (a Slack channel ID). Without them the run still fails and warns.

## unkillable-kit/v0.10.0 — 2026-11-26

### Auth

- **Product action:** `listApiKeysForOrg` (`@kit/auth/repos/keys`) filters on the exact
  `organizationId` it receives and no longer trims it: an empty value, or one with leading or
  trailing whitespace, throws. A Product that calls it with a value it has not normalized must
  normalize or refuse that value in the route, before its authorization check, and pass the
  checked value unchanged. The Example API already passes the exact organization of the
  authenticated key (go-silex/unkillable-kit#209).

### Flows

- **Product action:** `mintCapabilityGrant` mints for the exact `orgId` it receives and no longer
  trims it: a nonblank value with leading or trailing whitespace is denied with `GRANT_INVALID`
  and gets no grant, and an empty or whitespace-only value is still denied with
  `ORG_ID_REQUIRED`. A Product that mints with a value it has not normalized must normalize or
  refuse it first, then resolve the org module policy facts and mint with that same value
  (go-silex/unkillable-kit#209).

### Root

- Knip no longer reports CSS under App `public/` directories as unused files
  (`ignoreFiles: ['apps/*/public/**/*.css']`). It reads only the `<script>` tags of `index.html`,
  so a stylesheet served unchanged from `public/` and loaded by a `<link>`, for example to keep a
  licence notice that the CSS build strips, failed the Root gate (go-silex/unkillable-kit#203).

### Bun runtime

- **Product action:** The root Bun pin (`package.json#packageManager`) moves from 1.4.4 to 1.4.5,
  a security release that updates lsquic, c-ares, SQLite, llhttp and BoringSSL
  ([release notes](https://bun.com/blog/bun-v1.4.5)). If a Product builds with Cloudflare Workers
  Builds or Pages, set the `BUN_VERSION` build variable to `1.4.5` on each project, production and
  staging, just before the inherit merge reaches the branch that project's `deploy/<branch>` is
  promoted from: production projects before `main`, staging projects before `staging`, in the
  order of the [deploy runbook](docs/kit/deploy-cloudflare.md#4b-bun-and-node-versions). Set
  earlier, a rebuild of the current deploy revision refuses. The build refuses a stale value only
  where its build command starts with `bash scripts/kit/cf-builds/require-bun-version.sh`; keep
  `SKIP_DEPENDENCY_INSTALL=1` where the build command installs. Locally, install Bun 1.4.5 before
  the sync block or `validate:full`, for example with
  `curl -fsSL https://bun.com/install | bash -s bun-v1.4.5`: `lock-ranges:check` fails under any
  other Bun. CI workflows read the version from `package.json` and need no change.
- `create-product` declares `@types/bun` `^1.4.5` in a new MCP App, like the Kit workspaces.
- Bun 1.4.5 still installs versions already in `bun.lock` without re-checking their release age,
  so lock-reproducing installs are unchanged.
- Outside macOS, `bun:sqlite` now embeds SQLite 3.54, which refuses an `ALTER TABLE` that adds,
  renames or drops a column named `rowid`, `oid` or `_rowid_`. Kit migrations name no such column.

### CI

- The Root Better Auth self-test runs its Core runs in parallel, in up to four synthetic Product
  workspaces, one per available CPU. Every scenario keeps its existing assertions, and
  `better-auth:check` is unchanged. On the hosted Kit runner, with Bun 1.4.5, the four
  `test:root-gate-better-auth:*` tasks took 75 s instead of 156 s, and the slowest tooling job
  143 s instead of 177 s. A two-CPU Product runner runs two workspaces
  (go-silex/unkillable-kit#200).

## unkillable-kit/v0.9.1 — 2026-11-26

### CI

- Tooling CI shards balance by measured task duration instead of recipe position, and the Root
  Better Auth self-test runs as four `test:root-gate-better-auth:*` scenario groups. On Product
  runners the slowest shard ran about 285 s of tasks and reached the five-minute job timeout; the
  new plan estimates about 195 s, job setup excluded (go-silex/unkillable-kit#198).

## unkillable-kit/v0.9.0 — 2026-11-25

### Auth

- **Product action:** Kit guards now load a fixed Kit authorization core after routing
  ([ADR-0026](docs/kit/architecture/adr/0026-request-authorization-kit-core.md)). Replace the global
  key and Impersonation gates with the `keyScope` and `impersonation` hooks, register global
  middleware with `authorization.middleware`, mount `betterAuthMount` on Better Auth and give every
  protected route its own guard. Replace `moduleFacts` with `modules: true`. Replace Product facts,
  projections and fingerprints with Product queries after the guards, and read admitted facts from
  `view(c)`. Remove `allEndpoint`. `X-Org-Id` is no longer trimmed. Existing cookies stay valid; no
  D1 migration is needed. See the [migration guide](docs/kit/playbooks/migrate-request-authorization.md)
  (go-silex/unkillable-kit#191).
- **Product action:** Hosted MCP tools call declared App operations in process through the
  `dispatch` capability and designate the Organization from validated input or a server default.
  `facts`, `forOrganization` and `denyFact` are removed; move a `denyFact` barrier into
  `grantAdmission` before upgrading. See [Update hosted MCP tools](docs/kit/playbooks/migrate-request-authorization.md#update-hosted-mcp-tools-if-used)
  (go-silex/unkillable-kit#181).
- Hosted dispatch carries Product headers, such as `Idempotency-Key`, that every matched handler
  declares with `authorization.hosted(app, register, { headers })`; an undeclared name is refused
  before any handler runs, and credential, selection, framing, hop-by-hop and client-address names
  cannot be declared. `query` accepts an array for a repeated key. See [Update hosted MCP tools](docs/kit/playbooks/migrate-request-authorization.md#update-hosted-mcp-tools-if-used)
  (go-silex/unkillable-kit#195).
- `betterAuthMount` refuses only the Kit's machine credentials among Bearer tokens (API keys and
  hosted dispatches), so Better Auth authenticates its own tokens, such as an OIDC access token at
  `/oauth2/userinfo`. The Impersonation fence still refuses any Bearer with an attached delegation
  (go-silex/unkillable-kit#195).
- `requireSession` and `authorization.session(c)` no longer call `keyScope`: a key gets
  `This route requires a session cookie` or `null`. Every other guard calls it, even after
  `session(c)` in the same request; `betterAuthMount` refuses every key
  (go-silex/unkillable-kit#195).
- **Product action:** Update clients and tests that pin refusal statuses. A valid key gets `403`
  (`This route requires a session cookie`) from `requireSession`. `keyScope` judges a `HEAD` request
  on the `GET` registration Hono matches, so a key allowed to read a route may also send `HEAD`. A
  route that reads only `session(c)` gets `null` for a key and answers with its own refusal: the
  Example MCP identity ticket route now returns `401` where the removed global key gate returned
  `403`. For an ordinary member session whose visibility-based write precondition must report a
  stale write before a Module access denial, Product code owns the order: unavailable Module `404`,
  stale write `409`, then insufficient grant `403`. See [Handle admission responses](docs/kit/playbooks/migrate-request-authorization.md#handle-admission-responses)
  and [Preserve a visibility-based write precondition](docs/kit/playbooks/migrate-request-authorization.md#preserve-a-visibility-based-write-precondition)
  (go-silex/unkillable-kit#191, go-silex/unkillable-kit#195).

### Flows

- Flows access predicates accept `authMethod: 'mcp'` and still deny hosted MCP principals run
  creation, approval decisions and cancellation (go-silex/unkillable-kit#195).

### MCP

- **Product action:** `PublicToolErrorCode` gains `UNAVAILABLE`
  (`Authorization is temporarily unavailable.`). `dispatch.fetch()` returns the HTTP response: a
  hosted tool maps a `5xx` to `PublicToolError('UNAVAILABLE')` itself. Code that switches
  exhaustively over the codes or keys a `Record` by them handles it (go-silex/unkillable-kit#191).

### Root

- Root's Better Auth differential compares only the cookies the enrolled issuer sets on sign-in.
  An App may add an unrelated cookie to that response (go-silex/unkillable-kit#188).
- Root's Better Auth check no longer requires built static assets: Wrangler and the local probe use
  an empty scratch directory for a configured `assets.directory`, which must still be a non-empty
  path to a directory, or to nothing yet (go-silex/unkillable-kit#195).
- **Product action:** An App that guards direct writes to `user.disabled` declares
  `kitBetterAuthDisableUser` in its `package.json`: one SQL statement that disables the fixture User
  through the App's own mechanism and leaves its session valid. See [Enroll shipping Better Auth Apps in Root](docs/kit/playbooks/migrate-request-authorization.md#enroll-shipping-better-auth-apps-in-root)
  (go-silex/unkillable-kit#195).

### Import boundaries

- R6 treats `*.test-support.*` modules as test code, so shared test helpers may import
  `@kit/auth/hosted-dispatch` (go-silex/unkillable-kit#195).
- **Product action:** Production code that imports a `*.test-support.*` module, by path or
  through a package export, now fails R6: move that import into test code
  (go-silex/unkillable-kit#195).

### Dependencies

- Refresh the Kit dependency group and Bun lockfile. Update Wrangler to 4.166.0
  with regenerated Worker declarations for every Kit Worker (go-silex/unkillable-kit#187).

### CI

- The inherited PR-title workflow pins `amannn/action-semantic-pull-request` 6.1.3
  (go-silex/unkillable-kit#189).

## unkillable-kit/v0.8.1 — 2026-11-25

### Auth

- Products can preserve a complete Organization- and principal-scoped visibility projection
  and distinguish a stale write precondition (`409`) from a current write denial (`403`) in
  the same request authorization batch. See the [migration guide](docs/kit/playbooks/migrate-request-authorization.md#preserve-a-visibility-based-write-precondition)
  (go-silex/unkillable-kit#182).

## unkillable-kit/v0.8.0 — 2026-11-24

### Auth

- **Product action:** Replace removed auth exports with Kit request authorization and register
  read-only Product facts and Module policy. Unreadable authorization loads now return `503`.
  Enroll each shipping Better Auth App in Root's differential and align the lockfile on one
  resolved `better-auth` version. Verify existing Organization provisioning; do not restore
  missing grants indiscriminately. An unavailable Module now returns `404` even with super-admin
  bypass. Existing cookies stay valid; no D1 migration is needed.
  See the [migration guide](docs/kit/playbooks/migrate-request-authorization.md)
  (go-silex/unkillable-kit#162).

## unkillable-kit/v0.7.0 — 2026-11-24

### UI

- `@kit/ui` exports `DialogPopup`, an unstyled dialog popup. Compose it with
  `Dialog`, `DialogPortal` and a `DialogOverlay` rendered as the Product's own
  veil to bring Product dialog markup while keeping the kit's focus trap,
  focus return and dismissal (go-silex/unkillable-kit#173).

### CI

- Root is the single quality gate for Kit and Product workspaces. Root
  enforces Product App enrollment and omits Kit-owned coverage only on proven
  Product-only pull requests; pushes still prove the whole bar
  (go-silex/unkillable-kit#156).
- **Product action:** In the same Kit upgrade PR, enroll each Product App in
  Root. Keep `apps/*` in the root `workspaces`. Declare non-empty `typecheck`
  and `test:coverage` scripts. Build the Vitest coverage options with
  `makeCoverage` and the App directory name, keep its `json-summary` reporter,
  and set a positive global floor on a metric the run measures. The run needs
  at least one passing test. Give each App a risk tier in
  `config/product/coverage-order.txt`, and add coverage partitions under
  ADR-0023 only where needed (go-silex/unkillable-kit#156).
- **Product action:** In the same PR, remove duplicate typecheck, tests
  (including MCP), `zero-edit` and `deploy-gate:check` from the copied Product
  validation. Move standalone App smoke checks into Root coverage before
  removing their old calls. Keep Product-specific guards. Keep or add the
  deployment builds shown in `docs/kit/templates/product-validate.example.sh`:
  a Vite-only SPA build where the Product has a web App, and a Worker dry-run
  for each deployed environment, including the unnamed configuration when it
  is deployed (go-silex/unkillable-kit#156).
- **Product action:** One Product pilots this release before wider adoption.
  The pilot proves the hosted 300-second Root budget on both its pull request
  run and its push run to the default branch. A pull-request run does not
  prove the push path (go-silex/unkillable-kit#156).
- The Example API D1 round-trip suite measures authenticated route groups in
  separate cases under the default timeout, with the same ceilings and route
  coverage (go-silex/unkillable-kit#174).

## unkillable-kit/v0.6.0 — 2026-11-23

- New Product API starters enable Workers logs and traces with query strings
  redacted. Production onboarding now includes Worker placement near the D1
  primary and verification with D1 spans (go-silex/unkillable-kit#161).
- **Product action:** Refresh the generated Dependabot configuration when
  inheriting this Kit version. Better Auth version updates are grouped separately
  and require human review before landing (go-silex/unkillable-kit#161).

### Merge on green

- Delayed push and reopen jobs preserve authorizations issued after the
  original workflow run was created. Successful revocation checks wake merge
  evaluation again (go-silex/unkillable-kit#158).

### Testing

- The Example and Starter APIs now test D1 round-trip ceilings for authenticated
  routes. Products can use `countD1RoundTrips` from `@kit/db/testing` to set their
  own ceilings (go-silex/unkillable-kit#160).

## unkillable-kit/v0.5.1 — 2026-11-23

### Tooling

- `test:lock-ranges` now checks that `writeExact` writes each paced chunk before
  the next arrives. The full-buffer mutant fails without timing or memory
  thresholds, and the large-blob check compares all materialized bytes
  (go-silex/unkillable-kit#149).

## unkillable-kit/v0.5.0 — 2026-11-23

### Merge on green

- Workflow completions now use at most one runner in the shared repository merge
  queue. The gate still scans all eligible PRs using trusted default-branch code
  and fresh authorization and check evidence (go-silex/unkillable-kit#147).

### OpenID provider

- Use the Web Crypto input type for retained-key verification so the OIDC provider
  typechecks with Cloudflare Worker declarations as well as DOM declarations.

### UI

- Let Apps set the Dialog, AlertDialog, and Sheet backdrop color via `--overlay`
  in light and dark modes without changing the defaults (go-silex/unkillable-kit#138).
- Add `@kit/ui/base.css` for shared styles without Geist, using the system font
  stack unless the App overrides it (go-silex/unkillable-kit#139).

### UI tabs

- Add accessible Tabs to `@kit/ui` and demonstrate them in the Example App
  design-system catalogue (go-silex/unkillable-kit#136).

### Password input

- Add `PasswordInput` to `@kit/ui` with an accessible visibility toggle, and use
  it in the Kit password forms and Example App
  (go-silex/unkillable-kit#137).
- **Product action:** Supply `showPasswordLabel` and `hidePasswordLabel` in the
  copy passed to `ResetPasswordForm` and `ChangePasswordForm`
  (go-silex/unkillable-kit#137).

### Auth

- Let Products render magic-link and password-reset e-mails after locale and
  token-link validation, with Kit templates unchanged by default
  (go-silex/unkillable-kit#135).

### Dependencies

- The inherited `@vitest/coverage-v8` moves to `5.1.1`, and Kit workspaces now
  require `vitest` `^5.1.1` to match it (go-silex/unkillable-kit#130).
- **Product action:** For each Product workspace tested by the inherited V8
  coverage gate, make `bun.lock` resolve its `vitest` to `5.1.1`, the version the
  provider supports. Change its manifest range only if the range excludes `5.1.1`.

## unkillable-kit/v0.4.1 — 2026-11-23

### Observability guide

- Correct the Wrangler `[observability]` inheritance rule: an environment that
  omits the block inherits the whole top-level block, and a declared environment
  block replaces it without merging nested fields. Set `redact_query_string`
  explicitly in every deployed block that carries traces
  (go-silex/unkillable-kit#78).

## unkillable-kit/v0.4.0 — 2026-11-23

### OpenID provider

- Enforce `prompt=login` and `max_age` at authorization code issuance using
  password sign-in evidence (go-silex/unkillable-kit#121).
- **Product action:** The OIDC provider requires `better-auth`,
  `@better-auth/core`, and `@better-auth/oauth-provider` at exactly `1.7.27`,
  enforced at startup when OIDC is enabled. Sync and
  apply the new `oidc_provider` migration to the D1 binding with the canonical
  `session` table before deploying. Keep authorization and continuation traffic
  on one Kit version during cutover. Restart all pending pre-upgrade
  authorizations from the relying party, even without freshness constraints.
  When the App receives `OIDC_RESTART_REQUIRED`, start a new authorization rather
  than retrying with the same signed query.

### CI App token pin

- **Product action:** Kit workflows move `actions/create-github-app-token`
  from 3.3.0 to 3.4.0 (go-silex/unkillable-kit#128), so `kit-upgrade` stops at the CI
  App token-pin preflight. Establish the effective `CI_APP_ID` mode with the
  Kit's [CI App setup](docs/kit/ci-app-setup.md#trust-and-setup), then complete
  the [manual Kit sync](docs/kit/product-consumer-contract.md#pulling-kit-upgrades)
  (“For a new token pin…”).

## unkillable-kit/v0.3.0 — 2026-11-22

### OIDC logout

- Preserve back-channel notification and refresh revocation for legacy D1 BLOB scopes.
  Unsupported stored scopes mark planning coverage unknown without dropping other sessions.
- Chunk deferred refresh revocation writes to stay within D1's bind limit
  (go-silex/unkillable-kit#102). Skip deferred logout effects if the transaction
  adapter's live binding cannot be verified, and report unknown coverage.

### OpenID provider

- Discovery omits the unsupported `create` prompt. Authorization requests using
  it return `invalid_request` instead of going to the login page
  (go-silex/unkillable-kit#86).
- **Product action:** Before upgrading, check each registered OIDC redirect URI.
  If its fixed query string uses `code`, `state`, `iss`, `error`,
  `error_description` or `error_uri`, move those values to non-reserved keys in
  both the client configuration and the registered redirect URI. The provider
  now refuses such redirect URIs, even ones already registered.

### OpenID provider login guidance

- When a signed authorization request carries `prompt=login` or `max_age`, magic-link and social sign-in return HTTP 400 `OIDC_PASSWORD_REQUIRED` instead of starting. Apps should offer password sign-in, so users no longer loop back to the login page (go-silex/unkillable-kit#84).
- Both routes reject an `oauth_query` that is not a string with HTTP 400 `OIDC_INVALID_OAUTH_QUERY`.
- [Document](packages/auth/README.md#login-method-guidance) why these parameters do not guarantee reauthentication. Enforcement is tracked in go-silex/unkillable-kit#121.

### Password reset

- The example App offers a new reset link when Better Auth rejects an expired, used, or unknown token (go-silex/unkillable-kit#85).
- `@kit/api-client` exposes the code of a flat Better Auth error as `HttpError.upstreamCode`. `ApiError.code` still carries only Kit error codes. An App with its own reset page can show the same invalid-link state on HTTP 400 `INVALID_TOKEN`.

## unkillable-kit/v0.2.3 — 2026-11-22

### Product release preparation

- Products can opt in to [release preparation](docs/kit/product-consumer-contract.md#product-release-preparation-opt-in) using their own changelog and push gates, without changing the inherited Kit workflow or changelog.
- Release headings use the source commit's UTC committer date, so running the same proposal on a different day does not change it.
- Product changes come only from Product notes, with no commit count. Inherited Kit history appears only in the separate Kit section.
- With no released heading, preparation starts at `v0.1.0` regardless of tags.
  Otherwise, the newest released heading's exact local tag must point to a Product commit with the inheritance marker, ancestral to the source.
  The tagged Product changelog must parse and have the same newest release heading.
- Product proposals list Kit releases only from strict changelogs and link to the pinned Kit changelog instead for legacy pins.

## unkillable-kit/v0.2.2 — 2026-11-22

### Materialize memory self-test

- The materialization self-test bounds sampled post-GC Buffer memory instead of RSS,
  so allocator retention on CI runners no longer fails it, while Buffer-held full-blob
  buffering is still caught (go-silex/unkillable-kit#116).

## unkillable-kit/v0.2.1 — 2026-11-22

### Release proposal synchronization

- Release preparation waits for GitHub to report the refreshed pull request head before updating its title and body. If it does not sync, rerun the workflow manually without a source SHA.

### Release proposal links

- Release preparation pins relative links and images in the proposal to the source commit, without changing the CHANGELOG.
  Use LF line endings and write links and images with a relative path, an HTTPS URL, or a fragment. Titles, angle destinations, bare URLs, HTML, and escapes outside inline code are rejected.
  Write relative paths from the repository root without dot segments, doubled or trailing slashes, or encoded separators, dots, or percent signs.

### Auth throttle test clock

- Pin the clock in Example API and Auth Package rate-limit tests so crossing a
  fixed-window boundary cannot reset their counters (go-silex/unkillable-kit#105).

## unkillable-kit/v0.2.0 — 2026-11-22

### Kit release preparation

- **Product action:** Before upgrading, set `.dev/stack.yml` `release.component` to your own component if it is `roxabi-boilerplate-cf` or `unkillable-kit`. The Product stack contract rejects both Kit values.
- After green CI and Secret scan on `main`, the Kit opens or refreshes one release-preparation PR. Maintainers review the proposal and publish the tag and GitHub Release manually.
- **Product action:** The upgrade that adds `release-prepare.yml` stops at the CI App token-pin preflight. Verify that it uses the same `actions/create-github-app-token` SHA as `deploy-gate.yml` and `merge-on-green.yml`, then complete the [manual Kit sync](docs/kit/product-consumer-contract.md#pulling-kit-upgrades) (“For a new token pin…”).

### Kit upgrade lock stability

- `kit-upgrade` no longer rewrites `bun.lock`: it stages the merged lock and marker, frozen-installs, runs `lock-ranges:check`, then commits with no re-add. The check accepts a lock an ordinary offline install leaves unchanged, even if `--lockfile-only` would re-serialize it.
- The probe runs on the raw tracked tree with a neutral environment; a canary detects configs that suppress lock writes. Duplicate keys, CR, BOM or comments in `bun.lock` fail.

### OIDC logout planning

- On the D1 adapter, back-channel logout planning loads distinct session and client pairs for notification and only non-revoked refresh tokens for revocation, instead of every token row. The notified relying parties, the 25-session cap and the best-effort behaviour are unchanged.

### Kit upgrade check

- `kit-upgrade --check` prints the pending commit count, first-parent merges and release tags of the locally cached `upstream/main`, plus a `git show` pointer to that tip's CHANGELOG, without fetching or writing.

### API client body content type

- **Product action:** Set `content-type` explicitly when sending JSON as an `ArrayBuffer`, typed array or stream through `apiFetch` / `createApiClient`. The client now adds `content-type: application/json` only to string bodies without a content type. `FormData`, `URLSearchParams` and typed `Blob` bodies keep the content type derived by `fetch`.

### Shared CI install recipe

- Root core, grouped coverage and the maintained Product CI template call Kit-owned `scripts/kit/ci-install.sh` for the frozen Bun install with the selected Node's bundled `node-gyp` shim. Existing Products opt in once after upstream merge by matching that Install step (and pinned Node setup if missing), keeping Product-specific checks.

## unkillable-kit/v0.1.0 — 2026-11-21

Tagged at `8481566`. Product adoption steps: [release notes](https://github.com/go-silex/unkillable-kit/releases/tag/unkillable-kit/v0.1.0).

### Vitest CI workers

- Kit and newly generated Product Apps use all available Vitest workers in CI, without changing local defaults.
- Root lint rejects Kit-owned Vitest configs that omit the shared setting and warns for existing Product Apps.

### Module catalogue reads

- The Example App reads module availability from `platform_modules` only and no longer falls back to the legacy `kit_modules` table. The table, its catalog ids and `@kit/auth/repos/modules` remain; dropping the table will be a separate contract migration (ADR-0003 D7).
- Seed output marks a module `created` against `platform_modules`, instead of reporting every module as created on every run.

### Starter scope gate

- `extract-dry-run` refuses an `apps/starter-api` manifest whose schema sets are not exactly `core` and `audit` (ADR-0022). The unenforced per-App file and line cap is removed.

### ADR consolidation

- ADR-0011 and ADR-0013 are merged into ADR-0009 (D1–D3), ADR-0016 into ADR-0007 D2 and ADR-0024 into the `@kit/auth` README; the merged files are removed. Design note 0019 is removed because ADR-0021 and its design note already carry its routes, DTO and import rule. Product docs linking these files must update those links.

### One Worker site

- `@kit/core` exports `createSiteFetch`, which serves a SPA and its API from one Worker. API paths always reach the API, never the assets or the shell. The shell is served only for navigations, with its own headers and never as a 304. Missing built files keep a 404, and the handler passes through when no `ASSETS` binding exists. The starter API composes it, and the [playbook](docs/kit/playbooks/one-worker-site.md) carries the tested Wrangler `[assets]` recipe.

### Kit schema check

- `kit-schema-sync.sh --check` prints the sync plan, writes nothing, and exits 0 when the same sync would write nothing, 2 when it would write, and 1 on any existing refusal. It cannot be combined with `--dry-run`. The product validate template runs it against the inherited catalog. `--dry-run` keeps exit 0 and now also prints a manifest `sets` change. A real sync is unchanged, except that a `migrations` path that is not a directory is now refused before planning.

### Young dependency exemptions

- Allow reviewed security fixes or operator-approved changes to exempt exact young dependency versions, including necessary transitives, without disabling the release-age gate for the entire resolution. Validate the Kit list offline; Products use a one-shot flag or upstream the exemption.

### CI tooling shards

- Run selected tooling self-tests in three canonical round-robin CI shards, with sequential fail-fast execution per VM and current-run receipt admission in the existing `ci` check. Local tooling remains monolithic and ordered; no coverage policy changes.
- The bar source-of-truth checker accepts CI's canonical shard invocation only together with its tooling receipt join; local hook invocation remains monolithic.

### Root gate task timings

- Emit a JSON timing and status record for each attempted sequential Root gate task, including failures; planning output and receipt schemas remain unchanged.

### Inbox read selection

- `markRead` accepts an optional trusted server-authored, bound SELECT of Notification IDs, evaluated inside the read UPDATE to narrow the existing scope. Omitted selection preserves existing behavior; read-once semantics and newly marked row counts remain unchanged.

### Portable tooling checks

- Resolve Wrangler migration paths without GNU `realpath`, retaining symlink-aware containment even for missing paths. Deploy-ref refusal fixtures no longer depend on Git's diagnostic language; ADR mutation fixtures use portable `sed` syntax.

### Atomic notification admission

- Apps can compose planned notification admission with business writes in the same D1 transaction, then interpret the admission results. Existing execution and best-effort flow producers remain unchanged; external runtime admission is not part of that transaction.

### CI native install transport

- Root core and grouped coverage expose the selected Node's npm-bundled `node-gyp` only to their frozen install; a missing executable or failed install fails the job. The current lock's `trustedDependencies: []` prevents dependency install lifecycles, so this does not exercise native fallback. A prebuilt install, an explicit native source build and an install fallback are separate evidence.

### CI coverage partitions

- CI can run one App's coverage as 2 to 4 native Vitest parts plus one merge, through one reusable `coverage-app.yml` call per declared App ([ADR-0023](docs/kit/architecture/adr/0023-ci-coverage-partitions.md)). This adds capacity; it is not a budget guarantee.
- The merge applies the App's full configured floors to the merged coverage, and parts never authorize. Local `validate:full` still runs every App monolithically and remains the reference.
- The Kit permanently declares `apps/example-api 2`, and CI refuses a partition plan or join without it. Products may declare their own Apps in `config/product/coverage-partitions.txt`.
- Private Products pay the extra Actions minutes and one-day RAW artifact storage of every declaration, the inherited `example-api` one included.
- Fix Root gate self-test receipts to follow all declared App partitions, including Product additions; the runtime join and receipt protocol are unchanged.

### Product bootstrap

- Add `create-product` for fresh dedicated clones: local Product remotes, inheritance, starter Apps and Product CI wiring, with normal-hook commits and validation. Repository creation, first push and deployment remain operator actions.
- Split operator onboarding from the day-0 generator playbook. The fixture-only `--skip-gh-default` path explicitly leaves the GitHub CLI default repository unconfigured.

### Scoped tooling self-tests

- Separate gate-tooling self-tests into `validate:tooling`; keep live tree checks in `validate:full`. Pre-push and CI select the tooling lane for Kit tooling changes, conservatively run it on uncertain selection, and run it on Kit pushes to `main`. Local selection respects actual push destinations and revisions.
- Product clones may skip inherited tooling self-tests after context validation; a tooling zero-edit exception or Product configuration, manifest or shared `bun.lock` change selects them. The CI tooling job always validates selection; its checkout, install and test steps may skip, but the aggregate requires the job to succeed with valid selection. Product validation and secret scanning remain separate.

### Product kit upgrades

- Provide `bun run kit-upgrade` for the documented product-clone merge procedure, with a read-only `--check` mode and a hermetic regression test.

### Minimal starter Apps

- Add minimal API and web starter Apps organized by business module, with shared request policy and a neutral Organization-scoped sample.

### Product agent entry point

- Route agents in product clones to `docs/product/AGENTS.md`.
- Route agents working inside a package or app to its `README.md` when present, in every clone.

### Disabled accounts

- Disabled Users cannot authenticate with sessions or Organization-bound API keys. Disabling revokes existing sessions; enabling requires a new sign-in. Inheriting Products must sync the Kit schema and apply the new migration before deploying: a missing account-state column causes authentication to fail closed.
- Hosted MCP Apps must bind `DB` to the same authentication database as the API. The hosted shell checks live User state for identity, OAuth exchanges and requests; this is required independently of optional grant admission.

### Biome D1 safety

- Keep `noPlaywrightUselessAwait` diagnostics while disabling its automatic fix: Biome 2.6.7 misidentifies D1 `first()` calls as Playwright locators and otherwise removes required awaits. Restore the fix when upstream distinguishes those calls and the real D1 staged-file proof passes.

### Transactional email locale and Product name

- **Consumer-visible API change:** authentication email templates now require an explicit `locale` and `productName`. Migrate template callers to pass both. When supplying `emailPort` to `createBetterAuth`, also supply `emailConfig: { productName, fallbackLocale, resolveRecipientLocale }`; the App resolves each recipient's locale and chooses the fallback.

### TanStack Table v9

- Migrate the Example App notes list and design-system table demo from `@tanstack/react-table` 8.21.3 to 9.3.1 with `useTable`, `FlexRender` and one explicit `listTableFeatures` set (sorting, column and global filtering), without the deprecated `useLegacyTable` bridge. Sorting is table-owned; the search and filter controls keep owning their filter state.
- String columns now sort with TanStack's corrected automatic choice: case-insensitive `text`, or natural `alphanumeric` when sampled values contain digits. Version 8 sampled only rows after the tenth, so lists of ten rows or fewer compared raw strings.
- Remove the Dependabot semver-major hold for `@tanstack/react-table`.

### API key scopes

- Organization-bound API keys require explicit independent `read`, `write`, and `admin` scopes. The Example App narrows the bound principal's existing authority and denies keys on undeclared routes; other Apps must install their own enforcement. The migration backfills existing keys with all three scopes, preserving their scope allowance while the Example App's route declarations apply.

### Bun runtime

- Upgrade the root Bun pin to 1.4.4. Before this change reaches the Kit deploy branch, update `BUN_VERSION` on each showcase Workers Builds and Pages project as described in [the deploy runbook](docs/kit/deploy-cloudflare.md#4b-bun-and-node-versions).

### Schema sync default

- Fresh Product schema sync selects `core,audit`, including `rate_limit_buckets` for the Kit throttle. First `--adopt` without `--modules` also selects `audit`. Existing recorded selections remain unchanged: to opt in, pass `--modules core,audit` plus every other recorded set.

### Wrangler runtime types

- Upgrade the example Workers to Wrangler 4.159.0 and regenerate their committed runtime declarations.

### ADR index generation

- Generate the decision index from ADR summaries and authority metadata; check it for drift during documentation validation.

### Flow run persistence

- Commit run mutations and status/receipt events atomically, with path-specific Organization and snapshot fences. Failed-run closure checks ownership, preserves terminal status and errors during receipt cleanup, retains malformed receipt bytes and propagates the original exception.

### ADR design notes

- Move unimplemented notification destination routes, Slack schema tables and implementation specifications from binding ADRs into non-normative design notes; accepted decisions remain binding.

### API-only stack contract

- An API-only Product replaces the whole `.dev/stack.yml` `frontend` block with the canonical null scalar `frontend: null` and keeps that scalar on upgrade. No frontend App is required. The guard compares values, not filesystem existence; `~`, implicit empty, `Null`, a quoted string, a missing key, and a partial map still fail (Roxabi/roxabi-boilerplate-cf#591).

### Optional native branch ruleset

- Document an operator-applied CI App-only `main` ruleset alongside the retained exact-head merge gate, including rollout, refusal tests, bypass limitations and rollback. No hosted setting changes.

### Independent public root preparation

- Permit an ordinary local first commit to reach both staged secret-scan passes before `HEAD` exists; explicit ranges, commit-only scans and Git errors still fail closed (Roxabi/roxabi-boilerplate-cf#510).
- Document the exact-tree archive into an independent root, normal hooks, private provenance and fresh-clone validation. Local proof is not hosted configuration or public exposure.
- Admit a no-baseline snapshot's marked migration only when its raw bytes match the same path in an actual parentless commit reachable from `HEAD`; shallow history, grafts and replacements cannot supply that evidence. Marker syntax and established-baseline checks remain strict. This admission does not attest a historical deployment (Roxabi/roxabi-boilerplate-cf#591).
- Exercise the candidate's root gate before the reader clone creates `origin/main`, so local preparation covers the first-push context rather than only transport-clone validation.
- Distinguish private and already-public Products: a public consumer may publish a transition only after the Kit exposure checkpoint, without introducing private-only Kit ancestry.
- Carry the Kit's MIT notice with all inherited Kit material in the protected `docs/kit/licenses/MIT.txt`, a byte-identical copy of the root `LICENSE`, and remove the root `package.json` license field so no protected root file declares a Product's terms. A Product's root `LICENSE` stays Product-owned and unprotected: the independent-history join and every later upgrade merge restore its pre-merge presence and bytes before committing, even when they match the Kit's notice, and a change of Product terms is the Product's own reviewed commit. The Kit notices state only the Kit's terms.

### Worktree setup lockfile

- Check committed lockfile normalization offline in the lock-integrity gate, and fail worktree setup if its install changes `bun.lock`.

### Inactive CI App workflows

- Restore successful manual operation when the CI App and authorization policy are absent: skip evaluation, token minting and automated receipt writes. With a complete valid policy but no App, retain read-only evaluation for manual merging.
- Default-ref automation rejects partial or malformed supplied policy, including when the App is disabled. Active setup errors remain failures, and active exact-head receipt checks and token scopes are unchanged.
- Return before loading the adapter on unprivileged `pull_request` events so consumers can inherit from a default branch that predates it; no new adapter export or fallback is required.

### Agent constitution

- Keep the direction and grant/approval invariants concise while retaining their detailed mechanics in the platform direction and flows references inherited by Product repositories.

### Zod Worker entry initialization

- Correct Zod 4.6.7 metadata only: set `sideEffects` to `true` in the nested `v4/package.json` and `v4/classic/package.json` to preserve initialization across static `zod/v4` and dynamic root imports (Roxabi/roxabi-boilerplate-cf#585). The compiler itself is not fixed.
- Bundlers may retain more code and initialize it eagerly. The patch lives under `config/kit/patches/`, already protected by the `config/kit/` zero-edit prefix.
- Remove the patch only when an unpatched newer upstream release passes the entry regression and the real unified product Worker passes under workerd. The regression alone does not prove UI, OAuth or workerd behavior.

### Task link cycles

- Reject any same-kind cycle an incomplete walk used to allow, including a short cycle behind a wide fan-out and a cycle closed through a long chain. Still accept a wide acyclic graph entered at its root, including a shared descendant, and a new link whose walk meets an existing cycle without returning to its source. Organization, kind, reflexive, duplicate and single-parent checks are unchanged (Roxabi/roxabi-boilerplate-cf#583).
- **Breaking:** remove unused `MAX_LINK_TRAVERSAL` from `@kit/tasks`. Link issue codes and request payloads are unchanged. No Kit or Example App reference required a migration.

### Documentation budgets

- Split the testing strategy into navigable sections without rewording its content. The documentation gate ratchets `AGENTS.md`, `README.md` and `docs/kit/**/*.md` at 400 UTF-8 bytes per line and 60,000 bytes per file; existing overages can only shrink. Fenced blocks and link definitions count; there are no exemptions.
- After an improvement, lower the committed baseline with `bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install run scripts/kit/check-doc-hygiene.ts --regenerate-baseline`. New violations and any worsened metric for a still-violating file are refused. A file within both limits is dropped even if a metric grew while making it compliant. `--init-baseline` is only for the initial construction when no baseline exists; it is not routine regeneration.

### Better Auth logging

- Route the Kit factory's Better Auth logger to fixed severity events without forwarding library-controlled messages or arguments, which can include credentials in database errors. Keep the default warning threshold (Roxabi/roxabi-boilerplate-cf#578).
- Prevent Better Call's independent raw-error fallback by converting non-API handler exceptions to a fixed event and empty 500, including exceptions before the router that previously propagated. Returned 5xx responses get a fixed event; diagnostic causes are intentionally lost.
- This covers the factory logger and HTTP handler, not direct API callers, other App or library logs, HTTP bodies or Cloudflare serialization. Product inheritance and deployment are not established by this change.

### Verification credential security

- Hash Better Auth verification identifiers globally and share the hash with Kit-minted welcome/reset tokens; leave magic-link `storeToken` unset to avoid double hashing. Resetting a password revokes all sessions, and origin checks are now enabled in tests (Roxabi/roxabi-boilerplate-cf#395).
- Retain magic-link GET with an accepted login-CSRF residual and revisit triggers; see [ADR-0002 D8](docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md#d8--verification-credentials-and-magic-link-get).
- No schema migration or deletion: Better Auth 1.7.14 can fall back to current-format plain identifiers until expiry. Older 1.7.6 bare-token magic links are rejected by 1.7.14, independently of this hash change; request a new link. Targeted behavioral tests passed; this does not prove deployment or the full CI gate.

### Auth address buckets

- Normalize IPv6 addresses to a shared /64 rate-limit bucket, including invitation acceptance; retain IPv4 address buckets and map IPv4-mapped IPv6 to the same IPv4 key (Roxabi/roxabi-boilerplate-cf#360).

### Hosted OAuth grant admission

- Add optional, deny-only `grantAdmission` to `@kit/mcp/hosted`, using a provider-verified OAuth grant tuple before tools run and before code or refresh exchanges issue tokens.
- Refuse explicit denials; distinguish unavailable predicates with fail-closed 503 responses that preserve the authorization for a later valid retry instead of revoking it.
- Preserve omitted-option behavior, existing OAuth controls and Product-owned policy storage. The narrowly approved ADR-0015 exception does not claim a second Product consumer or relax future promotion rules.

### Hosted MCP consent presentation

- Add optional static `consentPresentation` to `@kit/mcp/hosted`: Kit-owned English/French security labels and escaped, App-owned service/disclosure text on the existing consent form.
- Capture presentation at Worker construction; preserve default English behavior and all consent, CSRF, identity, scope, PKCE and token-lifetime controls. The option grants no renderer or authorization capability.

### Public preparation

- Consolidate current ADRs and Product onboarding, retiring obsolete proposals and internal journals while preserving the Kit contracts (Roxabi/roxabi-boilerplate-cf#508, Roxabi/roxabi-boilerplate-cf#509).
- License Kit-owned contributions under MIT, copyright UnkillableCompanies; retain scoped third-party notices for shadcn UI, the dependency license checker and generated Worker declarations, and keep npm publication disabled (Roxabi/roxabi-boilerplate-cf#507).
- Clarify that App notification service and Task/Flow producer composition exist; User/email Delivery runtime is implemented while live proof remains outstanding.
- Prepare the approved independent public-first identity `go-silex/unkillable-kit`, protecting its contribution/security policies and retaining legacy identities only for the transition. Product push-denial also recognizes the new parent.
- Add public-safe contribution and issue-reporting guidance, collaborator-only PR policy and private vulnerability disclosure at `team@unkillablecompanies.com`; distinguish written policy from effective GitHub settings and post-publication scanning.
- Document the one-time independent-history consumer transition and subsequent ordinary upgrade, preserving Product content and applied schema identities. Refresh the inheritance marker in the ordinary upgrade recipe.
- Permit an explicitly approved shared merge-App installation as an owner exception, retaining cross-repository key exposure and all exact-head admission checks. No live credentials, merge automation, consumer migration or public target are provisioned by these source changes.

### Reviewed-head authorization

- Implement local exact repository/PR/head grant and withdrawal receipts with authenticated issuer identities, predecessor and edit proof, and require the same selected receipt at evaluation and final SHA-pinned merge. Labels are wakeup hints, not authority. The existing native and manual admission owners remain responsible for review and budget; automatic Dependabot admission binds its evaluated base as well as head (Roxabi/roxabi-boilerplate-cf#506).
- Align environment, workflow ownership and post-cutover guidance with explicit exact-head receipt admission rather than label authority.
- The local adapter fails closed on incomplete or invalid authorization evidence. A read-only production plugin CLI smoke against the source repository refused the missing repository authorization policy; it made no writes. This is not evidence of a live deployment, provisioned target, successful merge or a completed full gate.
- Retain default-ref dispatch and trusted workflow boundaries; older workflow definitions, trusted history edits or deletion, and the non-atomic final read/merge remain residual risks.

### Impersonation

- Add session-bound, Organization-scoped Impersonation with separate default-off read/write permissions per internal Platform Role, configured by `super_admin`.
- Preserve the real Better Auth operator session and audit attribution while applying the represented User's rights. Refuse privileged targets, cross-Organization access, credential/security changes, durable operations and personal data outside the Organization.
- Add permission controls and start actions to the user directory, a persistent return banner, cross-tab synchronization and request-context fencing. Consent, target notifications, custom duration limits and additional reauthentication are not included.
- Commit start/configuration audit atomically and persist business-request attempts before dispatch; stop remains independent of audit availability.
- Keep recovery and explicit return available when introspection is cancelled; reverted query-cache data cannot confirm an identity transition.
- **Breaking:** session payloads now include the verified `sessionId`; `/api/me` includes required `impersonation` and `impersonationPermissions` fields. Sync the additive core migration `0024_impersonation.sql`; see the [consumer contract](docs/kit/product-consumer-contract.md).

### Flow approval lifecycle ports

- Add optional approval-opened and approval-closed ports to `driveFlowRun`, with stable Organization/run/task identity and the winning D1 approval outcome (Roxabi/roxabi-boilerplate-cf#474).
- Run callbacks in dedicated caller-owned Workflow steps with three native retries. Scrub callback failures before owner logging; after exhaustion, log and continue without changing the business decision, deadline or wake budget. Notification loss remains possible; forced termination does not guarantee closure. Producer composition and live lifecycle guards remain App-owned, as described below.

### Notifications

- Add the pure `@kit/notifications` root: validated immutable type registration, User and Organization destination resolution, delivery eligibility, JSON display-parameter validation and an App-copy email layout (Roxabi/roxabi-boilerplate-cf#476).
- Keep `tasks.assigned` and `flows.approval_requested` declarations in the Example App, with email and Slack enabled by default under external rules. Their pure definitions do not dispatch providers or own durable Delivery execution.
- Resolve rules from one captured set of Channel, selector and boolean values per call, and validate and match each Organization destination against one captured selector, so accessor-backed inputs cannot change policy between validation and delivery eligibility.
- Add separate `@kit/notifications/schema` and `/repos` exports, seven constrained tables, the opt-in `notifications` catalog set and additive Example App migration `0023` (Roxabi/roxabi-boilerplate-cf#477).
- Admit Inbox rows and initial Delivery intentions atomically, preserve active-source deduplication, scope Inbox and configuration operations by their exact owner, and commit administration audit with effective mutations.
- Persist monotone admission observations with a fixed 24-hour deadline, conditional terminal receipts, unified fair candidate pagination and bounded Organization-scoped retention. The App derives Workflow identities and never reuses Delivery IDs; storage does not create or restart a Workflow.
- Preserve every decoded cursor key in the shared core helper, including JSON `__proto__` data keys, so Notifications' strict keyset schemas can reject unknown input instead of silently losing it before validation.
- Add the session-only Example App Notifications HTTP interface: global User rules, type catalogue, Organization-scoped Inbox and effective rules, and Deployment/Organization administration metadata (Roxabi/roxabi-boilerplate-cf#478).
- Gate Organization administration with `manage_notifications` at `admin`, preserve logged support reads without an Inbox or write bypass, and commit admin rule audit atomically. Personal rules and read marks remain unaudited; authenticated API keys are refused.
- Render Inbox content from API-owned French/English catalogues at read time, expose configured lock provenance separately from live Module availability, and validate strict request/keyset shapes without widening the 512-character cursor cap. This HTTP slice adds no destination route or Delivery runtime; producer composition is described below.
- Preserve JSON media-type client faults as safe 400 responses, retain schema field errors, and project the complete external-Channel/ASCII identifier grammar and closed Delivery DTO into OpenAPI.
- Route approval Notification links through the authenticated App run view for eligible Organization members without a Platform role; keep the administrative entry restricted and the flows API authoritative.

### Notification producers

- Add server-only App `notify` / `resolve` composition with factual Organization, membership and Module access, complete rule/destination pagination, optional actor exclusion, and independent collective intentions without a collective Inbox (Roxabi/roxabi-boilerplate-cf#479).
- Connect Task assignment events through the existing awaited audit hook, filter each recipient through object visibility, and resolve removal, deletion, completion or a terminal stage. The Task adapter gates resolution and pending Delivery skips on current lifecycle facts inside one D1 batch; a delayed removal or compensation cannot close a later eligible reassignment. Reopening alone emits nothing.
- Connect Flow approval ports to the existing owner. Every opening checks current D1 run, sealed approve task, waiting receipt and terminal decision before and after admission. Decision and cancellation routes attempt exact-source resolution after committed business writes and before wake or termination, including repair on repeats; resolution failure never reverses the business decision.
- Add optional trusted, repository-only SQL predicates that narrow the existing resolution scope and both lifecycle pairs atomically. Task domain stays in the App; the pure root, generic `ResolveInput`, unconditional default resolution and read timestamps remain unchanged.
- Persist stable SHA-256 Delivery identities and their original 24-hour admission deadlines, but do not create a Delivery Workflow, contact providers or reconcile admission. E5 owns those effects; E4-era pending intentions are not an eventual-send guarantee and may never be sent automatically after their original admission window closes.

### Notification email Delivery

- Compose User/email intentions with a separate, stable-ID `NotificationDeliveryWorkflow` after the Inbox transaction commits; admission failures preserve the committed result and do not prevent sibling handoffs (Roxabi/roxabi-boilerplate-cf#480).
- Keep automatic admission inside the original 24-hour window, observe existing owners without restarting them, and reconcile one fair page per Organization. Slack and Organization/email remain uncomposed: they are not sent or falsely finalized because a channel is unavailable.
- Use three native steps, five send retries and a strict private retry envelope with an explicitly constant backoff. Every physical attempt rechecks current access, rules, resolution and verified email; terminal receipts and checkpointed sends are not replayed. Acceptance before checkpoint can still produce a duplicate.
- Render localized App copy, trusted source links and the authenticated rules API link in both email formats; preserve staging policy and classify only typed local or documented structured CF errors. `sent` means transport acceptance, not recipient receipt.
- Add five-minute maintenance and bounded retention, terminalizing pending children before Notification cascade deletion. Preserve native retention defaults without claiming effective account retention or automatic expiry from local tests.

### Tasks and Organization integrity

- Add optional assignee deltas to task mutation events. Task creation and its initial assignees commit atomically; replacement and its baseline read also share one D1 batch, including rollback across insert chunks. Unchanged updates omit the event field and audit metadata excludes assignee ids (Roxabi/roxabi-boilerplate-cf#473).
- **Breaking:** `replaceAssignees` returns `{ added, removed }` or `null` for an unowned task, rather than a boolean. Migrate callers to the [consumer contract](docs/kit/product-consumer-contract.md).
- Promote the Tasks tenancy contract migration after deployed-expand, live-count and disposable-D1 proof. Add database stage-ownership guards without rebuilding tasks; Organization foreign-key rebuilds remain pending and refuse unknown inbound dependencies before touching data (Roxabi/roxabi-boilerplate-cf#348, Roxabi/roxabi-boilerplate-cf#400).

### CI runtime

- Keep local Root complete, ordered and fail-fast, joining current-run Core and Coverage receipts into the CI verdict. The deploy check conservatively proves the CI `always()` conjunction on push while refusing unknown conditions (Roxabi/roxabi-boilerplate-cf#555).
- Amortize Coverage setup across bounded Package groups with a single-pass partition while keeping Apps dedicated, preserving an independent Root invocation and receipt per workspace, and collecting every workspace's report tree before the next cleanup.
- Preserve valid push-safe consumer conditions with separately parenthesized boolean operands in the deploy-gate check.
- Reuse real credential hashes only in synthetic API fixtures; keep default seeds and authentication operations on real crypto, with independent-salt and cross-context reset oracles.
- Keep the Web QueryClient registry separate from the provider renderer so global test setup does not preload the rendering graph; exercise query-cache isolation after a failing teardown.
- Inventory TypeScript inputs without repeating semantic type checking; run Biome global-rule plants with a snapshot of the root config and ignore file through the installed, lockfile-pinned package, retaining the actual-root config contract and full-root lint. Reject ambient binary overrides instead of testing a different executable from lint.
- Use all available CPUs in the five measured multi-file Kit suites only in CI, preserving local run/watch defaults, per-file isolation and sequential coverage execution.
- Default Auth tests to Node and opt the real forms renderer into happy-dom per file; retain explicit renderer cleanup and the existing isolation and coverage floors.

### Dependency maintenance

- Upgrade Biome to 2.6.7 and remove the temporary version hold after real-document formatting proof. Two ordered lists become loose, changing rendered paragraph spacing; future tight lists with adjacent code fences can also be loosened by the staged formatter.
- Product sync: inheritors must normalize Product-owned Markdown and YAML and fix new `noComponentHookFactories` and `useWhile` errors before their full Root gate and deploy. The Kit Root proof does not establish that unchanged Product-owned files pass. Canonical formatting adds substantial source padding and reduces readability in large tables; this is an intentional migration tradeoff, alongside the two documented list-layout changes.
- Raise the shared Zod minimum to 4.6.7, matching the already resolved version.
- Update Happy DOM test environments to 21.0.4 or later to address GHSA-834v-8h66-3h79.

### Documentation gates

- The ADR index gate accepts alignment padding in table cells while retaining reference and status checks.

### Markdown

- The Example App uses `@tanstack/markdown` 1.x. Its `SafeMarkdown` wrapper retains disabled HTML, dropped images and protected outbound links; consumers should verify their own Markdown rendering when upgrading.

### MCP tool refusals

- `toolRefusal(payload)` opts a tool into a domain refusal with MCP `isError: true`, structured content and JSON text. Ordinary results remain successes; unexpected exceptions retain public-error redaction.
- FastMCP's minimum compatible version is `^4.23.8`; the hosted Edge upgrade forwards refusal flags. Register tools through the existing catalogue seam.
- On hosted Edge, thrown tool errors now arrive as MCP results with `isError: true`, rather than JSON-RPC errors. Unsupported `MCP-Protocol-Version` headers on non-initialize requests now receive HTTP 400; initialize negotiates a supported requested protocol version.

### Dependabot automation

- Evaluate Dependabot changes from captured immutable head and base evidence; a withheld, failed or mismatched result cannot publish an automatic authorization receipt.

### Authentication reads

- Better Auth uses native Drizzle joins for session/user and related account/Organization reads. Supplied schema tables receive matching relation metadata; no SQL migration or cookie-format change is needed.
- **Breaking:** `createOrgMiddleware` replaces the `findOrgById` and `findMembership` ports with `findOrgContext(db, orgId, subject)`. Migrate both properties together; keep `getPlatformRole` for the standalone Platform Role guard. See the [consumer migration](docs/kit/product-consumer-contract.md#authentication-reads-and-organization-context-migration).
- Organization context reads status, the subject's Organization membership and Platform Role in one scoped query. Ordinary nonmembers receive 404 regardless of Organization status; suspended members remain forbidden. Super-admin break-glass, bypass audit and Module checks are preserved, without cross-request authorization caching.
- The permanent authentication regression contract for Roxabi/roxabi-boilerplate-cf#532 is described in [testing](docs/kit/testing/auth-seams.md#authentication-regressions). This is not a production latency claim or a resolution of Roxabi/roxabi-boilerplate-cf#398.
