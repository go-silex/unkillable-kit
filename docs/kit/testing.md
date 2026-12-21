# Testing

Rules the scripts cannot state: which lane runs, what merge protection does not enforce, and how auth, debt and dependency updates are admitted. Task lists are the `validate:full` and `validate:tooling` scripts in root `package.json`. Numeric floors are each workspace's `makeCoverage(...)` call.

## Properties and examples

Prefer a general property over a series of equivalent examples when it detects at least the same faults.
Test the observable contract without reproducing the implementation's logic. Keep reference examples,
boundary cases, negative paths and known regressions. Every generated failure must yield a reduced,
reproducible counterexample.

For small domains, consider checking every value. For generated cases in Vitest, use `fast-check` as a
dev dependency of the workspace under test. Keep runs bounded and the seed variable. When reporting
a failure, include the reduced input and the original `seed` and `path`. To replay it, pass
`{ seed, path, endOnFailure: true }` to `fc.assert` with the same generator. Keep each confirmed bug
as a deterministic regression. [Civil dates](../../packages/core/src/civil-date.test.ts) illustrate why
the expected destination matters: a round trip alone passes even if the offset is ignored.

## Gates

Gate model, CI runtime budget, commands and local discipline: [ops model](./testing/ops-model.md). Task lists are the `validate:full` and `validate:tooling` scripts in root `package.json`.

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

## CI App and merge

CI App setup, App-only ruleset, reviewed-head authorization, holds and repair: [CI App setup](./ci-app-setup.md). Merge residual and wakeup contract: [ops model](./testing/ops-model.md#merge-residual-github-free-private).

## Supply chain

Dependabot channels, ownership, automatic authorization, install-time layers, the auto-merge guard and alerts: [Dependabot and supply chain](./security-dependabot.md).

## Debt and size exemptions

In `.ts` and `.tsx` under `apps/` and `packages/` (not `.d.ts`), each `biome-ignore`, `@ts-expect-error` and `@ts-ignore` must carry `DEBT:<slug>` after the reason (`—`, `-` or `--`, then optional space, then `DEBT:`). The slug matches `[a-z0-9]+(-[a-z0-9]+)*`. Untagged markers fail (`DEBT_UNTAGGED_MODE`, default `fail`). Expiry warns (`DEBT_EXPIRY_MODE`, default `warn`; `DEBT_EXPIRY_MONTHS`, default 6). A marker is stale when the file's last commit is older than that window and the first 160 characters have no `DEBT:<slug> #<N>` pin (1–6 digits). The pin is a permanent expiry exemption. A required Git lookup failure blocks. `validate:full` uses checkout defaults and ignores inherited debt-policy overrides.

File length (`scripts/kit/check_file_length.ts`, default 300 raw lines, tests excluded) and folder size (`scripts/kit/check_folder_size.ts`, `QG_FOLDER_MAX` default 40 direct `.ts`/`.tsx` children) read `config/kit/file_exemptions.txt` and `config/kit/folder_exemptions.txt`, plus the Product copies under `config/product/`. Format: `<path>  # <N> …`. `N` is a cap: growth past it fails. Prefer splitting over raising the cap.

## D1 round-trip ceilings

Every authenticated Example and Starter API route has a tested D1 round-trip ceiling on the real HTTP App. Lower the ceiling in the same change that removes calls. [`countD1RoundTrips`](../../packages/db/README.md) from `@kit/db/testing` counts each `first`, `all`, `run`, `raw`, `exec` or `batch` once. `prepare` and `bind` do not count. A Product App records its own ceilings.
