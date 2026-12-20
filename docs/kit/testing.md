# Testing

Rules the scripts cannot state: which lane runs, what merge protection does not enforce, and how auth, debt and dependency updates are admitted. Task lists are the `validate:full` and `validate:tooling` scripts in root `package.json`. Numeric floors are each workspace's `makeCoverage(...)` call.

## Gates

Local is the gate. CI repeats the applicable checks. It is not where a red is discovered.

| Command                        | Runs                                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run validate:full`        | Root quality gate: the tasks named in that script, including lock provenance, lint, typecheck, banlist, `debt:check`, `test:coverage`, `license:check`, `quality-gates:check`, build, smoke and knip. |
| `bun run validate:tooling`     | Tooling self-tests named in that script. Not a substitute for `validate:full`.                                                                                                                        |
| `bun run test:coverage`        | Native Vitest coverage per workspace (`scripts/kit/test-coverage.ts`). Does not run the Root gate.                                                                                                    |
| `bun run test:ci-join-no-node` | Replays the final `ci` join with Node off `PATH`.                                                                                                                                                     |
| `bun run debt:check`           | Suppression scan. Self-test: `bun run test:debt`.                                                                                                                                                     |
| `bun run license:check`        | SPDX allowlist, then `--self-test`. `UNKNOWN` warns. Not a malware scan.                                                                                                                              |
| `bun run quality-gates:check`  | File length, then folder size. Ignores inherited exemption overrides.                                                                                                                                 |
| `bun run env:check`            | Example-api schema against example files. DX only; not production secrets.                                                                                                                            |
| `bun run deps-guard -- …`      | Supply-chain guard. `bun run test:deps-guard` is on the tooling lane, not in `validate:full`.                                                                                                         |

Pre-push (`.lefthook/pre-push/`, `scripts/kit/pre-push-validate.ts`) runs the upstream guard and the secret scan, then `scripts/kit/select-tooling.ts`, before a lane writes the checkout. The lane is skipped only when stdout is exactly `tooling lane: skip` and the status is 3. Any other result runs tooling. The hook then runs `validate:full` and, unless skipped, `validate:tooling`. With at least eight logical CPUs and a usable `taskset` set, the lanes run together (four CPUs for tooling, the rest for `validate:full`). Otherwise they run in series. Each lane finishes; one failure refuses the push. A push that only deletes remote refs runs no lane. The lanes check this checkout only.

On a complete checkout, `validate:full` runs independent checkout readers two at a time, then the rest in recipe order. A partial clone runs the recipe serially. Local `validate:tooling` takes four tasks at a time, in recipe order, and starts none after a failure. A CI tooling shard takes two.

Product pre-push may narrow coverage to touched enrolled Product Apps and their dependents. Uncertainty runs the full bar. Hosted CI remains authoritative.

The final `ci` job joins receipts for the current attempt only. Re-running failed jobs is unsupported: evidence from the earlier attempt is never reused. Use "Re-run all jobs" on the same SHA. `bun run test:ci-join-no-node` covers Kit and Product receipts with tooling selected and skipped.

`bun run test:e2e:ci` and `bun run test:e2e:design-system` are not in `validate:full` or Lefthook. `packages/config/` is a tooling-asset directory (no manifest, no `@kit/config`). Shared coverage options are `packages/config/vitest-coverage.mts`.

## Coverage

`makeCoverage(directoryName, thresholds)` in `packages/config/vitest-coverage.mts` sets the shared v8 include and exclude. Each workspace passes its floors. A partitioned App keeps exactly the four global floors: CI parts defer them and the merge applies them to the full map. A glob or object `perFile` floor fails the parts closed. The merge reads `coverage/<App directory>/coverage-summary.json`, so the name passed to `makeCoverage` must be that directory, as the Kit Apps do.

Membership comes from each workspace `test:coverage` script. Kit tiers live in `scripts/kit/test-coverage.ts`. Product tiers live in `config/product/coverage-order.txt` (`<high|medium|lower> <workspace>`). An undeclared, stale or duplicate workspace fails. `COVERAGE_ONLY` and `COVERAGE_CHANGED_BASE` are mutually exclusive and do not run the Root gate. Partition lines (`config/product/coverage-partitions.txt`: `apps/<name> <N>`, N in 2–8; Kit `COVERAGE_PARTITIONS`) fail closed when invalid and do not change local runs. Local coverage is one process per workspace. HTML is skipped when `GITHUB_ACTIONS=true`.

Support directories, DOM setup, the private auth SQLite fixture and the Node-only Worker alias are excluded. Do not raise ui or web percent by rendering every export. Never lower an auth floor or delete a negative case to go green.

Optional weights live in `config/kit/coverage-file-weights.json` and `config/product/coverage-file-weights.json`. Refresh from every `coverage-raw-*` artifact of a complete green run before its retention expires. A part manifest alone does not prove the run was green.

```sh
bun scripts/kit/root-gate-coverage-weights-cli.ts refresh apps/my-api /path/to/part-1 /path/to/part-2
bun scripts/kit/root-gate-coverage-weights-cli.ts print apps/my-api
```

Missing or invalid weights use native sharding. A wrong-owner or undeclared App is refused. Remove an App's weights in the same change that retires its partition.

## Ownership

| Layer              | Owns                                              | Does not own                   |
| ------------------ | ------------------------------------------------- | ------------------------------ |
| `packages/*`       | Public API of the capability                      | Product scenarios              |
| `apps/example-*`   | HTTP composition, dual auth, IDOR, CORS, cookies  | Re-implementing package crypto |
| `apps/<product>-*` | That product's domain risks                       | Forks of `@kit/*`              |
| `scripts/kit/*`    | Architecture gates (names in root `package.json`) | Domain behaviour               |

Put the test next to the contract it locks. A package unit test does not replace an Example App composition test, or the reverse.

## Risk tiers

The numbers are the `makeCoverage` arguments, not this table.

| Tier | Scope                                                      | Rule                                                                            |
| ---- | ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| T0   | `@kit/auth`, `@kit/example-api`, front-end auth client     | Never lower auth floors without an ADR. Keep 401, IDOR and bad-signature cases. |
| T1   | `core`, `storage`, `db`, `types`, `@kit/api-client`, `mcp` | Raise when the surface grows.                                                   |
| T2   | `@kit/ui`, `example-web` chrome                            | A low global percent is acceptable only while named contract suites stay green. |
| T3   | thin `email`, mcp-example smoke                            | Do not treat the percent as product security.                                   |

Starter API and starter web floors are in their Vitest configs. Starter HTTP tests cover authentication and Organization isolation; web smoke covers sign-in and the authenticated shell. Percent is a ratchet, not permission to delete cases.

## Pull requests

Use [`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md). The test plan lists commands actually run (`bun run validate:full`, or `bun run --filter @kit/example-api test`).

| Touched                 | Required                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------- |
| Auth, keys, cookies     | Update the seams below. Proof, and review by someone who did not implement the change. |
| New protected resource  | Unauthenticated rejection and an IDOR case for that resource.                          |
| `packages/*` public API | A package unit test, and an Example App that still composes it.                        |
| UI primitive            | A contract test in `packages/ui`, or a stated reason.                                  |
| Front-end API client    | `credentials: 'include'` stays green.                                                  |
| Product domain          | Must not land in `packages/*`.                                                         |

A useful test names the failure and asserts the public contract (status, `error.code`, cookie flags). Do not use elapsed time, sampled memory or queue depth as a proxy for correctness. Refuse a happy path with no negative, `expect(true)`, and deleting negatives to satisfy a floor.

## Auth test seams

Lock the stable wire, not Better Auth internals ([ADR-0002](architecture/adr/0002-session-hmac-interim-vs-better-auth.md)):

1. Crypto, session and `sk_` hash — `packages/auth` unit tests.
2. Cookie plus `sk_`, cookie flags, IDOR — `apps/example-api` integration.
3. `credentials: 'include'`, envelope map, 401 — `apps/example-web` `lib/api*`. UI chrome is not this seam.

Keep `auth-session-regression.test.ts` and `auth-org-regression.test.ts` green on the real Example App HTTP seam: missing, invalid, expired and deleted sessions; refresh and next-request revocation; alternating identities; nonmember privacy; suspended members; live membership changes; an unbound legacy key; audited super-admin break-glass. Example App coverage does not prove an external Product adopted the Kit.

## CI GitHub App

One App for the target repository. No PAT. This is the maintained setup, not a claim that an App is provisioned.

- Secret `CI_APP_PRIVATE_KEY`: the PEM. Never commit or print it.
- Variable `CI_APP_ID`: Client ID used to mint tokens. Distinct from the numeric App ID.
- Repository-level on GitHub Free private (organization values do not reach those repositories): `HEAD_AUTH_REPOSITORY_ID`, `HEAD_AUTH_OPERATOR_IDS` (JSON array of numeric user IDs, not logins), `HEAD_AUTH_APP_ID`, `HEAD_AUTH_BOT_USER_ID`. All `HEAD_AUTH_*` must be valid together.
- Permissions: Contents, Workflows and Pull requests read/write. Merge tokens request only Contents and Workflows write. A read-only `GITHUB_TOKEN` reads evidence.
- All `HEAD_AUTH_*` absent, after complete pagination, skips evaluation. A partial, malformed or unreadable policy fails closed. Without the App ID, a complete policy allows read-only evaluation. Dependabot capture needs the App to record a withdrawal.
- Optional ruleset `main-ci-app-landing` can limit `main` updates to the App bypass actor. On the pull-request path that actor bypasses the whole ruleset, so this gate remains required. Do not activate it until an authorized exercise shows the App token can merge.

`merge-on-green.yml` evaluates and lands. `dependabot-automerge.yml` runs the guard, then may issue a receipt. `deploy-gate.yml` and `staging-pin.yml` use the App token; staging checks the sender against `HEAD_AUTH_BOT_USER_ID`. `dependabot-alert-slack.yml` is optional and needs Dependabot alerts: Read to list alerts.

## Reviewed-head authorization

Authorization is an authenticated pull-request comment, not a label. The body starts with `<!-- kit-head-authorization:v1 -->` and a JSON record (`scripts/kit/lib/head-authorization-core.ts`). A grant is `kind: grant`, lane `reviewed` (source `native` or `manual`) or lane `dependabot` (source `dependabot`). A withdrawal is `kind: withdraw`, `lane: all`, `source: revoke`. The record binds repository ID, pull-request ID, number, exact head SHA, base ref and base SHA. A Dependabot grant also requires the evaluated base SHA to stay current. A changed head cannot reuse its predecessor's receipt.

Confirm an explicit withdrawal before stopping, reviewing or pushing to a protected branch. After withdrawal or conflict, require fresh admission. Do not silently rebase. The reviewed lane holds a receipt that is not strictly newer than a reopen, force-push, head deletion or head restore on the pull-request timeline. Unreadable history holds the pull request. A `reviewed` label is not a receipt.

Readers match numeric operator IDs, or both App and bot IDs on the machine lane (Dependabot author required). An edited, duplicate or unassociated record holds. Jobs use default-branch code and read pull-request facts from GitHub. They do not run pull-request head code.

## Merge residual

On GitHub Free private, merge-on-green is process, not branch protection. A writer or admin can merge in the UI or with `gh pr merge` without a receipt, and can push directly to `main`. Required checks are not implied.

On a trusted wakeup the gate still requires an open, mergeable, non-draft pull request and a valid receipt. Kit evidence requires a successful check named `ci`, `validate-full` or `lint-typecheck-test`, and a secret scan whose name contains `TruffleHog` or `Secret scan`. `neutral` and `skipped` do not satisfy those. A merge `409` is a stale hold. The last base read is not atomic: a writer can retarget the pull request or advance the base after it. GitHub stores comments, not an immutable ledger.

A wakeup is not admission. A successful `CI` or `Product CI` completion, a receipt or withdrawal comment, or a default-ref dispatch can wake the gate. Other workflow conclusions skip it. Evaluation scans eligible open pull requests and can merge another that is already authorized.

## Supply chain

Dependabot version updates use `package-ecosystem: bun` and text `bun.lock`. GitHub has no native Bun security-update pull requests. Keep alerts enabled. `package-ecosystem: npm` does not own `bun.lock`.

Install-time: `trustedDependencies` is `[]`, so Bun runs no dependency lifecycle script. `bunfig.toml` `minimumReleaseAge` is 259200 seconds, the same window as Dependabot `default-days`. Gate launchers use `config/kit/bunfig.gates.toml` and do not read that install policy.

Ownership follows the manifest path. The Kit owns the root, `packages/*`, Example Apps and inherited workflow pins. A Product owns `apps/<product>-*`. Review the whole lock diff. Do not copy the Kit lock over Product resolutions.

`bun run deps-guard` judges a captured snapshot (`scripts/kit/check-deps-guard.ts`). Human mode exits 0 on PASS, 2 on WITHHOLD and 1 on error. Machine `--pr-evaluate` exits 0 for ALLOW or WITHHOLD. WITHHOLD cannot issue a grant. `reviewed` and `deps-automerge` are hints, not authorization. Machine admission does not cover majors, `wrangler`, or `better-auth` / `@better-auth/*` session-cookie and `getSession` changes; those need a human review. Reason codes are the `ReasonCode` union in `scripts/kit/deps-guard/types.ts`: `PROVENANCE_DOWNGRADE`, `PUBLISHER_CHANGE`, `NEW_INSTALL_SCRIPT`, `NEW_PACKAGE_INSTALL_SCRIPT`, `TOO_YOUNG`, `NON_REGISTRY`, `INTEGRITY_CHANGED`, `ADVISORY`, `METADATA_UNAVAILABLE`, `REGENERATE_TYPES`, `BETTER_AUTH_REVIEW`, `ACTION_UNPINNED`, `ACTION_IMPOSTOR`, `WORKFLOW_BEYOND_PINS`, `FOREIGN_COMMIT`, `UNEXPECTED_FILE`, `KIT_PATH`, `OWNERSHIP_UNAVAILABLE`.

A `wrangler` bump stays withheld (`REGENERATE_TYPES`) until a maintainer branch from the base runs `bun run types` in every Worker App that commits `worker-configuration.d.ts`. Do not run `bunx --bun wrangler types`. Version updates of `trufflesecurity/trufflehog` are ignored; the pin source is `config/kit/trufflehog.version`.

If a Bun updater drops lock metadata, withdraw any live grant, rebase on `main`, and regenerate `bun.lock` from the base lock. `lock-provenance:check` requires an explicit `trustedDependencies` array in `package.json`.

## Debt and size exemptions

In `.ts` and `.tsx` under `apps/` and `packages/` (not `.d.ts`), each `biome-ignore`, `@ts-expect-error` and `@ts-ignore` must carry `DEBT:<slug>` after the reason (`—`, `-` or `--`, then optional space, then `DEBT:`). The slug matches `[a-z0-9]+(-[a-z0-9]+)*`. Untagged markers fail (`DEBT_UNTAGGED_MODE`, default `fail`). Expiry warns (`DEBT_EXPIRY_MODE`, default `warn`; `DEBT_EXPIRY_MONTHS`, default 6). A marker is stale when the file's last commit is older than that window and the first 160 characters have no `DEBT:<slug> #<N>` pin (1–6 digits). The pin is a permanent expiry exemption. A required Git lookup failure blocks. `validate:full` uses checkout defaults and ignores inherited debt-policy overrides.

File length (`scripts/kit/check_file_length.ts`, default 300 raw lines, tests excluded) and folder size (`scripts/kit/check_folder_size.ts`, `QG_FOLDER_MAX` default 40 direct `.ts`/`.tsx` children) read `config/kit/file_exemptions.txt` and `config/kit/folder_exemptions.txt`, plus the Product copies under `config/product/`. Format: `<path>  # <N> …`. `N` is a cap: growth past it fails. Prefer splitting over raising the cap.

## D1 round-trip ceilings

Every authenticated Example and Starter API route has a tested D1 round-trip ceiling on the real HTTP App. Lower the ceiling in the same change that removes calls. [`countD1RoundTrips`](../../packages/db/README.md) from `@kit/db/testing` counts each `first`, `all`, `run`, `raw`, `exec` or `batch` once. `prepare` and `bind` do not count. A Product App records its own ceilings.
