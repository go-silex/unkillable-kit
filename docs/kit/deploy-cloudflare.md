# Runbook — Cloudflare deploy (kit showcase)

**Status:** No public showcase is currently deployed. Replace the example hosts before deploying.
**CD model:** **Cloudflare Builds** (git pull → build + deploy **on Cloudflare**) from the CI-gated branch **`deploy/main`**.  
GitHub CI = quality (`validate:full`) + the **Deploy gate** that moves `deploy/main`. GH does **not** ship the showcase.

| Related                                                                                        | Role                                                                                              |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [`environments.md`](#environments)                                                             | **SSoT** product git `staging`/`main` → Wrangler `--env` → CF isolation (kit HEAD is `main` only) |
| [`config/kit/deploy.cf.example.toml`](../../config/kit/deploy.cf.example.toml)                 | Operator profile template (account/hosts; gitignored local copy)                                  |
| [`scripts/kit/cf-builds/`](../../scripts/kit/cf-builds/)                                       | Install / migrate / deploy / SPA build scripts used by CF Builds                                  |
| [`email-cf-runbook.md`](#email)                                                                | Email Sending                                                                                     |
| [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)                      | CF native CI/CD                                                                                   |
| [Monorepos](https://developers.cloudflare.com/workers/ci-cd/builds/advanced-setups/#monorepos) | Root directory + per-Worker connect                                                               |

---

## 0. Model (normative)

Generic protocol (staging **and** production, product + kit): [`environments.md`](#environments).

Example App CD uses **`deploy/main` only**.

```text
dev → PR → GitHub CI (validate:full)       # prove quality
         → merge to main (merge-on-green)   # process gate
              → push main → CI + Secret scan on that SHA
                   → Deploy gate: all green → fast-forward deploy/main to that SHA
                        → Cloudflare Workers Builds  (API)   ← production branch deploy/main
                        → Cloudflare Pages build     (SPA)   ← production branch deploy/main
                             → available on operator-configured hosts
```

| Layer    | Who                                                                | What                                                                                                                      |
| -------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| **CI**   | GitHub Actions `ci.yml` · `secret-scan.yml`                        | lint, typecheck, tests, banlist, zero-edit, secret scan — **no deploy**                                                   |
| **Gate** | GitHub Actions `deploy-gate.yml` → `scripts/kit/promote-deploy.ts` | moves `deploy/main`, fast-forward only, to a SHA whose required push workflows (including `ci` and Secret scan) are green |
| **Pin**  | GitHub Actions `staging-pin.yml`                                   | opt-in: pins `staging` from the Deploy gate’s `deploy/main` push                                                          |
| **CD**   | **Cloudflare**                                                     | clone `deploy/main`, `bun install`, migrate D1, `wrangler deploy`, Vite build + Pages                                     |
| **Live** | Cloudflare                                                         | Worker `boilerplate-api`, Pages `boilerplate`, D1/R2                                                                      |

**No** GitHub deploy job, **no** `kit-deploy` artifact, **no** `CLOUDFLARE_API_TOKEN` on GH.

For **trunk + staging pin**, opt in on `main` with `config/product/staging-pin.json`
set to `{"enabled": true}` and configure `HEAD_AUTH_BOT_USER_ID` (go-silex/unkillable-kit#281).
Only the configured bot's `deploy/main` push passes the sender check before checkout;
break-glass pushes and superseded sources do not propagate. See
[Staging pin](#staging-pin-opt-in) for outcomes and recovery.

### “Only when CI is green”

Workers Builds / Pages trigger on the **push** to their production branch and cannot wait for a GitHub check. On GitHub Free private, merge-on-green is process, not enforcement: a red commit can still reach `main`. So CF never builds `main`:

Product pushes prove plan and Core, not coverage or Tooling; Ready PRs and dispatch retain
ADR-0024 selection, and Kit pushes stay full. The gate still requires Secret scan and declared
Product workflows. Direct pushes and merge-only regressions may deploy without full proof.

**Production branch:** `deploy/main` (Workers Builds and Pages).

| Piece              | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who moves it       | `deploy-gate.yml` only: after a successful **push** run of **CI**, **Secret scan** or **Product CI** on `main`, or by hand via _Run workflow_ (reconcile). PR runs and unsuccessful push runs allocate no promotion runner.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| What it pushes     | the **newest eligible first-parent commit** of `main` descended from `deploy/main`, among the 50 newest candidates. Required workflows must all report `success` on their **push** run for that exact SHA. A candidate whose Secret scan range exceeds 200 first-parent commits causes refusal. Older candidates outside the window are not evaluated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Required workflows | kit `ci.yml` + `secret-scan.yml`, plus the union of Product workflows declared at the resolved deployed SHA and at the candidate commit (`config/product/deploy-gate.json`; product mode when `inheritance.json` is present; `{"workflows": [".github/workflows/product-ci.yml"]}` — mandatory in product mode, `[]` if the product has no CI of its own). The union is monotone for that decision only: a candidate can add a requirement immediately, and omitting one does not erase what the deployed SHA still declares. It is not an eternal veto — promoting a commit that undeclares a workflow while that workflow's push run is still green moves the baseline; the next decision no longer requires it. Deleting the file before that promotion leaves the obligation missing and blocks. A workflow declared on the deployed SHA must run as **`Product CI`** (a gate trigger); another name there is refused. A wrong name only on a candidate-only path excludes that candidate and does not refuse the run. Each required workflow must run on every push to the branch, without a `paths:` filter (a missing run is not green). Latest run per workflow decides; `skipped`, `cancelled`, `queued`, missing → not green. Retirement is two promotions, not two merges onto `main`. The merge hold is two PRs: undeclare while the file and its green run stay, merge, then delete ([product-consumer-contract.md](./product-consumer-contract.md) § Product CI). The first promotion fast-forwards each required `deploy/<branch>` (`deploy/main`, and `deploy/staging` when that train exists) to the undeclaring commit while the old file's push run is still green. Until that promotion, deleting the file blocks. After it, a later commit may delete the file; shipping that deletion is the second promotion. `bun scripts/kit/promote-deploy.ts --check` is the local signal of that wait: it reads the local `refs/remotes/origin/deploy/<SOURCE_BRANCH>` snapshot (no fetch, no GitHub API) and judges those paths in the candidate working tree, not the old blob. A missing ref is bootstrap; a stale local ref still imposes the old obligation; a git or deployed-declaration failure refuses. It also validates the working-tree declaration with promotion's own loader, then each declared workflow: name, a `push` trigger whose `branches` admit the source branch under GitHub's filter syntax, no `paths` / `paths-ignore` / `branches-ignore`, no job-level `if` it cannot prove true on push. The same push and job rules apply to kit `ci.yml` and `secret-scan.yml`, without the Product CI name rule. An undeclared product workflow file is admissible unless that snapshot still requires it. `continue-on-error` must be absent or boolean false on every inspected job, step, and callee. A local callee whose `on` has no `workflow_call` is refused even outside a git project. A clean semantic check then runs pinned actionlint with `-config-file config/kit/actionlint.yaml` (Roxabi/roxabi-boilerplate-cf#325). A step-level `if` is not a claim that the step runs. No push of `deploy/<branch>`; `SOURCE_BRANCH=staging` when the product has `deploy/staging` (either staging model). Kit `validate:full` runs it as `deploy-gate:check` in the required `ci` job, and that run is the enforcing one (Roxabi/roxabi-boilerplate-cf#317, Roxabi/roxabi-boilerplate-cf#325, Roxabi/roxabi-boilerplate-cf#331). This union is what the job enforces only once the revision that contains it has itself reached `deploy/<branch>`; until that cutover the promoted script is the previous one. |
| How                | fast-forward only; a `deploy/main` that is not an ancestor of `main` is **refused**, never forced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Trust              | the job runs **inside a checkout of `deploy/<branch>`** (already promoted, green by construction): the decision script, `package.json` (Bun version), anything Bun reads from the working directory (`bunfig.toml` — committed, install-time supply-chain policy — and `.env`, none committed) come from there, never from the untested tip. The Product baseline is the blob at the resolved deployed SHA, so a dirty worktree cannot widen or shrink it. Candidate declarations are read with git and never checked out or executed; they can only add requirements for that decision. Until this revision is itself on `deploy/<branch>`, the checkout still runs the previous script, which does not union candidate declarations. Residual: the workflow YAML itself is always the default branch's (GitHub loads `workflow_run` definitions from it), and _Run workflow_ runs the YAML of the chosen ref — both need write access, which can push `deploy/*` anyway                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Token              | the **kit-ci App** (repo-level `CI_APP_ID` / `CI_APP_PRIVATE_KEY`, [ci-app-setup.md](./testing.md#trust-and-setup)), minted with `contents` + `workflows` write after the decision, for the push step only. `GITHUB_TOKEN` cannot move a branch over a workflow-file change. Without the App the gate fails, visibly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Secret scan        | the push scan covers only its own diff, so the gate also requires every scanned commit in `deploy/<branch>..candidate` to have a green Secret scan: a key pushed in P1 blocks P2 and later even when their own scans are green. Scans are never cancelled (one concurrency group per SHA)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The [showcase scripts](#3-connect-workers-builds-api--kit-head-only) pin Bun; deploy and web
check the branch. API deploy tags verified `HEAD` and requires a clean local checkout.
[Deploy verify](#deploy-verify) checks configured Workers against the promoted SHA and alerts.

Products inherit the gate unchanged: `main` → `deploy/main`, `staging` → `deploy/staging`.
It does not protect existing deployments until cutover.

Push promotion and PR merge admission are separate: merge-on-green requires current-head Product
evidence and the base/head declaration union ([contract](product-consumer-contract.md)).
Before deleting a retired workflow, promote its undeclaration onto each required deploy branch.
`--check` uses local snapshots, not a fetch. Neither gate provides branch protection or proves wiring.

### Merge-on-green consumer rollout and unreadable recovery

Treat a change to inherited `merge-on-green` admission or concurrency as a five-stage operator cutover, not as a normal pull.

An active App-only `main` ruleset blocks the manual landing in stage 3. Before the pause, plan the operator-approved [bounded disable and restore procedure](./testing.md#manual-landing-with-an-app-only-ruleset); retain the all-label freeze and old-job drain. Restore and verify the ruleset after stage 4 and before resuming admissions in stage 5. The disabled window exposes writer bypass.

1. **Prepare.** Inspect the consumer's **actual old** workflow revision: its jobs, event/ref set and authorization-label writers. Do not assume Kit HEAD filters or equate merge candidates with event sources; an older revision can react to **any** label from any actor, including drafts or forks. For every existing supported base — `main`, and `staging` only when present — prepare an unlabelled inheritance PR with normal current-head independent review and green quality CI, and record its eventual landing as `L_base`. A PR is pre-cutover for a base when its current merge ref may predate that base's `L_base`, including a PR opened between the `main` and `staging` landings. This does not authorize a deployment.
2. **Pause.** Freeze **all** human or tooling label additions, not only authorization labels, on pre-cutover PRs in the actual old event-source set until their current merge ref is observed to include `L_base`. Disable the existing gate:

   ```bash
   gh workflow disable merge-on-green.yml --repo OWNER/REPO
   ```

   This also disables its `reviewed` push/reopen revoker; it does not cancel existing jobs, roll back writes, or stop the separate Dependabot label lifecycle. Keep `dependabot-automerge.yml` enabled, but handle its in-flight writers in stage 4.
3. **Drain and land.** Account for, then drain or cancel **every** old Merge on Green job, including revocation-only jobs and every old concurrency group. Manually land only the approved, green, unchanged inheritance heads into **all** existing supported bases; a changed head requires new normal review and CI. Do not land inheritance through the old automatic path. Repeat the terminal sweep after those landings.
4. **Finite reset before enable.** While still paused, remove `reviewed` from **all** remaining open PRs. Account for old Dependabot label-evaluation runs still in flight: finish them, or cancel them and remove that PR's `deps-automerge`, so no pre-cutover writer undoes the reset. The separate normal deps revoker stays enabled. For remaining `deps-automerge`, inspect relevant actual old-workflow event sources (known case: open same-repository conflict-free PRs targeting `main`/`staging`, drafts included because a draft label can full-scan other candidates): `L_base` must be an ancestor of the current `refs/pull/<N>/merge`. If it is not current or verifiable, remove **that PR's** authorization label; do not wait for every PR ref to refresh. Other-base, fork or conflicting PRs do not block when the actual old trigger excludes them. Do not require universal file-byte equality. Keep the admission freeze through immediate enable.
5. **Resume and readmit.** The finite enable boundary is: every existing supported base landed; every old gate job terminal/accounted; no `reviewed` immediately before enable; no unchecked pending old label writer; and every remaining relevant deps-authorized ref structurally includes `L_base` or its label was removed. Enable, then dispatch a fresh **full** scan on the default branch — no alternate `--ref`:

   ```bash
   gh workflow enable merge-on-green.yml --repo OWNER/REPO
   gh workflow run merge-on-green.yml --repo OWNER/REPO
   ```

   **Never** re-run a gate or Dependabot authorization-label run created before cutover, including a cancelled run: it replays its old SHA, ref, code and group. Obtain a new deps evaluation only through a Dependabot-authored refresh such as `@dependabot rebase` or `@dependabot recreate`; never hand-add `deps-automerge`. A human branch update on a Dependabot PR deliberately withholds automatic eligibility; use normal independent review followed by fresh native or manual admission and an exact-head receipt, or a bot-recreated PR. After enable, human-reviewed heads require that same explicit fresh admission; see [CI App setup](./testing.md#reviewed-head-authorization). Before **any** label addition to a pre-cutover PR in the old trigger set (drafts included), verify `L_base` ancestry in its current merge ref; if it is stale, leave that PR's labels frozen — an ordinary PR needs a normal branch update/recheck, a Dependabot PR needs the bot-authored refresh. This never blocks global enable.

A final red **Merge on Green** run whose failure is `unreadable` is not a transactional rollback or proof that no candidate merged, and it is not necessarily an API-read failure. Inspect the failing stage, each named PR and its status; correct the actual cause — API availability, kit-ci GitHub App permissions or merge conditions, or a bad optional priority PR input (clear or correct it) — then use another fresh default-branch full scan. Do not blindly wait for reads or retry every candidate.

The read/check/merge sequence and the all-label-freeze-to-enable coordination remain process-only and non-atomic. [`pull_request` uses `refs/pull/<N>/merge`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request), but this runbook does not observe branch-ref/event-delivery timing or claim that reading mergeability refreshes a ref. PR-authored workflow/CJS can change inherited behaviour even when `L_base` is an ancestor; that source-authorship residual is judged in normal independent review/manual cutover, not by isolation or byte-equality. Write users can bypass this process; old gate/label-run replays and alternate-ref dispatches are outside recovery. There is no automatic retry or backoff controller.

For Product consumers, local inheritance and a green declaration check are not evidence that Product CI is wired or running in GitHub. Keep that infrastructure status **not proved / not wired** until current repository evidence shows the live workflow and its runs.

### Cutover (once per repository)

Builds stay on `main` until the switch; earlier pushes are not replayed.

1. Land the gate on `main`. Wait for `main`'s CI to go green.
2. **Bootstrap** from a green SHA containing `scripts/kit/promote-deploy.ts`:
   `git push origin <green-sha>:refs/heads/deploy/main`. A never-created branch logs
   `Deploy gate not bootstrapped`; a deleted branch or failed lookup fails the gate
   (see [recovery](#break-glass)). The branch picker requires an existing branch.
   Products declare `config/product/deploy-gate.json` before the bootstrap SHA and repeat
   the bootstrap for `deploy/staging` when applicable.
3. In Workers Builds and Pages, set the production branch to `deploy/main` (§3–4), or
   `deploy/staging` for [staging projects](#4-git--wrangler--cd), with non-production builds off.
4. Product deploy scripts (`apps/<product>-*/scripts/…`) refuse any branch but `deploy/main` / `deploy/staging` before migrate. The kit's scripts only guard the showcase.
5. To verify updated Workers Builds settings, use the next push from the Deploy gate that
   passes the configured [watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/#configure-paths)
   on the deploy branch. Confirm the build starts from that push, not a Deploy Hook or retry.

### Break-glass

When CI is broken and production needs a fix now, push the exact commit by hand: `git push origin <sha>:refs/heads/deploy/main` (fast-forward), and Cloudflare builds it. Then land the fix on `main` with a **merge commit**, never squash or rebase, so that `main` contains `<sha>`. Until then the gate reports `deploy/main … is not an ancestor of main` and does not overwrite the hand push. If `main` can no longer contain it (squashed, reverted), reset the deploy branch to a green `main` commit on purpose: `git push --force-with-lease=deploy/main:<current-deploy-sha> origin <green-main-sha>:refs/heads/deploy/main`. A laptop deploy (`KIT_SHOWCASE_DEPLOY=1 bun run cf:showcase:deploy-api`) needs a local checkout of `deploy/main`. "Only the gate moves `deploy/*`" is a rule backed by review, not by the platform: on GitHub Free, any writer can push that branch.

A deleted `deploy/<branch>` is not this case. The gate goes red (`Deploy branch deleted`) and names who deleted it, when, and the last promoted SHA. Restore that SHA with the same fast-forward push (`git push origin <sha>:refs/heads/deploy/<branch>`), not `--force-with-lease`. Until that push, every later run stays red; it does not fall back to the not-bootstrapped notice.

**Gate decided, push refused** (§ 10, `Repository not found` after a green mint): compute the decision again instead of copying it from the failed run's log. The deploy branch, the runs or a § 5b freeze may have changed since.

1. `gh api repos/<owner>/<repo>/actions/workflows/deploy-gate.yml --jq .state` prints `active`. Anything else means a freeze is under way: stop.
2. In a fresh clone of `deploy/<branch>` (the gate's trusted revision), run `GITHUB_REPOSITORY=<owner>/<repo> SOURCE_BRANCH=<branch> bun scripts/kit/promote-deploy.ts`. It reads the runs with your `gh` login and only decides. Continue only if it prints `promote=<sha>` and `target=deploy/<branch>`.
3. `git push origin <sha>:refs/heads/deploy/<branch>` (fast-forward, no `--force`). The range usually changes workflow files, so the push needs SSH or an HTTPS credential with the `workflow` scope (`gh auth refresh -s workflow`). A refused push (non-fast-forward, fetch first) means the branch moved since step 2: stop. `Everything up-to-date` means it was already promoted. There is nothing to land on `main` afterwards, since the source branch already contains the SHA.

### Success AC (showcase dogfood)

| AC                  | Expect                                                                          |
| ------------------- | ------------------------------------------------------------------------------- |
| Merge to kit `main` | GitHub CI green (process)                                                       |
| Deploy gate         | `deploy/main` matches the SHA pushed by the gate, not necessarily the merge SHA |
| CF Builds           | `KIT_SHOWCASE_DEPLOY=1` · commands §3–4 · **`deploy/main` only**                |
| Live                | `/health` + SPA 200                                                             |

### Product consumer — deploy _your_ product

Use Product Apps, bindings, hosts and Builds. Never enable `KIT_SHOWCASE_DEPLOY=1`
or use `cf:showcase:*`.

#### Production Worker placement

Set production `placement.region` near the D1 primary. For a real read, verify
`served_by_primary` and match `served_by_colo` to the primary, not `cf-placement`.
See [region selection and trace checks](#verify-d1-placement).

---

## 1. Principle — no default account

The kit **never** hardcodes which legal CF account is “the” account for all operators.

1. Fill `config/kit/deploy.cf.local.toml` (`cf_account_id`, zone, hosts)
2. Connect **Builds** on **that** account in the dashboard
3. Configure the Example API `[env.production]` with `CORS_ORIGINS` (`https://app.example.com`),
   `BETTER_AUTH_URL` (`https://api.example.com`) and an onboarded `EMAIL_FROM` (`noreply@example.com`).
   Missing origins or auth URL are rejected outside development/test; `cf` requires a sender.
   Configure a route for the API host. Products use their own `apps/<product>-*/wrangler.toml`.

---

## 2. Bootstrap once (resources + secrets)

Follow the [Worker routing check](#routing-after-a-worker-secret-change) for the secret command below.

```bash
# Account gate
export CLOUDFLARE_ACCOUNT_ID=…   # from deploy.cf.local.toml
# token or global key for bootstrap only
bunx wrangler whoami

cd apps/example-api
bunx wrangler d1 create boilerplate-api    # if not exists — paste id into wrangler [env.production]
bunx wrangler r2 bucket create boilerplate-api
bunx wrangler queues create boilerplate-api-demo   # optional

# Runtime secrets (Worker) — once; not in git
printf '%s' "$(openssl rand -hex 32)" | bunx wrangler secret put BETTER_AUTH_SECRET --env production
```

The first production deploy creates Workflow **`boilerplate-api-flow-run`** from `[[env.production.workflows]]`. It needs **Workers Paid** (Free: 10 ms CPU/step). Workers for Platforms is not supported here.

Configure API and SPA domains for deployment.

Optional **first** laptop deploy (showcase only):

```bash
export KIT_SHOWCASE_DEPLOY=1
# on a local checkout of deploy/main (the CI-gated branch)
bun run cf:showcase:deploy-api
VITE_API_URL=https://api.example.com bun run cf:showcase:build-web &&
  cd apps/example-web && bunx wrangler pages deploy dist --project-name=boilerplate --branch=deploy/main
```

Afterwards: **CF Builds only**.

---

## 3. Connect Workers Builds (API) — kit HEAD only

Dashboard → **Workers & Pages** → Worker **`boilerplate-api`**.

A [dashboard import](https://developers.cloudflare.com/workers/ci-cd/builds/#connect-a-new-worker)
can deploy placeholder versions and build the repository's default branch
([go-silex/unkillable-kit#490](https://github.com/go-silex/unkillable-kit/issues/490)).
Before **Save and Deploy**, set the guarded deploy command; the
[default command](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) does not run Kit guards.
Leave `WORKERS_CI_BRANCH` and `WORKERS_CI_COMMIT_SHA` unset in the project's
[Build variables](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#default-variables) and check this before import.
Before the first gated build of an alerts Worker, check for no routes or custom domains,
disabled [`workers.dev`](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#disabling-workersdev),
and disabled [Version URLs (`preview_urls`)](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/#enable-or-disable-version-urls).

- **Production branch:** `deploy/main` only; disable non-production builds.
- **Root directory:** leave empty (repository root).
- **Commands:** build `bun run cf:showcase:install`; deploy `bun run cf:showcase:deploy-api`.
- **Build variables:** `KIT_SHOWCASE_DEPLOY=1` and `SKIP_DEPENDENCY_INSTALL=1` (§4b).
- **Watch paths** (optional): `apps/example-api/**`, `packages/**`, `scripts/kit/cf-builds/**`, `bun.lock`.

The showcase deploy and web build commands require `KIT_SHOWCASE_DEPLOY=1`; the install command has no such guard.
For a reported `WORKERS_CI_BRANCH`, the [branch guard](../../scripts/kit/cf-builds/require-deploy-branch.ts)
accepts only `deploy/main` after stripping a `refs/heads/` prefix.
The [SHA guard](../../scripts/kit/cf-builds/require-deploy-sha.ts) rejects `WORKERS_CI_COMMIT_SHA`
unless it is a full lowercase SHA matching checkout `HEAD`.
A [Deploy Hook](https://developers.cloudflare.com/workers/ci-cd/builds/deploy-hooks/) builds a branch; the SHA guard refuses a branch name supplied as the SHA.
The guards do not prove promotion. Normal provenance depends on `deploy/main` being the
production branch and only the Deploy gate advancing it ([Cutover](#cutover-once-per-repository);
exception: [Break-glass](#break-glass)).

Leave `BUN_VERSION` unset. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#package-manager-versions)
selects Bun from `package.json#packageManager`; use the same exact pin in the configured
root and repository root if both declare it.

Token: include **D1 Edit** if migrate fails with auth errors.

---

## 4. Connect Pages (SPA) — kit HEAD only

| Setting                      | Value                                                                                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Production branch**        | **`deploy/main`** only (CI-gated — never `main`)                                                                                              |
| **Root directory**           | _(empty)_                                                                                                                                     |
| **Build command**            | `bun run cf:showcase:build-web`                                                                                                               |
| **Build output directory**   | `apps/example-web/dist`                                                                                                                       |
| **Build variables**          | `KIT_SHOWCASE_DEPLOY=1` · `VITE_API_URL=https://api.example.com` · `BUN_VERSION` (packageManager version) · `SKIP_DEPENDENCY_INSTALL=1` (§4b) |
| **Non-production / preview** | prefer **off** for showcase                                                                                                                   |

`VITE_API_URL` is required; replace the example with your API host. Set `BUN_VERSION` to the
pinned version, without `bun@` or `+metadata`. The build installs missing dependencies (§4b).

---

## 4b. Bun and Node versions

Both images can install dependencies before the build command. Set `SKIP_DEPENDENCY_INSTALL=1` on projects whose build command installs, as documented for [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#skip-dependency-install) and [Pages](https://developers.cloudflare.com/pages/configuration/build-image/#skip-dependency-install), so installation follows the in-build check.

| Tool | Declared in the repository                                                                                                                                   | Workers Builds                                                                                | Pages                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Bun  | `package.json#packageManager` (CP-BUN-VERSION)                                                                                                               | Reads the pin (§3). No dashboard change on a Bun bump; existing `BUN_VERSION` can be removed. | Requires `BUN_VERSION` matching the pin (§4). |
| Node | Root `.node-version` (major; the image resolves the minor). Both images also read `.nvmrc`; the Kit ships none, and zero-edit prevents a second declaration. | Leave `NODE_VERSION` unset.                                                                   | Leave `NODE_VERSION` unset.                   |

The showcase checks the build image's Bun against the pin before install, migrate or build.
Products can start their build command at the repository root with:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/cf-builds/require-bun-version.ts
```

Append `&& <existing build>` if needed; an empty command runs no check. The `.sh` path is a shim
until go-silex/unkillable-kit#308. Neither command needs `node_modules`.

The current Kit Node major is 26. Before a Kit Node upgrade reaches a project's deploy branch, ensure its `NODE_VERSION` build variable is unset so the image selects the inherited `.node-version`. Check the Workers Builds and Pages projects separately; repository changes cannot update dashboard variables.

**Pages only:** update `BUN_VERSION` per project just before the Bun bump reaches the branch that feeds its `deploy/<branch>` (`main` for production, `staging` for staging). The Deploy gate promotes the commit once CI is green. Until then, a rebuild of the old commit with the new value fails the Bun check.

| Model ([environments.md](#environments) §4) | Order for Pages projects                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Kit HEAD (`deploy/main` only)               | Set the showcase Pages variable, then push `main`.                                                                  |
| Trunk + staging pin (opted in)              | Set both Pages variables before pushing `main`; the next Deploy gate promotion can advance `staging`.               |
| Trunk + staging pin (manual)                | Set production Pages variables before pushing `main` and staging Pages variables before syncing `staging` manually. |
| Staging-train                               | Set staging Pages variables, then land on `staging`; set production Pages variables, then `/promote` to `main`.     |

A kit Bun bump reaches products through the inherited root `package.json` ([product-consumer-contract.md](./product-consumer-contract.md) § Pulling kit upgrades).

---

## 5. GitHub role

Keep GitHub Actions for `ci.yml` and `secret-scan.yml` checks, merge-on-green, and
`deploy-gate.yml` (moves `deploy/<branch>` only). `staging-pin.yml` moves `staging`
only when opted in. No GitHub auto-deploy, `KIT_SHOWCASE_DEPLOY` on Products, or
Cloudflare token on GitHub.

---

## 5b. Migrate then deploy (not a DB+Worker transaction)

`cf:showcase:deploy-api` runs:

1. `wrangler d1 migrations apply … --remote`
2. `wrangler deploy --env production`

These are **two Cloudflare APIs**. There is **no** cross-product transaction that rolls back the Worker if migrate fails or rolls back D1 if deploy fails.

| Failure                                                               | State                                                                                | What to do                                                                                                                                                    |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migrate fails on the **first** pending file                           | D1 unchanged (the failing file is rolled back as a whole), Worker old                | Fix the migration; retry                                                                                                                                      |
| Migrate fails on the **Nth** pending file                             | files 1…N-1 **applied**, file N rolled back as a whole, N… still pending; Worker old | The old Worker now runs on a partly-new schema (safe only for expand-only files). Fix file N and retry, or restore the recovery point (§ Recover a migration) |
| Migrate OK, deploy fails                                              | D1 **new**, Worker **old**                                                           | Fix deploy; retry (migrations are idempotent once applied)                                                                                                    |
| Both OK, the app breaks, the migration was expand-only, data intact   | Aligned, code wrong                                                                  | Roll the Worker (and Pages) back only — no D1 restore (§ Recover a migration, _Code only_)                                                                    |
| Both OK, data damaged, or a contract (destructive) migration broke it | Aligned, schema or data wrong                                                        | § Recover a migration, _Full_                                                                                                                                 |
| Both OK                                                               | Aligned                                                                              | —                                                                                                                                                             |

The old Worker serves on the new schema for ~12 s if both steps succeed, or until recovery if
deploy fails. For `session_credential_generation`, use the
[fleet cutover](../../packages/auth/README.md#cut-over-to-v0260) to keep authenticated traffic
paused across both steps.

### Expand → deploy → contract (enforced)

| Step         | Release      | Migration                                                                            |
| ------------ | ------------ | ------------------------------------------------------------------------------------ |
| **Expand**   | N            | additive only (`CREATE`, `ADD COLUMN`, new index); code reads and writes both shapes |
| **Deploy**   | N            | ships; no live code reads the old object any more                                    |
| **Contract** | N+1 or later | destructive, marked `-- kit:contract released=<full sha of release N>`               |

`bun run migrations-contract:check` (in `validate:full`, `scripts/kit/check-migrations-contract.ts`) **measures** each migration instead of reading its text. It applies every chain — each D1 `migrations_dir` of every wrangler toml/json/jsonc under `apps/`, nested ones included, found and parsed by `scripts/kit/lib/wrangler-d1.ts` like the CP-KIT-SCHEMA gate — in order to an in-memory SQLite, **each file in one transaction as D1 applies it** (a runtime error anywhere in the file, or a deferred foreign-key violation at commit, fails closed). A file is destructive when something that existed before it is gone or different after it: a table, a view, a column, a column definition (type, `NOT NULL`, default, primary key — a view's columns too), a `UNIQUE` or `PRIMARY KEY` index, or a table's storage (a rebuild or a rename). Objects the file creates and drops itself do not count, so the D1 rebuild recipe (`PRAGMA defer_foreign_keys`, new table, copy, drop, rename) is judged a rebuild. Not seen: a column dropped and re-added identically at the end of its table (same definition, data lost), and data-only changes (`DELETE`, `UPDATE`).

- Unless the migration is already on every baseline ref, `released=` must be a **full 40-hex sha** that does **not** contain it and is an ancestor of **every** `origin/deploy/*` branch (`deploy/main` too on a staging train; see §0). With no deploy refs, the gate checks the available `origin/main` and `origin/staging` refs instead.
  The gate checks Git history, not live service or D1 state. Before applying the destructive migration, verify that release N or a compatible successor is serving in every affected environment and no live code reads the old object.

- With no `origin/deploy/*` and neither `origin/main` nor `origin/staging`, a marked migration still fails closed unless its raw worktree bytes (`git hash-object --no-filters`) are the blob at that path in a commit reachable from `HEAD` whose raw commit header has no `parent` line (Roxabi/roxabi-boilerplate-cf#591). That commit is an initial snapshot of this repository, not a deployed predecessor. A shallow repository does not qualify: shallow commit objects retain their parent headers; revision walking hides those parents, it does not remove them from the object. An active graft file (`info/grafts` or `GIT_GRAFT_FILE`) or any `refs/replace` does not qualify. A non-sha marker, a missing marker, or a resolvable sha that already contains the path still fails. The exception does not prove commits this repository does not contain. Once any baseline ref exists, the previous bullet is unchanged, including when that ref does not contain the file.
- Migrations applied before the gate are pinned with path + sha256 in `config/kit/migrations-contract-grandfathered.txt` (kit app paths only) or `config/product/migrations-contract-grandfathered.txt` (product app paths only); a path in the other owner's register is a config error (Roxabi/roxabi-boilerplate-cf#318). Kit apps are the `apps/<name>/` entries of `protected_prefixes` in `config/kit/zero-edit-zones.json`, not a name pattern: a product app named `example-*` is a product app. An edited pinned file fails. A pin records _already applied_: never pin a new migration to skip its marker.
- A product copy written by `kit-schema-sync` (4-line `-- kit-schema:` header, payload = catalog `kitSha256`, `scripts/kit/lib/kit-schema-payload.ts`) is judged at its kit source, where it is additive, marked or pinned. An edited copy is judged like any product file. In a product (`config/product/inheritance.json`), a kit app's contract keeps its marker requirement but its `released=` was judged against the kit's deploys, not the product's.

### Recovery point (in the build log)

Before `migrations apply`, `api-deploy.ts` lists the pending migrations. When there are any, it records the D1 Time Travel bookmark (`wrangler d1 time-travel info <db> --env production --json`) and prints, before anything is applied:

```text
== D1 recovery point (Roxabi/roxabi-boilerplate-cf#258) — before migrating boilerplate-api (production) ==
bookmark: 00000097-…
pending:  0016_….sql 0017_….sql
runbook:  docs/kit/deploy-cloudflare.md § 5b "Recover a migration"
restore:  (steps 1–3 first; fresh auth export per window if needed; human in a TTY) cd apps/example-api && bunx wrangler d1 time-travel restore boilerplate-api --env production --bookmark=00000097-…
```

Nothing is printed when nothing is pending (only wrangler's stdout table is read; its stderr hints go to the log untouched). If the listing fails or is not recognised, or Time Travel returns no bookmark, the deploy stops **before** migrating. When the migration itself fails, the recovery point is already in the log. Products: copy the pattern into `apps/<product>-*` deploy scripts (the kit script only deploys the showcase).

### Recover a migration (D1 Time Travel)

Run every command from `apps/example-api` with the repository's wrangler (`cd apps/example-api && bunx wrangler …`): `deployments list` and `rollback` need its `wrangler.toml`.

**Freeze first, both paths.** Stop new promotions with `gh workflow disable "Deploy gate"`.
List unfinished runs with `gh run list --workflow "Deploy gate" --json databaseId,status -q '.[] | select(.status != "completed") | .databaseId'`
and cancel each with `gh run cancel <id>`. Let active Workers and Pages builds finish or cancel
them. Record `F=$(git ls-remote origin refs/heads/deploy/main | cut -f1)`. Before each step
below, check that `deploy/main` still equals `F`; if it moved, stop and freeze again.

**Triage.** Choose _Code only_ if the schema and data are intact and compatible with the
previous Worker. Check added indexes, `UNIQUE` constraints, triggers and data changes: the
contract gate does not prove compatibility. Otherwise choose _Full_; it discards all D1
writes after the bookmark.

_Code only_ — for v0.26.0 to v0.25.0, follow the
[auth rollback sequence](../../packages/auth/README.md#roll-back-to-v0250) first: pause, drain
and end sessions before switching, and run the command below only at its **Switch and verify**
step. To switch versions,
run `bunx wrangler rollback <version-id> --env production`. Get the previous UUID from the
build log, dashboard or `bunx wrangler deployments list --env production` (last 10
deployments, `Version(s)` line). Roll back Pages from the dashboard if it changed.
Revert code on `main` but keep applied migration files: D1 journals their names. Unfreeze
as in step 6.

_Full_:

1. **Freeze** — as above. For Better Auth, pause and drain. If D1 has User generations,
   [prepare the auth recovery window](../../packages/auth/README.md#reconcile-authentication-after-a-d1-restore).
2. **Bookmark** — the earliest build-log `bookmark:` whose `pending:` line lists the first bad file (a release can migrate across several builds, e.g. a retry after an Nth-file failure). Without a log: `bunx wrangler d1 time-travel info boilerplate-api --env production --timestamp=<RFC 3339 time before the first migrating build> --json`.
3. **Roll back the Workers first**, and Pages if changed, to the versions for the restored
   schema. Find the version IDs as in _Code only_. Keep Better Auth traffic paused.
4. **Restore D1** — complete steps 1–3 first, including the User generation export where required.
   Check the bookmark and `--env`, then run `bunx wrangler d1 time-travel restore boilerplate-api --env production --bookmark=<bookmark>`
   as a human in a TTY. Wrangler skips confirmation without a TTY. Save the printed undo bookmark.
5. **Check the remote journal** — `bunx wrangler d1 execute boilerplate-api --remote --env production --command "SELECT name FROM d1_migrations ORDER BY id"` must not list the restored-away files.
   For Better Auth with User generations, [reconcile them](../../packages/auth/README.md#reconcile-authentication-after-a-d1-restore)
   before authenticated smoke checks ([§7](#7-smoke)) or reopening. Verify every serving version first.
6. **Unfreeze** — land the revert (here the migration files go too: the restore un-applied them) or the fix on `main` as commit `R`, and wait until `R`'s CI and Secret scan are green. Then `gh workflow enable "Deploy gate"`, `gh workflow run "Deploy gate" -f branch=main`, and check that `deploy/main` is now `R` or a newer green commit on top of it (`git merge-base --is-ancestor R $(git ls-remote origin refs/heads/deploy/main | cut -f1)`). Anything else: freeze again.

**What is lost:** every write to the database after the bookmark, in **all** tables, not only the migrated ones. Other stores are **not** restored: R2 objects, queue messages, Workflows instances and sent emails that refer to dropped rows stay, and restored `AUTOINCREMENT` / rowid values can be reused for new rows — reconcile them. **Window:** Workers Paid 30 days, Free 7 days; at most 10 restores per 10 minutes per database (Cloudflare D1 limits). Time Travel restores the whole database; it cannot restore one table.

Also: watch the CF build logs.

---

## 5c. Public signup + rate limits

Public email sign-up is **opt-in** (`ALLOW_PUBLIC_SIGNUP=true`):

| Layer         | Off (default)                             | On                                      |
| ------------- | ----------------------------------------- | --------------------------------------- |
| Better Auth   | `disableSignUp: true`                     | `POST /api/auth/sign-up/email` accepted |
| `GET /health` | `allowPublicSignup: false`                | `true`                                  |
| SPA           | no CTA · `/sign-up` redirects to `/login` | `/sign-up` + link from `/login`         |

The Example App leaves `ALLOW_PUBLIC_SIGNUP` unset in every environment. Products opt in only if needed.

The showcase API mounts Better Auth per the [Better Auth mount contract](./product-consumer-contract.md#better-auth-mount) (`apps/example-api/src/routes/auth.ts`): a **D1 fixed-window rate limit**, kit constants, on every request but the two session reads. Buckets and residual risks: [`auth-abuse-response.md`](../../packages/auth/README.md#abuse-response--residual-risks). Enough for dogfood; not a full WAF.

**Edge (no product code)** — the operator's configured zone in the CF dashboard:

| Control                                           | Where                    | Needs app code?   |
| ------------------------------------------------- | ------------------------ | ----------------- |
| Security level / Browser Integrity Check          | Zone → Security          | No                |
| Bot Fight Mode / Super Bot Fight (plan-dependent) | Zone → Security → Bots   | No                |
| WAF custom rate limit (e.g. `/api/auth/*`)        | Zone → Security → WAF    | No                |
| Turnstile / interactive captcha                   | needs widget in login UI | **Yes** (product) |

Captcha is optional; consider zone bot/WAF controls.

---

## 6. Env matrix

| Env                   | Worker `ENVIRONMENT` | Email              |
| --------------------- | -------------------- | ------------------ |
| production (showcase) | `production`         | `cf` — never `log` |

---

## 7. Smoke

| Check                                | Expect                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------- |
| `GET https://api.example.com/health` | 200 + `environment":"production"`                                      |
| `GET https://app.example.com/`       | 200 SPA                                                                |
| CF dashboard → Deployments           | New version after `deploy/main` moves (Deploy gate run after CI green) |
| `git ls-remote origin deploy/main`   | = the SHA pushed in the latest successful promotion for `main`         |

---

## 8. Kit showcase hosts

No public showcase is currently deployed. These are placeholders, not live hosts:

| Role | Example host              |
| ---- | ------------------------- |
| Web  | `https://app.example.com` |
| API  | `https://api.example.com` |

Health path: **`/health`**.

---

## 9. Checklist

- [ ] Resources D1/R2/queue + Worker secrets
- [ ] `[env.production]` in `apps/example-api/wrangler.toml`
- [ ] Workers Builds connected on **`boilerplate-api`** (commands §3)
- [ ] Pages build connected on **`boilerplate`** (commands §4)
- [ ] Custom domains OK
- [ ] Production branch = `deploy/main` on **both** Workers Builds and Pages (§3–4)
- [ ] `deploy/main` bootstrapped at a green SHA; kit-ci App vars set (§ Cutover)
- [ ] Push to `main` → CI green → Deploy gate moves `deploy/main` → CF builds green
- [ ] Smoke §7
- [ ] GH deploy disarmed / removed

---

## 10. Failure modes

| Symptom                                                                                                                              | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CF build: `bun: command not found`                                                                                                   | install script not run / PATH                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| CF build: workspace package missing                                                                                                  | install not from monorepo root                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Deploy name mismatch                                                                                                                 | Dashboard Worker name ≠ wrangler `--env production` name                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SPA calls wrong API                                                                                                                  | `VITE_API_URL` build var missing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Schema errors after deploy                                                                                                           | migrate failed or half-deploy — see §5b                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `refusing deploy — KIT_SHOWCASE_DEPLOY`                                                                                              | Build var not set to `1` (or product wrongly using showcase scripts)                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `refusing deploy — branch is …`                                                                                                      | CF building a branch other than `deploy/main` (production branch still `main`, or non-prod Builds on); set §3–4                                                                                                                                                                                                                                                                                                                                                                                                            |
| No deploy after a merge                                                                                                              | Deploy gate log: `not green (ci.yml=… secret-scan.yml=…)` (red or not finished — the next completed run, or `gh workflow run "Deploy gate" -f branch=<source>`, re-evaluates) or `not an ancestor` (hand push — see Break-glass)                                                                                                                                                                                                                                                                                           |
| notice `Deploy gate not bootstrapped`                                                                                                | `deploy/<branch>` missing (HTTP 404) and the activity log has no `branch_deletion` — never bootstrapped, expected before the cutover, § Cutover step 2. Nothing is promoted                                                                                                                                                                                                                                                                                                                                                |
| `Deploy branch deleted`                                                                                                              | HTTP 404 and a `branch_deletion` — the branch existed and was deleted. The annotation names who, when, the last promoted SHA and the fast-forward restore (`git push origin <sha>:refs/heads/deploy/<branch>`). Red; never the notice. § Cutover step 2                                                                                                                                                                                                                                                                    |
| `Deploy gate cannot read the activity of deploy/<branch>`                                                                            | the 404's activity lookup failed (non-zero `gh`, unparseable body) — re-run; never treated as not bootstrapped                                                                                                                                                                                                                                                                                                                                                                                                             |
| `Deploy gate cannot read deploy/<branch>`                                                                                            | the branch lookup failed otherwise (auth, 5xx) — re-run; never treated as not bootstrapped                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `spans N pushes (> 200)`                                                                                                             | the deploy branch is too far behind to read every push's Secret scan — promote by hand, § Break-glass                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Deploy gate missing on deploy/<branch>`                                                                                             | bootstrapped at a commit older than the gate — re-bootstrap at a green commit that contains it                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runs as '…', not 'Product CI'`                                                                                                      | a declared product workflow has another `name:` — rename it, or it would never trigger the gate                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `kit-ci App not configured` / token mint fails                                                                                       | repo-level `CI_APP_ID` / `CI_APP_PRIVATE_KEY` missing, or the App lacks `contents`/`workflows` write ([ci-app-setup.md](./testing.md#trust-and-setup))                                                                                                                                                                                                                                                                                                                                                                     |
| `Fast-forward the deploy branch` fails with `Repository not found` after a green mint, and the post-job cleanup logs `Token revoked` | A green mint proves the installation covers the repo with `contents`/`workflows` write; never widen the App installation for this. A green status page does not rule out an incident. Re-run with `gh workflow run "Deploy gate" -f branch=<source>` (it runs the default branch's YAML) after ~30 min, and again later while red. Until a push succeeds, that deploy environment stays on the old SHA; the next run checks only the 50 newest candidates: when it cannot wait, § Break-glass (gate decided, push refused) |
| `deploy/main` behind `main`                                                                                                          | Expected while CI runs on the newer SHA; only green SHAs move it                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## See also

- Operator account SSoT (outside kit)
- [`email-cf-runbook.md`](#email)
- [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/)

## Environments

**SSoT** for how **product consumers** map **git branches** → **Wrangler named envs** → **Cloudflare resources**. Kit HEAD is trunk/`main` only.

| Related                                                                    | Role                                                                             |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| This page                                                                  | Protocol — planes, isolation, git × CF, anti-patterns                            |
| [`deploy-cloudflare.md`](./deploy-cloudflare.md)                           | Kit **showcase** CD (Workers Builds / Pages from the CI-gated **`deploy/main`**) |
| [`email-cf-runbook.md`](#email)                                            | Email Sending (`cf` / allowlist)                                                 |
| [`product-consumer-contract.md`](./product-consumer-contract.md)           | Product wrangler lives only under `apps/<product>-*`                             |
| [ADR-0002](./architecture/adr/0002-session-hmac-interim-vs-better-auth.md) | Browser session = Better Auth cookies                                            |
| [ADR-0004](./architecture/adr/0004-email-transport-cf-default.md)          | Transport by environment                                                         |

**Status**

- This page is normative.
- Example API: top-level is **local**; `[env.production]` is showcase; no `[env.staging]`.
  Example Web: top-level is showcase Pages.
- Kit Git is **`main` only**. Do not create `staging` in the Kit.
- Kit API deploy uses `--env production` on CI-gated `deploy/main` only; it refuses
  `staging` and `deploy/staging` before D1 migrations.
- Product `apps/<product>-*` owns `[env.staging]` and `[env.production]` (new files,
  zero-edit). For PR targets and CD, see [§4](#4-git--wrangler--cd) and the
  Product's deployment contract.

Provisioning kit example staging is **B4**. Products do not wait — they add `[env.staging]` in **product** wrangler and **product** CD.

---

### 1. Three planes

| Plane          | `ENVIRONMENT`                       | Wrangler                   | Where it runs                              |
| -------------- | ----------------------------------- | -------------------------- | ------------------------------------------ |
| **local**      | `development` (or `test` in Vitest) | **top-level** (no `--env`) | `wrangler dev` · `.dev.vars` · local D1/R2 |
| **staging**    | `staging`                           | `--env staging`            | Named Worker + **own** D1/R2/secrets/hosts |
| **production** | `production`                        | `--env production`         | Named Worker + **own** D1/R2/secrets/hosts |

Which **git branch** triggers which `--env` is §4 (two models). Do not infer `--env` from the branch name — CD must pass `--env` explicitly.

`ENVIRONMENT` is the runtime switch (`useSecureCookie`, placeholder secrets, CORS fail-closed, email allowlist). It must match the Wrangler env: `[env.staging].vars.ENVIRONMENT = "staging"`.

Never ship `ENVIRONMENT=development` or `EMAIL_TRANSPORT=log` to a Cloudflare Worker.

---

### 2. Isolation (non-negotiable)

Staging is a **second Worker**, not a preview of production.

| Resource                   | Rule                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Worker `name`              | Distinct (`<api>` vs `<api>-staging`)                                                                                                    |
| D1                         | Distinct `database_id` — migrate each env                                                                                                |
| R2                         | Distinct `bucket_name`                                                                                                                   |
| Secrets                    | Distinct `BETTER_AUTH_SECRET` per Worker; [check routing after each change](#routing-after-a-worker-secret-change).                      |
| Public hosts               | Distinct custom domains on the **same registrable zone** as the SPA                                                                      |
| Queues / Workflows / crons | Distinct names; staging **`crons = []`** unless a dry-run is explicit                                                                    |
| Email                      | Staging: `cf` or `resend` + `EMAIL_ALLOW_DOMAINS` + `[TEST STAGING]` ([ADR-0004](./architecture/adr/0004-email-transport-cf-default.md)) |

Same binding **names** in code (`env.DB`, `env.BUCKET`). Different Cloudflare objects behind them.

```text
[env.staging]                 [env.production]
Worker  foo-api-staging       Worker  foo-api
D1      foo-api-staging       D1      foo-api
R2      foo-api-staging       R2      foo-api
host    staging.api.example   host    api.example
```

Sharing production D1/R2 with staging **is** a prod incident. Do **not** copy `[env.production]` UUIDs into `[env.staging]`.

---

### 3. Hosts, cookies, CORS

Better Auth sessions are **host-only cookies** (`HttpOnly` · `Secure` on staging/prod · `SameSite=Lax`).

| Do                                                                            | Do not                                                                 |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Custom domains on one registrable zone                                        | `*.workers.dev` / `*.pages.dev` as the session pair                    |
| `workers_dev = false` and `preview_urls = false` on **product** deployed envs | Gradual versions of the **prod** Worker as “staging”                   |
| `BETTER_AUTH_URL` = public API origin of **that** env                         | Reuse prod `BETTER_AUTH_URL` on staging                                |
| `CORS_ORIGINS` = explicit SPA origin(s) of **that** env                       | Add the staging SPA origin to **production** CORS to “make login work” |

Kit showcase `[env.production]` does **not** yet set `workers_dev = false` (dogfood leftover). Products must set the flags; do not copy that omission.

SPA `VITE_API_URL` is baked at **build** time; the Pages build `cf:showcase:build-web`
requires it. Set it to that environment's `BETTER_AUTH_URL`. Using the production API on
a staging host with `credentials: include` writes **production** if CORS is opened.

---

### 4. Git × Wrangler × CD

- **Staging-train:** PRs land on `staging`, then `/promote` to `main`.
- **Trunk + staging pin:** PRs land on `main`; optional `staging` pins `deploy/main`.

CD builds `deploy/staging` and `deploy/main`, never `staging` or `main` directly. After
[cutover](./deploy-cloudflare.md#cutover-once-per-repository), the inherited Deploy gate
fast-forwards to the newest first-parent descendant with green CI, Secret scan and
required Product workflows (`config/product/deploy-gate.json`), and no red scan in range.

Products default to **trunk + staging pin**. Kit HEAD has neither `staging` nor opt-in;
the showcase uses `deploy/main` only until B4.

#### Staging pin (opt-in)

On `main`, add Product-owned `config/product/staging-pin.json` with `{"enabled": true}`
(go-silex/unkillable-kit#281) and set `HEAD_AUTH_BOT_USER_ID` to the CI App bot's numeric
user ID. Only that bot's `deploy/main` pushes qualify before checkout; break-glass
pushes and deletions do not propagate.

No declaration skips; invalid config or missing `staging` fails. Create `staging` from
an admitted commit before opting in. Staging-trains must not opt in.

1. `staging` contains `deploy/main`: no-op.
2. `staging` is its ancestor: fast-forward.
3. Diverged, with the same merged tree as `deploy/main`: push a merge with `staging` first.
4. Conflict or a different tree: no push or PR. Admit intended changes on `main` or
   reconcile `staging` manually without rewriting history.

The pin checks `deploy/main` before minting and in the pre-push hook. A superseded
source writes nothing; an eligible promotion starts its own run. A plain push
refuses a changed or deleted `staging` tip; normal checks still gate `deploy/staging`.
Git cannot tie the two refs atomically: in the brief window between the hook check
and the server update, the pin can still push an already-admitted commit.

Re-run the latest **Staging pin** for the current promotion, if any, or wait for the next
promotion. Re-running an old run can evict a newer pending run.

GitHub loads the pushed YAML: these checks prevent accidental propagation, not a
malicious writer.

#### Builds (product) — two projects, never one Worker’s “non-production”

Do not use the defaults: `npx wrangler deploy` omits `--env`; the non-production default,
`npx wrangler versions upload`, previews the same Worker with the same D1/R2.

Turn non-production builds **off** on every project:

- `<api>-staging`: `deploy/staging`, `wrangler deploy --env staging`.
- `<api>`: `deploy/main`, `wrangler deploy --env production`.
- SPA (Pages or Worker): staging on `deploy/staging`, production on `deploy/main`;
  each uses its own `BETTER_AUTH_URL` as `VITE_API_URL`.

Product deploy scripts refuse other branches before migration or deploy.
Never copy `scripts/kit/cf-builds/*` to `staging`; they cannot deploy staging.

Builds start on push. Lefthook and merge-on-green are process, not CD gates.

Migrate and deploy are separate Cloudflare API calls: the running Worker sees the new schema
first. Remove schema only in the contract step of expand → deploy → contract, marked
`-- kit:contract released=<full sha of the deployed release>` and enforced by
`migrations-contract:check` ([deploy runbook](./deploy-cloudflare.md) §5b).

---

### 5. Wrangler layout (fill-in — different ids)

```toml
# Top-level = local `wrangler dev` only. Never CF-deploy this block.
name = "<api>-local"
# [[d1_databases]] / [[r2_buckets]] / [vars] → local ids only

[env.staging]
name = "<api>-staging"
workers_dev = false
preview_urls = false
[env.staging.vars]
ENVIRONMENT = "staging"
BETTER_AUTH_URL = "https://staging.api.example.com"
CORS_ORIGINS = "https://staging.app.example.com"
[[env.staging.routes]]
pattern = "staging.api.example.com"
custom_domain = true
[[env.staging.d1_databases]]
binding = "DB"
database_name = "<api>-staging"
database_id = "REPLACE_STAGING_D1"   # ≠ production id
migrations_dir = "migrations"
[[env.staging.r2_buckets]]
binding = "BUCKET"
bucket_name = "<api>-staging"
[env.staging.triggers]
crons = []

[env.production]
name = "<api>"
workers_dev = false
preview_urls = false
[env.production.vars]
ENVIRONMENT = "production"
BETTER_AUTH_URL = "https://api.example.com"
CORS_ORIGINS = "https://app.example.com"
[[env.production.d1_databases]]
binding = "DB"
database_name = "<api>"
database_id = "REPLACE_PROD_D1"      # ≠ staging id
migrations_dir = "migrations"
```

`REPLACE_*` ids come from `wrangler d1 create` **per plane**. Staging id == production id is a failed review.

Add a distinct production route and R2 binding before deploying. Follow the secret check in §2.

```bash
bunx wrangler deploy --env staging      # never omit --env for cloud
bunx wrangler deploy --env production
bunx wrangler d1 migrations apply <staging-db-name> --remote --env staging
bunx wrangler secret put BETTER_AUTH_SECRET --env staging
```

---

### 6. Product (`apps/<product>-*`)

Zero-edit: **do not** patch `apps/example-*/wrangler.toml` or `scripts/kit/cf-builds/*`.

1. New `apps/<product>-api/wrangler.toml` with **both** envs (ids from step 2).
2. `wrangler d1 create <product>-api-staging` · `wrangler r2 bucket create <product>-api-staging` (+ production pair).
3. Custom domains on the product zone. Same registrable name for API + SPA **per plane**.
4. **Two** API Workers + **two** SPA projects (or one [Worker site](#one-worker-site)), Builds table in §4. **Never** `KIT_SHOWCASE_DEPLOY=1`.
5. Separate staging SPA: `VITE_API_URL` = its `BETTER_AUTH_URL`.
6. Seed staging with a staging recipe — not a production dump.
7. Account / zone: `config/kit/deploy.cf.local.toml` (gitignored).

Playbook: [`start-product.md`](./product-consumer-contract.md#start-a-product) · contract: [`product-consumer-contract.md`](./product-consumer-contract.md).

---

### 7. Kit showcase (dogfood)

Hosts, Worker names, and CF Builds commands: [`deploy-cloudflare.md`](./deploy-cloudflare.md) only.

Kit examples have no staging D1/R2. Do not deploy either example with `--env staging`. For Product staging, see §6.

Provisioning example staging (B4) requires named staging D1/R2, a second Worker project, and `ENVIRONMENT=staging`, never `development`. The Kit merge process requires secret scan and CI green and fresh native or manual admission with an exact-head receipt before merge-on-green; see [CI App setup](./testing.md#reviewed-head-authorization). On GitHub Free private repositories, write access can bypass that process.

---

### 8. Anti-patterns

| Instead                                                        | Use                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| Preview URL / `*.workers.dev` as the SPA↔API pair              | Custom domains, `workers_dev = false`                |
| Versions / `versions upload` of the **prod** Worker as staging | Second Worker project + `[env.staging]` + own D1/R2  |
| Copy `scripts/kit/cf-builds/*` onto git `staging`              | Product deploy command with explicit `--env staging` |
| Copy `[env.production]` UUIDs into `[env.staging]`             | `wrangler d1 create` / `r2 bucket create` per plane  |
| Default `VITE_API_URL` to prod on a staging SPA                | Required build var = staging `BETTER_AUTH_URL`       |
| Open **prod** `CORS_ORIGINS` for the staging SPA               | Staging CORS on the staging Worker only              |
| `ENVIRONMENT=development` on CF                                | Real `BETTER_AUTH_SECRET` (≥32, non-placeholder)     |
| `wrangler deploy` with no `--env`                              | `--env staging` or `--env production`                |
| Enable public signup without Product policy                    | Product default: unset / false                       |

---

### 9. Smoke (staging)

1. Worker `name` contains `-staging` · D1 `database_name` contains `-staging` · ids ≠ production
2. `GET {BETTER_AUTH_URL}/health` → 200 · `ENVIRONMENT` is `staging`
3. SPA `VITE_API_URL` (from the built JS) equals that `BETTER_AUTH_URL`
4. Login from the **staging** SPA origin only — cookie `Secure` + `HttpOnly` · **not** sent to prod API
5. Hard-refresh a deep SPA link
6. Staging email (if on) → allowlisted + `[TEST STAGING]`
7. Staging cron did **not** fire against production D1/R2 (`crons = []` unless dry-run)

## Deploy verify

The Deploy gate moves `deploy/<branch>`; Cloudflare Workers Builds then builds and deploys that
commit with no signal back to GitHub. A failed or stuck build leaves the previous version live while
the gate run stays green. Deploy verify (`.github/workflows/deploy-verify.yml`,
go-silex/unkillable-kit#215) checks from outside that every listed Worker serves the promoted commit
and posts a Slack alert when one does not by the deadline. It is opt-in, per Product and per
source branch. The rest of the CD chain is in [deploy-cloudflare.md](./deploy-cloudflare.md).

### Contract

A verified Worker meets four conditions.

1. **Version tag.** Its deploy runs `wrangler deploy --tag <sha>`, where `<sha>` is the full commit
   SHA its Workers Build deploys, printed by `scripts/kit/cf-builds/require-deploy-sha.ts`.
2. **Binding.** Each Wrangler environment it deploys declares the `version_metadata` binding
   `CF_VERSION_METADATA`: `[version_metadata]` for the top-level environment and
   `[env.<name>.version_metadata]` for each named one. A binding is not inherited: repeat it in
   every deployed Wrangler environment.
3. **Health field.** Each health URL listed for it answers a 2xx JSON object whose top-level
   `versionTag` field is `CF_VERSION_METADATA.tag`, or `null` without that binding or tag.
4. **Uncached.** No cache answers for a listed URL: the response sends `Cache-Control: no-store`
   and no Cloudflare cache rule covers it. A cached answer could report a version that no longer
   serves.

The Example API is the reference: `apps/example-api/wrangler.toml` declares the binding,
`apps/example-api/src/routes/health.ts` returns the field with `Cache-Control: no-store` and
`scripts/kit/cf-builds/api-deploy.ts` tags the version.

This public version check is distinct from [private Worker liveness](../../apps/starter-api/README.md#private-liveness):
the named `Health` entrypoint has no `versionTag` and does not replace a listed public URL or
change Deploy verify's contract.

#### Branch guard

A Product production deploy or build script, built from `deploy/main`, refuses any other branch
before migrate, deploy or build. The guard reads `WORKERS_CI_BRANCH`, then `CF_PAGES_BRANCH`, then
the checkout branch, and strips a `refs/heads/` prefix. `$ROOT` is the absolute repository root: a
dashboard deploy command does not fix the working directory. `|| exit` stops a script that runs
without `set -e`:

```bash
bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" "$ROOT/scripts/kit/cf-builds/require-deploy-branch.ts" deploy || exit
```

A build script passes `build` instead of `deploy`. The guard admits only `deploy/main`: a staging
script keeps its own `deploy/staging` check. The sourced `require-deploy-branch.sh`
(`require_deploy_branch "$ROOT" deploy`) remains a shim until go-silex/unkillable-kit#308. Neither
form needs `node_modules`.

#### Version tag

`require-deploy-sha.ts` prints the SHA to tag and logs `cf-builds: version tag <sha>` to stderr.
It refuses, before migrate or deploy, whenever the tag could name other code:

- in Workers Builds (`WORKERS_CI` set), `WORKERS_CI_COMMIT_SHA` must be 40 lowercase hex
  characters equal to the checkout `HEAD`;
- elsewhere, a break-glass laptop deploy, the tag is `HEAD`, `WORKERS_CI_COMMIT_SHA` must equal it
  when set, and the worktree must be clean, untracked files included whatever
  `status.showUntrackedFiles` says;
- a directory that is not a git checkout with a `HEAD` commit is refused.

Ignored files, such as `.wrangler/` or build output, are not checked: deploy break-glass from a
fresh checkout of `deploy/<branch>`.

Call it as its own assignment under `set -e`. Inside the wrangler arguments, a refusal would go
unnoticed:

```bash
sha="$(bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/cf-builds/require-deploy-sha.ts)"
bunx wrangler deploy --env production --tag "$sha"
```

The existing `bash scripts/kit/cf-builds/require-deploy-sha.sh` command remains a shim until
go-silex/unkillable-kit#308. Neither form needs `node_modules`. Use the Kit's pinned Bun; both
forms refuse Bun older than 1.3.3 because it can load `.env` despite `--no-env-file`.

#### Routing after a Worker secret change

Use this check before the next runbook step after **each** Worker secret change. On an existing
Worker, [`wrangler secret put`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#secret-put)
and [`wrangler secret delete`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#secret-delete)
each create a version and deploy it immediately. Treat `wrangler secret bulk`, dashboard **Deploy**
and `wrangler deploy --secrets-file` as deployments too; see [Cloudflare's secret management guide](https://developers.cloudflare.com/workers/configuration/secrets/).

1. Record the account, exact resolved Worker name, current deployment and serving IDs. Identify how
   to check every live ingress without caching. Freeze other uploads and deployments to that Worker
   until verification is complete.
2. Record the version ID created by the secret change. If the command does not print it, use the
   Worker's version and deployment history to identify the new ID for that operation. If it is
   ambiguous, stop. Check that [`wrangler deployments status`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#deployments-status)
   lists only the expected version ID at 100%, with [no second ID even at 0%](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/#versions-in-the-deployment).
   Use the same account and pass the exact resolved Worker name to status with `--name`;
   do not assume the secret command and status resolve names the same way.
3. Check every affected live ingress. Match the ID observed on an uncached request to the deployed
   ID, using [version metadata](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)
   or the request's [Worker version telemetry](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/#observability).
   During a pause, use only approved check paths. Do not use a fixed-version URL or a version
   override. A commit tag alone, including a green Deploy verify run, cannot distinguish versions
   of the same build. Stop if the IDs do not match or routing cannot be verified.

For a first bootstrap with no live routes, confirm the new deployment and verify the route
inventory: no custom domain, Worker route, default URL, Preview, or
[Version URL](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)
may serve the bootstrap Worker. An unhealthy URL does not prove that the route is disabled.
Verify the exact first App version on all intended live ingresses before using it.

[`wrangler versions secret put`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#versions-secret-put),
`versions secret delete`, `versions secret bulk` and `versions upload --secrets-file` stage a version
without deploying it. For `versions secret`, confirm that the latest uploaded version is the
intended base before the edit and hold other uploads until verification finishes. Record the
staged ID. Before proceeding, confirm the live deployment IDs and traffic shares are unchanged
and check an uncached request at every affected ingress against that unchanged set of IDs. Stop if
you cannot verify it. Use [`wrangler versions deploy`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#versions-deploy)
with that staged ID and complete the post-deploy check above before moving on.

### Configuration

`config/product/deploy-verify.json` is Product-owned. The workflow reads the regular JSON file
at the exact commit resolved for `deploy/<branch>`, so a change applies once that branch is
promoted. A verification of `main` and one of `staging` can read different configs.

```json
{
  "timeoutMinutes": 20,
  "targets": {
    "main": ["https://api.example.com/health"],
    "staging": ["https://api.staging.example.com/health"]
  }
}
```

- `targets` is required and names at least one source branch, `main` or `staging`.
- Each named branch lists 1 to 10 distinct health URLs.
- A URL uses `https`; its parsed host contains a dot and is not an IP address. This syntax check
  does not validate DNS labels or resolution. Credentials, fragments, whitespace and control
  characters are refused, and the URL is at most 2048 characters long.
- `timeoutMinutes` is optional: an integer from 1 to 60, 20 by default.
- Any other key, and any other problem, refuses the run with every finding listed.
- A branch absent from `targets` gets a notice and is not verified.

If the workflow confirms the file is absent, it posts a notice without installing Bun or
starting the verifier. A failed read is not proof of absence. An unreadable or invalid file
fails verification without falling back to the workflow checkout. Keep config changes
compatible while the branches are on different Kit revisions: a newly installed verifier must
still accept both promoted configs, and an older verifier must accept configs promoted before
the verifier is upgraded.

### When it runs

- **After each Deploy gate run that evaluated a branch.** A gate run triggered by `workflow_run`
  always runs on the default branch, so it does not say which source branch it evaluated. Every
  gate run of which one job ran checks the existing branches among `deploy/main` and `deploy/staging`;
  a branch already served passes on the first round. The workflow reads the jobs of the gate run
  attempt that triggered it: a non-empty list of skipped jobs, such as for an unsuccessful CI
  completion, verifies nothing. An empty list, a read error or a read past 60 seconds still checks
  for existing branches.
  This YAML is the default branch's.
- **By hand.** Select the default branch for `workflow_dispatch`; this workflow refuses any
  other ref. Use the `branch` input to choose `main` or `staging`. The optional `expected_sha`
  pins only the tag to expect, for a test or after a break-glass push. The config still comes
  from the resolved `deploy/<branch>` commit.
- Runs for one branch are serialized. A running one is never cancelled; a newer queued run
  replaces an older queued one, and each run resolves `deploy/<branch>` when it starts. A pinned
  run has its own queue: it never replaces the verification of a promotion.

### Decision

The slim preflight checks which branches exist before allocating verification runners. HTTP 404
means the branch is absent; any other read failure stops the workflow. With no selected branches,
no verification runner starts. Each allocated job re-resolves its branch tip inside its
concurrency group, then reads only the config from that commit. If present, the job passes those
bytes to `scripts/kit/deploy-verify.ts` from the workflow revision. A branch that disappears before
the second lookup gets a notice.

- Each round requests every target. The run succeeds when one round sees every target serve the
  expected SHA; a target that served it and then regressed does not count.
- Rounds repeat 15 seconds after the previous one ends. Each request has a 10-second limit, a
  64 KiB body limit, no redirect, no URL globbing and `https` only.
- The deadline is the promotion time plus `timeoutMinutes`. The promotion time comes from the
  repository activity of `deploy/<branch>` when its last event moved it to this SHA. Otherwise,
  and with `expected_sha`, the start of the verification replaces it.
- Only a round that started at or after the deadline can fail the run. The last wait is cut so
  that the final round samples every target at the deadline, or just after it: a round that
  started before the deadline but ended after it is followed at once by one more. The first
  round always runs. `timeoutMinutes` bounds that polling window; the job itself stops after
  75 minutes.
- `deploy/<branch>` moves on: the run ends as superseded, without an alert. The gate run that moved
  it starts the verification of the new SHA.
- A target still serves another tag, `null`, a non-2xx status, an invalid body or no answer in the
  last round: the run fails and the alert is posted.

### Slack alert

Automatic runs post one alert per branch and SHA. It names the repository, the branch, the
expected SHA and what each target served last, in code spans that Slack does not link, with links
to the Deploy verify run and, when there is one, the Deploy gate run.

- The workflow posts it with the repository secret `SLACK_FLINT_BOT_TOKEN` to the Slack channel
  whose ID is the repository variable `SLACK_CHANNEL_BUGS_ALERT`. There is no default Slack
  channel. The bot token needs the `chat:write` scope and the bot must be able to post to that
  Slack channel, as a member for a private one.
- After a successful post, a run started by `workflow_run` uploads an artifact named
  `deploy-verify-alert-<branch>-<sha>`, kept 90 days. A later run that finds it fails without
  posting again.
- A marker counts only when a Deploy verify run started by `workflow_run` uploaded it: that run
  uses the default branch's YAML. A marker from another workflow, from a dispatch on any ref or
  from a pull request, fork included, is logged and ignored.
- No dispatch records a marker. An unpinned dispatch honours the markers of automatic runs, so a
  later dispatch or automatic run for the same SHA can post again after it. A pinned dispatch
  reads no marker: it posts whenever it fails, and labels its alert as a pinned check.
- When the earlier alerts cannot be read, or the lookup takes more than 60 seconds, the run posts
  anyway: a duplicate beats a miss.
- Each branch can alert at its own deadline without waiting for another branch. A retry of the
  alert job uses the original verification job's outputs.
- Unpinned alerts for a branch and SHA share one slot from the final marker lookup through recording
  the post. A newer handoff can replace a pending one only for the same branch and SHA. A delayed
  handoff skips posting if the preceding job recorded the alert.
- A missing secret or variable, or a Slack error, gives a warning; the failed run remains the
  alert.
- An unreadable or invalid config fails the run without a Slack alert.

### Trust

- The default-branch workflow pins the verifier and its Bun version to its own immutable
  revision (`github.workflow_sha`) on both triggers. Bun is downloaded without a cache.
  The deployed commit supplies only the validated JSON; no code from it is checked out or run.
- The workflow holds no Cloudflare credential and no App token. `GITHUB_TOKEN` has `contents: read`
  and `actions: read`, and the checkout keeps no credential: nothing in it can write to `deploy/*`.
- The verifier never receives the Slack token. It sends bounded alert text and the marker name
  as job outputs; no download is needed before posting. The alert job checks nothing out and
  runs no repository code. It checks the branch and 40-character SHA in the marker, reads
  the alert text as data, and passes the token to `curl` on stdin.
- Health answers, the config and API answers are untrusted. Log lines are made inert as workflow
  commands, annotations carry no value read from them, and the alert text escapes them.
- The dispatch branch input selects a fixed matrix value and is never interpolated into a script;
  `expected_sha` must be 40 lowercase hex characters.

### Default timeout

The default is 20 minutes from promotion to alert, including build queue time. The polling window never exceeds 60 minutes. Adjust the timeout for the Product's build and queue behavior.

### Adopt in a Product

1. In each Product deploy script, after its branch guard ([Branch guard](#branch-guard) on
   `deploy/main`) and before migrate, take the tag with `require-deploy-sha.ts` as its own
   assignment as shown above, then deploy with `wrangler deploy --tag "$sha"`.
2. In each deployed Wrangler environment of each verified Worker, declare the binding
   `CF_VERSION_METADATA`: `[version_metadata]` at top level, `[env.<name>.version_metadata]` in
   each named environment.
3. Return `versionTag` from the public health response with `Cache-Control: no-store`, as the
   Example API does, and keep every listed URL out of Cloudflare cache rules.
4. Set the repository secret `SLACK_FLINT_BOT_TOKEN`, a bot token with `chat:write` that can post
   to the Slack channel, and the repository variable `SLACK_CHANNEL_BUGS_ALERT`.
5. Once every target reports its commit, add `config/product/deploy-verify.json` and let the
   Deploy gate promote it.
6. Check each configured branch by hand: run Deploy verify with `workflow_dispatch` from the
   default branch. A green run is not enough: expect the notice
   `Deploy verify: N target(s) serve <sha> (deploy/<branch>)` with the promoted SHA.

### Failure modes

- **`Deploy verify: not served`** — a target still serves another commit at the deadline. Read the
  Workers Build of that commit in the Cloudflare dashboard, fix it, then push a new commit or
  retry the build. When that build succeeded, look for a cache or a gradual deployment in front of
  the health URL.
- **`serves no version tag (null)`** — the binding is missing in that Wrangler environment, or the
  deploy did not pass `--tag`.
- **`invalid body`** — the URL is not the health route, or the health response has no
  `versionTag`.
- **`unreachable`** — DNS, TLS, an access rule or a non-2xx status. Requests come from GitHub
  runners, without credentials.
- **`deploy-verify.json` is invalid** — every finding is logged; fix the file on `main` or
  `staging` and let the gate promote it.
- **`deploy-verify.json` is not readable** — check that the resolved commit contains a regular
  UTF-8 file of up to 64 KiB and that GitHub can read its objects. A failed read is not an opt-out.
- **`no Slack alert`** — the secret or the variable is missing, or Slack refused the post. The
  warning names the Slack error.

### Limits

- Gradual deployments split traffic between versions; a target may answer either one.
- A rule that challenges GitHub runners, such as bot protection, makes a target unreachable.
- A break-glass push to `deploy/*` is verified at the next gate run, or by hand.
- A break-glass laptop deploy can ship ignored files, such as a stale `.wrangler/` generated
  config, under a clean `HEAD`.
- Duplicate keys in the JSON config are not detected; the last one wins.
- A lost Slack response or a failed marker upload can post the alert again, and so does a gate
  run after a dispatch alerted on the same SHA. Only the first 100 artifacts named after the
  marker are read.
- A served tag proves the version Cloudflare serves, not the behaviour of that version.

### Proof (CP-DEPLOY-VERIFY)

- `bun run test:deploy-verify` (`scripts/kit/test-deploy-verify.ts`, in `validate:tooling`): the
  config contract, health answers, the polling loop on a fake clock (served, served only on a full
  round, not served by the deadline, a decisive sample at or after it, recovery, superseded,
  pinned SHA), the earlier-alert lookup budget, the alert text and the CLI with stubbed `gh` and
  `curl` (missing or invalid config input, no target, success, a bracketed URL, one alert, no second
  alert, markers of other origins, refusals, inert output). Workflow fixtures also cover independent
  branch inputs, workflow and deploy SHA selection, opt-in before runtime setup, and notification
  retry and deduplication.
- `bun run test:cf-builds`: `api-deploy.ts` deploys with `--tag` and the tested commit, and
  the SHA guard refuses a missing, malformed or different CI SHA and a dirty laptop
  worktree, also with the HEAD SHA given or untracked files hidden from `git status`.
- The Example API tests: `/health` reports the tag uncached, and `null` without one.
- `bun run actions-pin:check` (in `validate:full`) checks that remote action and workflow references
  are pinned to full commit SHAs, and follows local references separately.

**Does not** prove GitHub delivering the `workflow_run` event, the repository activity API, the
Slack post, a real Cloudflare deploy or a Product's targets. Each Product proves those at adoption.

## Email

SSoT decision: [ADR-0004](./architecture/adr/0004-email-transport-cf-default.md).  
Implementation epic: GitHub **go-silex/silex-boilerplate#21**.

Transactional only (reset, invites, demo). **Not** marketing bulk. **Not** inbound routing.

---

### Env matrix

| `ENVIRONMENT`          | `EMAIL_TRANSPORT`             | Binding           | Notes                                                               |
| ---------------------- | ----------------------------- | ----------------- | ------------------------------------------------------------------- |
| `development` / `test` | `log` (default if unset)      | optional          | Tokens **redacted** in log body                                     |
| `staging`              | **required** `cf` or `resend` | `EMAIL` when `cf` | Real send for client/QA dogfood · **allowlist + From @example.com** |
| `production`           | **required** `cf` or `resend` | `EMAIL` when `cf` | `log` **fail-closed** · allowlist optional                          |
| any                    | `smtp`                        | —                 | **Node only** (`@kit/email/server` → Mailpit) — never Worker        |

#### Worker string vars

| Var                   | Role                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `EMAIL_TRANSPORT`     | `log` \| `cf` \| `resend`                                                                  |
| `EMAIL_FROM`          | From address — **staging: `@example.com` only** (default) · prod: onboarded domain         |
| `EMAIL_FROM_NAME`     | Optional display name                                                                      |
| `EMAIL_ALLOW_DOMAINS` | Comma-separated **recipient** domains (exact). **Required on staging** with `cf`\|`resend` |
| `EMAIL_FROM_DOMAIN`   | Pin for From domain (staging default `example.com` if unset)                               |
| `RESEND_API_KEY`      | Only if `resend` escape hatch                                                              |

#### Staging policy (no silent client spray)

Staging is meant for **configured client + Kit test inboxes**, not arbitrary DB emails.

```bash
ENVIRONMENT=staging
EMAIL_TRANSPORT=cf
EMAIL_FROM=noreply@example.com
EMAIL_FROM_NAME=Kit Staging
# Only these recipient domains receive mail (exact match after @)
EMAIL_ALLOW_DOMAINS=example.com,client-acme.test,partner.io
# optional override (default example.com):
# EMAIL_FROM_DOMAIN=example.com
```

| Rule                                                      | Behavior                                                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Missing `EMAIL_ALLOW_DOMAINS` on staging + `cf`\|`resend` | **Fail closed** at port create                                                    |
| `EMAIL_FROM` not `@example.com` (or `EMAIL_FROM_DOMAIN`)  | **Fail closed** at port create                                                    |
| `to` domain ∉ allowlist                                   | **Fail closed** at send (`EMAIL_RECIPIENT_DOMAIN_NOT_ALLOWED`) — no CF call       |
| Subject                                                   | Forced prefix **`[TEST STAGING]`** (idempotent if already present)                |
| Subdomains                                                | **Not** auto-included (`mail.example.com` ≠ `example.com`) — list them explicitly |

**Ops:** add each client test domain to `EMAIL_ALLOW_DOMAINS` when onboarding that client on staging. Team QA uses `@example.com`.

#### Wrangler binding

```toml
[[send_email]]
name = "EMAIL"
```

See `apps/example-api/wrangler.toml`.

Local `.dev.vars` (from `.dev.vars.example`):

```bash
EMAIL_TRANSPORT=log
# EMAIL_FROM=noreply@your-domain.com
```

---

### Ops: enable domain (not a kit merge gate)

1. Account with Email Sending access.
2. Onboard domain:

   ```bash
   npx wrangler email sending enable yourdomain.com
   # or Dashboard → Email Service → Sending
   ```
3. Complete DNS as Cloudflare instructs (SPF / DKIM / DMARC).
4. Deploy Worker with binding + secrets:

   ```bash
   # production
   EMAIL_TRANSPORT=cf
   EMAIL_FROM=noreply@yourdomain.com

   # staging (Kit)
   EMAIL_TRANSPORT=cf
   EMAIL_FROM=noreply@example.com
   EMAIL_ALLOW_DOMAINS=example.com,client-domain.test
   ```
5. Smoke: `POST /api/demo/email` (session) or forgot-password with a **whitelisted** inbox you control.

#### Deliverability checklist

- [ ] From domain matches onboarded domain
- [ ] SPF includes Cloudflare Email Sending (per CF docs)
- [ ] DKIM records published
- [ ] DMARC policy staged (`p=none` first, then quarantine/reject)
- [ ] Test with **real** addresses you control (fake addresses hurt reputation)
- [ ] Transactional content only; include both `text` and `html`

#### Common failures

| Symptom                                                    | Likely cause                                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `EMAIL_TRANSPORT=cf requires EMAIL send_email binding`     | Missing `[[send_email]]` or wrong env                                                               |
| `E_SENDER_NOT_VERIFIED` / domain errors                    | Domain not onboarded                                                                                |
| `log is forbidden when ENVIRONMENT is staging\|production` | Left `EMAIL_TRANSPORT=log` in prod                                                                  |
| `EMAIL_ALLOW_DOMAINS is required when ENVIRONMENT=staging` | Real send on staging without recipient allowlist                                                    |
| `EMAIL_FROM must be @example.com`                          | Staging From on non-Kit domain                                                                      |
| `EMAIL_RECIPIENT_DOMAIN_NOT_ALLOWED`                       | `to` not in allowlist (expected if DB has non-client domains)                                       |
| Tokens visible in logs                                     | Use `createLogEmailPort` / `createEmailPort` only (redacts body); never custom `console.log` of URL |

#### Notification Delivery behavior

- `EmailPort` request/result shapes remain unchanged. Its three existing local address/allowlist refusals now expose typed `EmailPolicyError` codes; staging protections and the single physical send remain in the port.
- The Example App's notification Channel classifies typed local refusals and documented structured CF `Error.code` values. Unknown/network/opaque provider failures stay scrubbed and retryable; message text is not used to infer permanence.
- Only `NotificationDeliveryWorkflow` owns notification retries and terminal receipts. Generic authentication/invitation email is not moved into this owner. `sent` records transport acceptance, never recipient receipt or exactly-once sending.
- Notification content uses configured trusted origins and the authenticated rules API link, not request Host/Origin or a nonexistent preferences screen. Staging fixtures must also use explicit non-loopback origins; production policy is not relaxed for local proof.

See [notification runtime evidence and non-claims](./testing.md#ownership). Effective native success/error retention still requires operational verification before deployment; local instance deletion only models old-owner absence.

---

### Local dogfood

| Path           | How                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------- |
| **Worker log** | Default: inspect console JSON `transport:"log"` (redacted body)                              |
| **Mailpit**    | Node scripts via `@kit/email/server` + compose SMTP (Mailpit 1.33.1) — not the Worker bundle |
| **CF remote**  | Optional `remote: true` on binding in local wrangler for proxied real sends (ops only)       |

#### Org invites local E2E (B3 S2)

Automated: `apps/example-api/src/invitations.test.ts` (create, accept, email bind, ceiling, IDOR, sk_, 409, super deny, BA DENY). New web route tests cover cached and racing profile reads, POST failure, and read-only recovery; not deployment or email.

Manual dogfood (after `bun run db:seed` + API + web):

1. Login `team-owner@kit.local` / `demo-password-change-me` → `/app` → **Team Client** → **Members**; invite `solo@kit.local` as `member`.
2. Get the link from a real inbox or a captured test email. The Worker log redacts `invitationId` and sends no mail.
3. Log in as `solo@kit.local`, open the link, join; check `/api/me` orgs.
4. Confirm `team-reader@` cannot invite (403).

Workers default to `log` only in development/test; staging/production require `cf` or `resend`. Mailpit/SMTP is Node `@kit/email/server` only.

#### Password reset local E2E (B3 S3)

Checks: Example API `password-reset.test.ts` (request, single use, rate limit), Example Web `reset-password.test.tsx` (URL stripping, recovery). Starter Web has no reset page.

1. Submit `/forgot-password` for your inbox (`POST /api/auth/request-password-reset`).
2. Use real mail: `log` redacts tokens and sends nothing. Tests capture mail. Mailpit needs Node `@kit/email/server`, not Workers. CF Email: go-silex/silex-boilerplate#21.
3. Open `/reset-password?token=…`; the App keeps the token but strips it from the URL.
4. Set a password (≥ 8 chars; `POST /api/auth/reset-password`); only the new one works at login.
5. A used, expired, or unknown token yields 400 `INVALID_TOKEN`: the App shows an action to request a new link.

---

### Call sites (kit)

| Flow           | Code                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| Demo           | `services/email.ts` → `resolveEmailPort`                                 |
| Password reset | BA `sendResetPassword` via `@kit/auth/factory` (`sendResetPasswordMail`) |
| Org invite     | `services/invitations.ts` + route injects port                           |

Package: `@kit/email` — Workers path: `createEmailPort` + `build*EmailText` + `redactEmailBody`.
Node scripts may use `@kit/email/server` (`sendSmtp` / `sendLog`); not the Worker default.

## One Worker site

A Product can serve its web build and its API from one Worker, on one origin. Separate API and SPA projects remain supported ([environments](#environments) § 6). Work in Product-owned Apps copied from the starters; Kit-owned Apps stay untouched.

### Compose

`apps/starter-api/src/worker.ts` composes `createSiteFetch` from `@kit/core` over the Hono App.
`src/index.ts` exports it as the default Worker alongside the separate `Health` entrypoint:

```ts
import { createSiteFetch } from '@kit/core'

export default {
  fetch: createSiteFetch<Env & { ASSETS?: Fetcher }, ExecutionContext>({
    api: (request, env, ctx) => app.fetch(request, env, ctx),
    assets: (env) => env.ASSETS,
  }),
}
```

The handler classifies the path as Static Assets does (decoded once, repeated slashes collapsed), then decides in this order:

| Request                                                             | Answer                                                                                    |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| No `ASSETS` binding                                                 | The API, for every path: API-only Workers and local `wrangler dev` are unchanged          |
| `/api`, `/api/*`, `/health` (any case), or an undecodable path      | The API, never the assets or the shell, whatever the `Accept` or `Sec-Fetch-Mode` headers |
| Another method than `GET`/`HEAD`                                    | JSON 405 with `Allow: GET, HEAD` and `x-request-id`                                       |
| A file of the build                                                 | The file                                                                                  |
| A miss under `/assets/`                                             | The 404, never the shell                                                                  |
| Another miss: no final-segment dot, or `Accept` permits `text/html` | The shell (`/`)                                                                           |
| Any other miss                                                      | The 404                                                                                   |

- What an API path answers is the API's: JSON errors from the Hono App, Better Auth's own responses under its base path. Routing is not authorization: the API keeps its own checks.
- HTML responses from the binding get `cache-control: no-cache`, `x-content-type-options`, `x-frame-options` and `referrer-policy`. `shellHeaders` adds Product policy, such as a CSP, and wins on conflict.
- Outside `/assets/`, requests are fetched without `If-None-Match` and `If-Modified-Since`: any of them may be HTML, and a 304 would carry the binding's cache policy instead of the shell's. Built files under the prefix keep their 304s.
- A miss on a dotted path answers `Vary: Accept`, since `Accept` chose between the shell and the 404. Any explicit `text/html` entry counts unless it has `q=0` or a zero-decimal form such as `q=0.0`; there is no general `q` parsing or validation.
- `isApiPath` and `assetPrefix` override the defaults.

### Wrangler recipe

Add the block to each named environment of the Product API configuration, with `directory` relative to that file:

```toml
[env.production.assets]
directory = "../<product>-web/dist"
binding = "ASSETS"
not_found_handling = "none"
run_worker_first = ["/*", "!/assets/*"]
```

- `not_found_handling = "none"`: outside `/assets/*`, a miss runs the Worker, which tells a missing file from a navigation. With `"single-page-application"`, a missing built file returns `index.html` with status 200, and without `run_worker_first` browser navigations skip the Worker, `/api/*` and OAuth paths included.
- `run_worker_first` runs the Worker before matching files too: without it, `/` (served from `index.html`) and other root files bypass the handler, so they miss its headers and `shellHeaders` such as a CSP.
- `!/assets/*` is a cost choice: Vite's content-hashed files skip the Worker invocation, and a request under it, missing file or other method, is answered by Static Assets alone. Keep that prefix for built files only.

`apps/starter-api/src/site-recipe.test.ts` runs this block through Wrangler's local Static Assets routing with the real starter Worker.

Build the web App before each Worker deploy of that plane. The build output is public: no secrets or private files.

### Same origin

The SPA calls relative `/api/...` URLs; no `VITE_API_URL` is needed. Set both `BETTER_AUTH_URL` and `CORS_ORIGINS` to the public origin of the plane: `originGuard` checks the `Origin` of every mutation against `CORS_ORIGINS`, same-origin requests included, so the Worker's own origin must be listed. The session cookie stays first-party.

### Hosted MCP

With `@kit/mcp/hosted`, pass the handler as `fallthrough` to `createHostedMcpWorker` and export the hosted Worker. Reserved MCP and OAuth paths are answered by the hosted shell and never reach the handler; see [ADR-0015](./architecture/adr/0015-mcp-remote-oauth-worker.md).

### Local development

- API only: `wrangler dev` without an assets block, as in the starter README.
- Hot reload: run the web App's Vite server; it proxies `/api` to the API on port 8787.
- Single origin: build the web App, add the assets block to a local environment, run `wrangler dev --env <name>` and open the Worker origin.

### Not covered

Cache policy for built files beyond Static Assets defaults, CSP content, SSR, and access control for private files.

## Verify D1 placement

1. Identify the production D1 primary location, for example from a baseline D1 read span with
   `served_by_primary = true`. A D1 creation location hint is not proof of the primary's location.
   In the Product API's Wrangler config, set `[env.production.placement]` `region` (or
   `[placement]` if deploying the top-level config) to the supported `provider:region` nearest
   that primary. A [placement hint](https://developers.cloudflare.com/workers/configuration/placement/#specify-a-cloud-region)
   targets a nearby Cloudflare data center; it does not move D1 or pin the Worker to an exact colo.
2. After the change goes live, send an authorized request that makes a representative read
   against the production D1 binding. Open the read span in [Workers traces](https://developers.cloudflare.com/workers/observability/traces/).
   Check that `cloudflare.d1.response.served_by_primary` is `true` and
   `cloudflare.d1.response.served_by_colo` matches the known primary colo. Compare it with
   `cloudflare.colo` on the invocation span: the D1 value alone says where the query ran,
   not where the Worker ran.
3. If the exact colo is missing, record it as unverified. With `served_by_primary = true`, the
   [documented `cloudflare.d1.response.served_by_region`](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/#d1)
   can corroborate the primary region, not exact colocation. Compare D1 span durations on
   equivalent reads before and after to measure latency; SQL execution time excludes network
   time. Do not rely on the `cf-placement` header.
