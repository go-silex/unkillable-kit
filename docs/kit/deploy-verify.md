# Deploy verify

The Deploy gate moves `deploy/<branch>`; Cloudflare Workers Builds then builds and deploys that
commit with no signal back to GitHub. A failed or stuck build leaves the previous version live while
the gate run stays green. Deploy verify (`.github/workflows/deploy-verify.yml`,
go-silex/unkillable-kit#215) checks from outside that every listed Worker serves the promoted commit
and posts a Slack alert when one does not by the deadline. It is opt-in, per Product and per
source branch. The same configuration makes the Deploy gate wait for the deployed commit to be
served before it promotes the next one
([held promotion](./deploy-cloudflare.md#held-promotion)). The rest of the CD chain is in
[deploy-cloudflare.md](./deploy-cloudflare.md).

## Contract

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

### Branch guard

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

### Version tag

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

### Routing after a Worker secret change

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

## Configuration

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

## When it runs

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

## Decision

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
  it starts the verification of the new SHA. A superseded run is green but does not show that the
  old SHA was served, so the Deploy gate samples the targets itself and never reads this conclusion.
- This workflow never starts the Deploy gate. The gate starts it, so the reverse would loop, and
  GitHub stops at [three chained `workflow_run` levels](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run).
- A target still serves another tag, `null`, a non-2xx status, an invalid body or no answer in the
  last round: the run fails and the alert is posted.

## Slack alert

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

## Trust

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

## Default timeout

The default is 20 minutes from promotion to alert, including build queue time. The polling window never exceeds 60 minutes. Adjust the timeout for the Product's build and queue behavior.

## Adopt in a Product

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
   Deploy gate promote it. From the next promotion on, the gate holds a commit until every target
   serves the previous one: check that no build watch path can skip a listed Worker.
6. Check each configured branch by hand: run Deploy verify with `workflow_dispatch` from the
   default branch. A green run is not enough: expect the notice
   `Deploy verify: N target(s) serve <sha> (deploy/<branch>)` with the promoted SHA.

## Failure modes

- **`Deploy verify: not served`** — a target still serves another commit at the deadline. Read the
  Workers Build of that commit in the Cloudflare dashboard, then retry the build. The Deploy gate
  holds later commits, a fix included, until it is served or an operator passes it
  ([recovery](./deploy-cloudflare.md#held-promotion)). When that build succeeded, look for a cache or
  a gradual deployment in front of the health URL.
- **`serves no version tag (null)`** — the binding is missing in that Wrangler environment, or the
  deploy did not pass `--tag`.
- **`invalid body`** — the URL is not the health route, or the health response has no
  `versionTag`.
- **`unreachable`** — DNS, TLS, an access rule or a non-2xx status. Requests come from GitHub
  runners, without credentials.
- **`deploy-verify.json` is invalid** — every finding is logged; fix the file on `main` or
  `staging`. The gate holds that fix too: promote it with the
  [recovery dispatch](./deploy-cloudflare.md#held-promotion).
- **`deploy-verify.json` is not readable** — check that the resolved commit contains a regular
  UTF-8 file of up to 64 KiB and that GitHub can read its objects. A failed read is not an opt-out.
- **`no Slack alert`** — the secret or the variable is missing, or Slack refused the post. The
  warning names the Slack error.

## Limits

- Gradual deployments split traffic between versions; a target may answer either one, so one
  matching answer does not prove that all traffic is on that commit.
- A served tag does not show that no other activation is pending. Before re-running a build, rolling
  back or changing a setting by hand, a person checks that none is unresolved.
- A rule that challenges GitHub runners, such as bot protection, makes a target unreachable.
- A break-glass push to `deploy/*` is verified at the next gate run, or by hand.
- A break-glass laptop deploy can ship ignored files, such as a stale `.wrangler/` generated
  config, under a clean `HEAD`.
- Duplicate keys in the JSON config are not detected; the last one wins.
- A lost Slack response or a failed marker upload can post the alert again, and so does a gate
  run after a dispatch alerted on the same SHA. Only the first 100 artifacts named after the
  marker are read.
- A served tag proves the version Cloudflare serves, not the behaviour of that version.

## Proof (CP-DEPLOY-VERIFY)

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
- `bun run test:promote-deploy`: the Deploy gate holds on an unserved target or an unreadable
  answer, releases to the newest green commit, and accepts the recovery input only for the deployed SHA.

**Does not** prove GitHub delivering the `workflow_run` event, the repository activity API, the
Slack post, a real Cloudflare deploy or a Product's targets. Each Product proves those at adoption.
