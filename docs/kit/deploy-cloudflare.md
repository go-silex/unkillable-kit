# Runbook — Cloudflare deploy (kit showcase)

**Status:** shipping.  
**CD model:** **Cloudflare Builds** (git pull → build + deploy **on Cloudflare**) from the CI-gated branch **`deploy/main`**.  
GitHub CI = quality (`validate:full`) + the **Deploy gate** that moves `deploy/main`. GH does **not** ship the showcase.

| Related                                                                                        | Role                                                                                              |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [`environments.md`](./environments.md)                                                         | **SSoT** product git `staging`/`main` → Wrangler `--env` → CF isolation (kit HEAD is `main` only) |
| [`config/kit/deploy.cf.example.toml`](../../config/kit/deploy.cf.example.toml)                 | Operator profile template (account/hosts; gitignored local copy)                                  |
| [`scripts/kit/cf-builds/`](../../scripts/kit/cf-builds/)                                       | Install / migrate / deploy / SPA build scripts used by CF Builds                                  |
| [`email-cf-runbook.md`](./email-cf-runbook.md)                                                 | Email Sending                                                                                     |
| [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/)                      | CF native CI/CD                                                                                   |
| [Monorepos](https://developers.cloudflare.com/workers/ci-cd/builds/advanced-setups/#monorepos) | Root directory + per-Worker connect                                                               |

---

## 0. Model (normative)

Generic protocol (staging **and** production, product + kit): [`environments.md`](./environments.md).

This page is the **kit showcase** instance: CD from **`deploy/main` only** until B4 adds `[env.staging]` for `example-*`.

```text
dev → PR → GitHub CI (validate:full)       # prove quality
         → merge to main (merge-on-green)   # process gate
              → push main → CI + Secret scan on that SHA
                   → Deploy gate: all green → fast-forward deploy/main to that SHA
                        → Cloudflare Workers Builds  (API)   ← production branch deploy/main
                        → Cloudflare Pages build     (SPA)   ← production branch deploy/main
                             → live on *.roxabi.dev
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
[Staging pin](./environments.md#staging-pin-opt-in) for outcomes and recovery.

### “Only when CI is green”

Workers Builds / Pages trigger on the **push** to their production branch and cannot wait for a GitHub check. On GitHub Free private, merge-on-green is process, not enforcement: a red commit can still reach `main` (Roxabi/roxabi-boilerplate-cf#256: a consumer's D1 migrations and Worker went live 30 s before its CI finished). So CF never builds `main`:

**Production branch:** `deploy/main` (Workers Builds and Pages).

| Piece              | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who moves it       | `deploy-gate.yml` only: on every completed **push** run of **CI**, **Secret scan** or **Product CI** on `main` (a PR run never moves it), or by hand via _Run workflow_ (reconcile)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| What it pushes     | the **newest eligible first-parent commit** of `main` descended from `deploy/main`, among the 50 newest candidates. Required workflows must all report `success` on their **push** run for that exact SHA. A candidate whose Secret scan range exceeds 200 first-parent commits causes refusal. Older candidates outside the window are not evaluated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Required workflows | kit `ci.yml` + `secret-scan.yml`, plus the union of Product workflows declared at the resolved deployed SHA and at the candidate commit (`config/product/deploy-gate.json`; product mode when `inheritance.json` is present; `{"workflows": [".github/workflows/product-ci.yml"]}` — mandatory in product mode, `[]` if the product has no CI of its own). The union is monotone for that decision only: a candidate can add a requirement immediately, and omitting one does not erase what the deployed SHA still declares. It is not an eternal veto — promoting a commit that undeclares a workflow while that workflow's push run is still green moves the baseline; the next decision no longer requires it. Deleting the file before that promotion leaves the obligation missing and blocks. A workflow declared on the deployed SHA must run as **`Product CI`** (a gate trigger); another name there is refused. A wrong name only on a candidate-only path excludes that candidate and does not refuse the run. Each required workflow must run on every push to the branch, without a `paths:` filter (a missing run is not green). Latest run per workflow decides; `skipped`, `cancelled`, `queued`, missing → not green. Retirement is two promotions, not two merges onto `main`. The merge hold is two PRs: undeclare while the file and its green run stay, merge, then delete ([product-consumer-contract.md](./product-consumer-contract.md) § Product CI). The first promotion fast-forwards each required `deploy/<branch>` (`deploy/main`, and `deploy/staging` when that train exists) to the undeclaring commit while the old file's push run is still green. Until that promotion, deleting the file blocks. After it, a later commit may delete the file; shipping that deletion is the second promotion. `bun scripts/kit/promote-deploy.ts --check` is the local signal of that wait: it reads the local `refs/remotes/origin/deploy/<SOURCE_BRANCH>` snapshot (no fetch, no GitHub API) and judges those paths in the candidate working tree, not the old blob. A missing ref is bootstrap; a stale local ref still imposes the old obligation; a git or deployed-declaration failure refuses. It also validates the working-tree declaration with promotion's own loader, then each declared workflow: name, a `push` trigger whose `branches` admit the source branch under GitHub's filter syntax, no `paths` / `paths-ignore` / `branches-ignore`, no job-level `if` it cannot prove true on push. The same push and job rules apply to kit `ci.yml` and `secret-scan.yml`, without the Product CI name rule. An undeclared product workflow file is admissible unless that snapshot still requires it. `continue-on-error` must be absent or boolean false on every inspected job, step, and callee. A local callee whose `on` has no `workflow_call` is refused even outside a git project. A clean semantic check then runs pinned actionlint with `-config-file config/kit/actionlint.yaml` (Roxabi/roxabi-boilerplate-cf#325). A step-level `if` is not a claim that the step runs. No push of `deploy/<branch>`; `SOURCE_BRANCH=staging` when the product has `deploy/staging` (either staging model). Kit `validate:full` runs it as `deploy-gate:check` in the required `ci` job, and that run is the enforcing one; the product bar template runs it too, as an early signal inside Product CI, the workflow under check (Roxabi/roxabi-boilerplate-cf#317, Roxabi/roxabi-boilerplate-cf#325, Roxabi/roxabi-boilerplate-cf#331). This union is what the job enforces only once the revision that contains it has itself reached `deploy/<branch>`; until that cutover the promoted script is the previous one. |
| How                | fast-forward only; a `deploy/main` that is not an ancestor of `main` is **refused**, never forced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Trust              | the job runs **inside a checkout of `deploy/<branch>`** (already promoted, green by construction): the decision script, `package.json` (Bun version), anything Bun reads from the working directory (`bunfig.toml` — committed, install-time supply-chain policy — and `.env`, none committed) come from there, never from the untested tip. The Product baseline is the blob at the resolved deployed SHA, so a dirty worktree cannot widen or shrink it. Candidate declarations are read with git and never checked out or executed; they can only add requirements for that decision. Until this revision is itself on `deploy/<branch>`, the checkout still runs the previous script, which does not union candidate declarations. Residual: the workflow YAML itself is always the default branch's (GitHub loads `workflow_run` definitions from it), and _Run workflow_ runs the YAML of the chosen ref — both need write access, which can push `deploy/*` anyway                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Token              | the **kit-ci App** (repo-level `CI_APP_ID` / `CI_APP_PRIVATE_KEY`, [ci-app-setup.md](./ci-app-setup.md)), minted with `contents` + `workflows` write after the decision, for the push step only. `GITHUB_TOKEN` cannot move a branch over a workflow-file change. Without the App the gate fails, visibly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Secret scan        | the push scan covers only its own diff, so the gate also requires every scanned commit in `deploy/<branch>..candidate` to have a green Secret scan: a key pushed in P1 blocks P2 and later even when their own scans are green. Scans are never cancelled (one concurrency group per SHA)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The [showcase deploy and web scripts](#3-connect-workers-builds-api--kit-head-only)
check the reported branch before migrating, deploying or building. `install-monorepo.ts`
only installs. All three require the Bun pin from `package.json#packageManager` (§4b).
`api-deploy.ts` tags the Worker version with the verified checkout `HEAD`; a local deploy
also requires a clean checkout. After each gate run that evaluated a branch,
[Deploy verify](./deploy-verify.md) checks that every configured Worker serves the
`deploy/<branch>` SHA and posts a Slack alert when one does not.

Products inherit the gate unchanged: `main` → `deploy/main`, `staging` → `deploy/staging`.
It does not protect existing deployments until cutover.

This **push**-run promotion policy is independent from the PR merge hold: before a Product PR reaches `main`, `merge-on-green` requires strict current-head Product evidence and the base/head declaration union ([product-consumer-contract.md](./product-consumer-contract.md) § Product CI). Two merges onto `main` do not retire a deployed workflow. The undeclaring commit must be promoted onto each required `deploy/<branch>` before a later commit may delete the file; `--check` waits on the local ref snapshot, not a fetch. Neither policy supplies branch protection or proves a live Product workflow is wired.

### Merge-on-green consumer rollout and unreadable recovery

Treat a change to inherited `merge-on-green` admission or concurrency as a five-stage operator cutover, not as a normal pull.

An active App-only `main` ruleset blocks the manual landing in stage 3. Before the pause, plan the operator-approved [bounded disable and restore procedure](./ci-app-setup.md#manual-landing-with-an-app-only-ruleset); retain the all-label freeze and old-job drain. Restore and verify the ruleset after stage 4 and before resuming admissions in stage 5. The disabled window exposes writer bypass.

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

   **Never** re-run a gate or Dependabot authorization-label run created before cutover, including a cancelled run: it replays its old SHA, ref, code and group. Obtain a new deps evaluation only through a Dependabot-authored refresh such as `@dependabot rebase` or `@dependabot recreate`; never hand-add `deps-automerge`. A human branch update on a Dependabot PR deliberately withholds automatic eligibility; use normal independent review followed by fresh native or manual admission and an exact-head receipt, or a bot-recreated PR. After enable, human-reviewed heads require that same explicit fresh admission; see [CI App setup](./ci-app-setup.md#reviewed-head-authorization). Before **any** label addition to a pre-cutover PR in the old trigger set (drafts included), verify `L_base` ancestry in its current merge ref; if it is stale, leave that PR's labels frozen — an ordinary PR needs a normal branch update/recheck, a Dependabot PR needs the bot-authored refresh. This never blocks global enable.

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
   `deploy/staging` for [staging projects](./environments.md#4-git--wrangler--cd), with non-production builds off.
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
See [region selection and trace checks](./observability.md#verify-d1-placement).

---

## 1. Principle — no default account

The kit **never** hardcodes which legal CF account is “the” account for all operators.

1. Fill `config/kit/deploy.cf.local.toml` (`cf_account_id`, zone, hosts)
2. Connect **Builds** on **that** account in the dashboard
3. Showcase hosts in `wrangler.toml` `[env.production]` are the **kit dogfood** map (Mickael / `roxabi.dev`) — products use `apps/<product>-*/wrangler.toml`

---

## 2. Bootstrap once (resources + secrets)

Follow the [Worker routing check](./deploy-verify.md#routing-after-a-worker-secret-change) for the secret command below.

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

Domains: API custom domain on Worker; SPA custom domain on Pages (already used for showcase).

Optional **first** laptop deploy (showcase only):

```bash
export KIT_SHOWCASE_DEPLOY=1
# on a local checkout of deploy/main (the CI-gated branch)
bun run cf:showcase:deploy-api
bun run cf:showcase:build-web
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
A [Deploy Hook](https://developers.cloudflare.com/workers/ci-cd/builds/deploy-hooks/)
builds a branch. In the qualification above, it supplied the branch name as the SHA and the guard refused it.
The guards do not prove promotion. Normal provenance depends on `deploy/main` being the
production branch and only the Deploy gate advancing it ([Cutover](#cutover-once-per-repository);
exception: [Break-glass](#break-glass)).

Leave `BUN_VERSION` unset. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#package-manager-versions)
selects Bun from `package.json#packageManager`; use the same exact pin in the configured
root and repository root if both declare it.

Token: include **D1 Edit** if migrate fails with auth errors.

---

## 4. Connect Pages (SPA) — kit HEAD only

| Setting                      | Value                                                                                                                                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Production branch**        | **`deploy/main`** only (CI-gated — never `main`)                                                                                                                                                                                               |
| **Root directory**           | _(empty)_                                                                                                                                                                                                                                      |
| **Build command**            | `bun run cf:showcase:build-web`                                                                                                                                                                                                                |
| **Build output directory**   | `apps/example-web/dist`                                                                                                                                                                                                                        |
| **Build variables**          | `KIT_SHOWCASE_DEPLOY=1` · `VITE_API_URL=https://api.boilerplate.roxabi.dev` · required `BUN_VERSION` = the version in `package.json#packageManager` · `SKIP_DEPENDENCY_INSTALL=1` (`web-build.ts` installs when `node_modules` is absent; §4b) |
| **Non-production / preview** | prefer **off** for showcase                                                                                                                                                                                                                    |

The [Pages build image's Bun row](https://developers.cloudflare.com/pages/configuration/build-image/#supported-languages-and-tools) lists `BUN_VERSION` as the environment variable and leaves the File column blank. Set the variable to the pinned version, without `bun@` or any `+metadata` suffix.

---

## 4b. Bun and Node versions

Both images can install dependencies before the build command (a Product build, `732fa190`, logged `bun install` before `Executing user build command`; Roxabi/roxabi-boilerplate-cf#316). Set `SKIP_DEPENDENCY_INSTALL=1` on projects whose build command installs, as documented for [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#skip-dependency-install) and [Pages](https://developers.cloudflare.com/pages/configuration/build-image/#skip-dependency-install), so installation follows the in-build check.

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

| Model ([environments.md](./environments.md) §4) | Order for Pages projects                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Kit HEAD (`deploy/main` only)                   | Set the showcase Pages variable, then push `main`.                                                                  |
| Trunk + staging pin (opted in)                  | Set both Pages variables before pushing `main`; the next Deploy gate promotion can advance `staging`.               |
| Trunk + staging pin (manual)                    | Set production Pages variables before pushing `main` and staging Pages variables before syncing `staging` manually. |
| Staging-train                                   | Set staging Pages variables, then land on `staging`; set production Pages variables, then `/promote` to `main`.     |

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

The two migrate rows were measured, not assumed (throwaway remote D1, wrangler 4.132.0, 2026-09-25, Roxabi/roxabi-boilerplate-cf#258): with 0002 (`ADD COLUMN`) and 0003 (`CREATE TABLE`, then an `INSERT` into a missing table) pending, `migrations apply --remote` printed `0002 ✅`, `0003 🕒️` and `no such table: does_not_exist: SQLITE_ERROR [code: 7500]`. Afterwards `d1_migrations` held 0001 and 0002, the column existed, 0003's table did **not** (the file is atomic), and 0003 was pending again.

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
[auth rollback sequence](../../packages/auth/README.md#roll-back-to-v0250). To switch versions,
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
   before authenticated smoke checks (§7) or reopening. Verify every serving version first.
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

Showcase production sets `ALLOW_PUBLIC_SIGNUP=true` (intentional dogfood). Product consumers leave the var **unset or false** unless they want open registration — do not copy the showcase block.

The showcase API mounts Better Auth per the [Better Auth mount contract](./product-consumer-contract.md#better-auth-mount) (`apps/example-api/src/routes/auth.ts`): a **D1 fixed-window rate limit**, kit constants, on every request but the two session reads. Buckets and residual risks: [`auth-abuse-response.md`](./auth-abuse-response.md). Enough for dogfood; not a full WAF.

**Edge (no product code)** — zone `roxabi.dev` in CF dashboard:

| Control                                           | Where                    | Needs app code?   |
| ------------------------------------------------- | ------------------------ | ----------------- |
| Security level / Browser Integrity Check          | Zone → Security          | No                |
| Bot Fight Mode / Super Bot Fight (plan-dependent) | Zone → Security → Bots   | No                |
| WAF custom rate limit (e.g. `/api/auth/*`)        | Zone → Security → WAF    | No                |
| Turnstile / interactive captcha                   | needs widget in login UI | **Yes** (product) |

Captcha in-app is optional for showcase; prefer zone bot/WAF if abuse grows.

---

## 6. Env matrix

| Env                   | Worker `ENVIRONMENT` | Email              |
| --------------------- | -------------------- | ------------------ |
| production (showcase) | `production`         | `cf` — never `log` |

---

## 7. Smoke

| Check                                           | Expect                                                                 |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| `GET https://api.boilerplate.roxabi.dev/health` | 200 + `environment":"production"`                                      |
| `GET https://boilerplate.roxabi.dev/`           | 200 SPA                                                                |
| CF dashboard → Deployments                      | New version after `deploy/main` moves (Deploy gate run after CI green) |
| `git ls-remote origin deploy/main`              | = the SHA pushed in the latest successful promotion for `main`         |

---

## 8. Kit showcase hosts

| Role           | Hostname                                          |
| -------------- | ------------------------------------------------- |
| Web            | `https://boilerplate.roxabi.dev`                  |
| API            | `https://api.boilerplate.roxabi.dev`              |
| Pages fallback | `https://boilerplate-7xy.pages.dev`               |
| API fallback   | `https://boilerplate-api.mickael-b5e.workers.dev` |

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

| Symptom                                                                                                                              | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CF build: `bun: command not found`                                                                                                   | install script not run / PATH                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| CF build: workspace package missing                                                                                                  | install not from monorepo root                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Deploy name mismatch                                                                                                                 | Dashboard Worker name ≠ wrangler `--env production` name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| SPA calls wrong API                                                                                                                  | `VITE_API_URL` build var missing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Schema errors after deploy                                                                                                           | migrate failed or half-deploy — see §5b                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `refusing deploy — KIT_SHOWCASE_DEPLOY`                                                                                              | Build var not set to `1` (or product wrongly using showcase scripts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `refusing deploy — branch is …`                                                                                                      | CF building a branch other than `deploy/main` (production branch still `main`, or non-prod Builds on); set §3–4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| No deploy after a merge                                                                                                              | Deploy gate log: `not green (ci.yml=… secret-scan.yml=…)` (red or not finished — the next completed run, or `gh workflow run "Deploy gate" -f branch=<source>`, re-evaluates) or `not an ancestor` (hand push — see Break-glass)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| notice `Deploy gate not bootstrapped`                                                                                                | `deploy/<branch>` missing (HTTP 404) and the activity log has no `branch_deletion` — never bootstrapped, expected before the cutover, § Cutover step 2. Nothing is promoted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Deploy branch deleted`                                                                                                              | HTTP 404 and a `branch_deletion` — the branch existed and was deleted. The annotation names who, when, the last promoted SHA and the fast-forward restore (`git push origin <sha>:refs/heads/deploy/<branch>`). Red; never the notice. § Cutover step 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Deploy gate cannot read the activity of deploy/<branch>`                                                                            | the 404's activity lookup failed (non-zero `gh`, unparseable body) — re-run; never treated as not bootstrapped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Deploy gate cannot read deploy/<branch>`                                                                                            | the branch lookup failed otherwise (auth, 5xx) — re-run; never treated as not bootstrapped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `spans N pushes (> 200)`                                                                                                             | the deploy branch is too far behind to read every push's Secret scan — promote by hand, § Break-glass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Deploy gate missing on deploy/<branch>`                                                                                             | bootstrapped at a commit older than the gate — re-bootstrap at a green commit that contains it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `runs as '…', not 'Product CI'`                                                                                                      | a declared product workflow has another `name:` — rename it, or it would never trigger the gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `kit-ci App not configured` / token mint fails                                                                                       | repo-level `CI_APP_ID` / `CI_APP_PRIVATE_KEY` missing, or the App lacks `contents`/`workflows` write ([ci-app-setup.md](./ci-app-setup.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Fast-forward the deploy branch` fails with `Repository not found` after a green mint, and the post-job cleanup logs `Token revoked` | GitHub refused the App token over git HTTPS while its REST API accepted the same token (the revocation). Seen 2026-09-30 for at least 19 min across two mints (run 36706032065); the unchanged workflow pushed a few hours later (run 36733924245). Cause not identified; ruled out that day: App installation, workflow, secrets, runner image, token age. The green mint already proved the installation covers the repo with `contents`/`workflows` write: never widen the App installation for this. githubstatus.com showed no incident that day, so a green status page rules nothing out. Re-run with `gh workflow run "Deploy gate" -f branch=<source>` (it runs the default branch's YAML) after ~30 min, and again later while red. Until a push succeeds, that deploy environment stays on the old SHA; the next run checks only the 50 newest candidates: when it cannot wait, § Break-glass (gate decided, push refused) |
| `deploy/main` behind `main`                                                                                                          | Expected while CI runs on the newer SHA; only green SHAs move it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

---

## See also

- Operator account SSoT (outside kit)
- [`email-cf-runbook.md`](./email-cf-runbook.md)
- [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/)
