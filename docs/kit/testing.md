# Testing strategy — Chemin A kit

SSoT for **how we test** this monorepo. Complements the [`AGENTS.md`](../../AGENTS.md) constitution, [documentation index](./README.md), [development process](./processes/dev-process.md), [stack standard](./standards/stack.md), axial [ADR-0001](architecture/adr/0001-primary-axis-packages-compose-apps.md) and dual-credential [ADR-0002](architecture/adr/0002-session-hmac-interim-vs-better-auth.md).
ADR-0002 records the retirement of HMAC sessions.

---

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

## Doctrine (one screen)

| Principle                          | Meaning                                                                                                                                |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Effective tests > vanity %**     | Ask: _if this breaks in prod, which test fails?_                                                                                       |
| **Local is the real gate**         | Tree validation + applicable tooling self-tests **before push**. CI is a **guardrail**, not the place you discover red.                |
| **Tiered floors, not one goal**    | High floors on auth/API; low global floors on ui/web **only if** named contracts stay green.                                           |
| **Ownership follows PRIMARY axis** | Package contracts in `packages/*`; composition in `apps/example-*`; product risks only in `apps/<product>-*`, in product repositories. |
| **No checklist theater**           | PR boxes map to **named suites / CP-IDs**, not “tests added”.                                                                          |
| **Explicit merge checks**          | [Phased tooling](./testing/phased-tooling.md) distinguishes blocking Kit journeys from optional Product journeys.                      |

**Anti-slogan:** “We deprioritized coverage for quality” must never mean “we lowered T0 floors” or “we deleted negative cases.”

Root core, grouped coverage and the Product CI template call `scripts/kit/ci-install.ts` after
selecting Node from `.node-version` and Bun from `package.json`. That script exposes npm-bundled
`node-gyp` through a temporary job-local PATH shim only during the frozen Bun install. A missing
executable or failed install fails the job; no global package or lockfile change is involved.
The current lock's `trustedDependencies: []` prevents dependency install lifecycle scripts from
running, so this install does not exercise a native compilation fallback. Prebuilt success does
not prove source compilation. An explicit native source build is a separate proof and does not
establish that an install fallback ran.

The final `ci` job stages and joins receipts with Bash and Bun; its coverage discovery only
lists workspaces and partitions. It does not install dependencies or execute Vitest. Merge on
Green and Dependabot Auto-merge execute trusted Kit scripts with the same pinned Bun version,
without installing Node for their shell steps. Coverage producers and Tooling shards still
select Node for their native suites and fixtures. JavaScript actions use the runner's own runtime.

In the Kit, `test:ci-join-no-node` replays the final job's shell steps on an isolated `PATH`
without Node. That command is named by `kit_only` and is absent from a Product. The Kit proof covers Kit and Product receipts with Tooling selected and skipped, and verifies
that a missing Product receipt fails the join and that a later attempt missing Core or Tooling
receipts asks for a full rerun.

Each run attempt accepts only its own evidence: the coverage parts' RAW evidence and the Core,
coverage and Tooling receipts carry the attempt in their artifact names, and the coverage merge
and the `ci` joins read only the current attempt's. Re-running only the failed jobs ("Re-run
failed jobs", `gh run rerun --failed`) is therefore unsupported. The jobs it leaves out keep
their success, but their evidence keeps the earlier attempt's name and is never reused. The merge
and the joins see only downloads and producer results, not which jobs an attempt re-ran. At a
later attempt, a merge refusal for a missing part and a `ci` join refusal for a missing receipt or
a failed producer therefore keep their cause and add: if this attempt re-ran only the failed jobs,
use "Re-run all jobs" (`gh run rerun` without `--failed`) on the same SHA. A complete later
attempt joins normally (go-silex/unkillable-kit#527).

The Root gate writes a JSON line per attempted task, alongside its running logs and
task output: `event` is `root-gate:task`, `task` names the task, `durationMs` is monotonic elapsed
milliseconds rounded to three decimals, `status` is `passed` or `failed`, and `exitCode` is the
child exit code (or 1 if unavailable). A failure is recorded before fail-fast stops execution;
read-only plan modes emit no task timings. A CI Tooling shard runs two tasks at a time, whatever
the runner's CPU count: tasks start in the order of the shard plan, its long tasks first rather
than recipe order, each keeps its output and its record in one block, blocks follow that order,
and `durationMs` includes the time a task shared with another. Once the gate has seen a failure,
the shard starts no further task and records the ones still running. Its log shows the failed
task once the blocks before it are closed, and its receipt is written when the running tasks have
ended. A shard that cannot capture a task's output, or whose log is refused, fails without a
receipt.

In the Kit, a local `validate:tooling` run takes four tasks at a time, in recipe order, with the same blocks
and records; once it has seen a failure it starts no further task and waits for the running
ones. CI Core and local `validate:full` batch independent checkout readers two at a time,
without the shared Bun transpiler cache. Remaining tasks run in recipe order after the batch;
in particular, the orphan scan still follows the typecheck that can generate its inputs.
Partial clones run the whole recipe serially to preserve Git's lazy object fetching. Core
receipts keep recipe order. Pre-push runs the upstream guard, the secret scan, then one lane
script. The script selects the tooling lane first because the selection reads the checkout
and a lane writes there.
It then runs `validate:full` and, unless the selection skips it, the tooling lane. The Kit runs
`validate:tooling` there. That command is named by `kit_only` and is absent from a Product. A Product runs `productPushToolingTasks`
(`scripts/kit/root-gate-product-probes.ts`) through `validate:full -- --product-tooling`: the live
probes, the two merge-gate suites and the [opt-in capability
suites](testing/ops-model.md#opt-in-capability-suites), without the Kit's own self-tests. An
unreadable inheritance marker refuses the push. When the push
can use at least eight logical processors and `taskset` can read that CPU set, the hook runs the
lanes at once: four CPUs for tooling and the rest for `validate:full`, with no overlap.
Descendants inherit their lane's CPU set, so Vitest sizes its default worker pool to the lane,
and nested task batches cannot compete for the other lane's CPUs. In this mode, the hook caps
an inherited `VITEST_MAX_WORKERS` at the lane's CPU count minus one, without raising a lower
limit. With 12 visible CPUs, `validate:full` sees eight and tooling sees four. With fewer than
eight, an unreadable count, or no usable affinity list (including systems without `taskset`),
the lanes run in series on the push's whole CPU set. The hook prints the count it read. Each
lane runs to its end whatever the other returns and prints as one block, `validate:full` first;
one failure refuses the push. When every record Git passes deletes a remote ref, the push sends
no object of this repository and the lane script runs no lane; the upstream guard and the
secret scan still run. Any other record, no record, an invalid ref name or a missing remote
name keeps both lanes. A SHA-256 record keeps the checkout check, which refuses it. The lanes
check this repository's checkout only: the submodule commits that a recursive push sends are
not validated by these lanes, before or after this skip. Git pushes them from the submodule
repository, which runs its own hooks if it has any installed.

Product pre-push may narrow coverage to touched enrolled Product Apps and their manifest
dependents (or all enrolled Product Apps on fallback) under
[ADR-0024 D7](architecture/adr/0024-root-single-quality-gate.md#d7--local-pre-push-product-coverage-narrowing).
This local optimization trusts the workstation's Git refs and transport; hosted CI and
merge-on-green remain the authoritative merge guardrail.

The two lanes then share one checkout while `validate:full` writes into it: build outputs,
coverage and Wrangler state. So a tooling self-test works on fixtures and on
tracked files, and reads no part of the live tree that `validate:full` writes: when it walks,
scans or archives a live folder, it leaves those parts out. What it creates goes to a temporary
folder. The caches that tools keep under `node_modules` are the exception on both counts. The
current-tree check behind a self-test runs in `validate:full`. Both lanes drop inherited `ROOT`,
`*_ROOT`, `QG_*`, scanner policy and Git checkout, object-store or ancestry overrides; they
keep `GITHUB_REPOSITORY` only in GitHub Actions. Wrangler migration scans require a config,
except in a Product that omits every Kit App shipping one (ADR-0027 D6).
Fetched cache files are renamed into place. **Does not prove:** hostile env (`PATH`,
`GIT_CONFIG_*`, `LD_PRELOAD`) or transitive imports and shell sources (e.g. `GIT_CONFIG_COUNT`
in `hermetic-git`) are outside the inventory.

Workspace Vitest configs use the shared `ciMaxWorkers` setting: GitHub Actions
(`GITHUB_ACTIONS=true`) uses all available CPUs; locally (including `CI=true` shells), Vitest
keeps its defaults. Coverage parts and their merge use the same App config.
Root lint checks the dedicated Vitest config or the Vite fallback without loading it. It
reports a missing config in a Vitest workspace, a missing shared setting or `fileParallelism: false`
(which forces one worker). Kit findings fail lint; Product findings warn without failing it.

For an App copied from an older starter, import `ciMaxWorkers` from
`../../packages/config/vitest-workers.mts` and set `test.maxWorkers` to it in the App's config.
Keep any Product-specific worker limit if its suite needs it; the warning is advisory.

Kit web Apps, web starters and `@kit/ui` use a shared 3,000 ms Testing Library wait limit for
`findBy*` and `waitFor`. This tolerates a loaded host without raising the Vitest test timeout or
adding a different wait limit to each test. In a Product App, import and apply the same options in
its own Vitest setup file (here `apps/<product>-web/src/test/setup.ts`):

```ts
import { configure } from '@testing-library/react'
import { domTestingLibraryConfig } from '../../../../packages/config/vitest-dom.mts'

configure(domTestingLibraryConfig)
```

Register the file in `test.setupFiles` if the App has no setup yet. If a separate test
`tsconfig` sets `rootDir`, include the monorepo root as the test `rootDir` and enable
`allowImportingTsExtensions`, as the starters do. The App's build config and the Kit-owned
options do not need edits.

Vitest keeps transformed modules in `node_modules/.vitest-cache` and clears them only when
`bun.lock` changes. A run between a lock change and the install records the new lock beside
modules built against the old tree, so an import resolved to the old version would outlive the
install. Every `bun install`, including `--frozen-lockfile` and the worktree setup, therefore runs
the root `postinstall` (`scripts/kit/invalidate-vitest-cache.ts`). It removes nothing: it gives the
cache metadata a lockfile hash that no lockfile has, so the next Vitest start clears the cache.
After an install, a local run matches a clean one without a manual removal, at the cost of one run
without cached modules, and a run already in progress keeps the modules it reads. A Product
inherits the script and the `postinstall` with the Kit upgrade. A run before the install still
tests the old tree, and the local gate does not detect a `node_modules` out of step with
`bun.lock` (go-silex/unkillable-kit#381): install after any change to `bun.lock`. An install with
`--ignore-scripts` leaves the cache as it is. A Vitest start that clears the cache can fail
another run in progress in the same checkout, as after any lock change. A Vitest config that
moves the cache with `fsModuleCachePath` is outside this script.

### Coverage part weights

Partitioned Apps can use versioned file timings to balance their CI parts
([ADR-0023](architecture/adr/0023-ci-coverage-partitions.md)). Kit weights live in
`config/kit/coverage-file-weights.json`; a Product may put only its declared Apps in
`config/product/coverage-file-weights.json`. The optional JSON maps each `apps/<name>`
to test paths relative to that App and positive durations in milliseconds.
Each weights file is limited to 4 MiB; larger files are refused before parsing.

To refresh a Product App, download every `coverage-raw-*` artifact for that App from a
complete green run before its one-day retention expires. From the repository root, pass the
downloaded part directories, including all parts of each run, to:

```sh
bun scripts/kit/root-gate-coverage-weights-cli.ts refresh apps/my-api /path/to/part-1 /path/to/part-2
```

The output is a JSON object for that App; merge it into the Product file without discarding
other Apps, then commit it. The tool checks each part manifest and blob digest and uses the
median of each file's measured execution, collection, setup and worker times across the supplied
runs. A file that Vitest skipped in a run gives no timing for that run; without any timing it is
left out of the output. A part manifest alone does not prove that the overall run was green: check
the run verdict.
To inspect the assignment without running tests:

```sh
bun scripts/kit/root-gate-coverage-weights-cli.ts print apps/my-api
```

The listing uses Vitest discovery. Unknown files receive 1000 ms, removed file entries are
ignored, and stale measurements can make the parts uneven without changing test membership.
Missing or invalid weights use native sharding; a wrong-owner or undeclared App is refused.
Remove an App's weight entry in the same change that retires its partition declaration.
Refresh after material test-cost changes and check the hosted parts again. The local monolithic
run, isolation, merge floors and one receipt per App do not change.

---

| What it answers                                       | Section                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| How local gates and CI divide responsibility          | [Ops model — local first, CI guardrail](./testing/ops-model.md)  |
| Which test floors apply by risk tier                  | [Risk tiers (floors + expectations)](./testing/risk-tiers.md)    |
| Which layer owns a test, its suite and its non-claims | [Ownership (axial — PRIMARY = packages)](./testing/ownership.md) |
| Which authentication seams and regressions to test    | [Auth test seams (ADR-0002)](./testing/auth-seams.md)            |
| Which check guards a risk and what it does not prove  | [Critical path inventory (CP-*)](./testing/critical-path.md)     |
| What makes an effective test                          | [What a good test looks like](./testing/good-tests.md)           |
| How coverage is measured                              | [Coverage tooling (reference)](./testing/coverage.md)            |
| What a pull request must demonstrate                  | [PR expectations](./testing/pr-expectations.md)                  |
| When browser journeys block a merge                   | [Phased tooling](./testing/phased-tooling.md)                    |

For [local startup and demo users](../../README.md#quickstart), use the root README. For coverage of design decisions, see [ADR-0015: hosted MCP OAuth](./architecture/adr/0015-mcp-remote-oauth-worker.md) and [ADR-0007: tasks and comments](./architecture/adr/0007-tasks-comments-kernel.md).

## D1 round-trip ceilings

Give every authenticated route in the Example and Starter APIs a tested D1
round-trip ceiling. Record the observed count for a representative authenticated
request through the real HTTP App, with a known fixture and an asserted response.
When a change removes D1 calls, lower its ceiling in the same change. Justify any
increase in the spec or pull request. A spec that changes authentication or
authorization must state its D1 round-trip cost on the affected request paths.

Products can reuse [`countD1RoundTrips` from `@kit/db/testing`](../../packages/db/README.md#measuring-http-requests).
The generated Product App does not inherit the Starter's ceilings; it records its own.
Each `first`, `all`, `run`, `raw`, `exec` or `batch` call counts once, regardless
of the number of SQL statements in it. `prepare` and `bind` do not count. Measure
after seeding and signing in, with a fresh counter for each request. These are
binding call counts on the tested paths, not elapsed latency, SQL statement
counts, or a guarantee about untested branches.
