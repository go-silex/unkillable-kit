# GitHub App `kit-ci` — setup (no PAT)

This runbook describes configuration for the maintained implementation, not a claim that any repository or GitHub App has been provisioned. The recommended setup uses one GitHub App dedicated to the target repository, without a PAT or a separate authorization App, installed only on that repository with a fresh repository-level PEM secret. A shared installation requires the explicit [owner exception](#shared-app-owner-exception) below. A short-lived installation token does not narrow the private key itself.

## Trust and setup

Repository administrators, App managers, configured human operators, and trusted default-branch writers and dispatchers are in the trust boundary. Restrict who can change workflow definitions, Actions variables, the App installation and its key. GitHub administrators and writers can bypass process; this is not a defense against malicious trusted principals.

1. Create the target-only GitHub App, or use the installation covered by an explicit shared-App exception. Disable its webhook unless separately required. Store its PEM as the repository Actions secret `CI_APP_PRIVATE_KEY`; never commit or print it.
2. Set repository Actions variable `CI_APP_ID` to the App's Client ID for token minting. Record the same App's **numeric App ID**, distinct from the Client ID, and its **numeric bot user ID** from GitHub. Obtain the target repository's immutable numeric ID and the numeric GitHub user IDs of trusted human operators from GitHub, not from display names.
3. Set the following repository Actions variables. The operator list is a JSON array of numeric IDs, not logins or strings. On Free private repositories use repository-level values rather than relying on organization-level Actions values.

   | Variable                  | Value                                        |
   | ------------------------- | -------------------------------------------- |
   | `HEAD_AUTH_REPOSITORY_ID` | Target repository's numeric ID               |
   | `HEAD_AUTH_OPERATOR_IDS`  | JSON array of trusted human numeric user IDs |
   | `HEAD_AUTH_APP_ID`        | Numeric ID of the installed CI App           |
   | `HEAD_AUTH_BOT_USER_ID`   | Numeric user ID of that App's bot            |
   | `CI_APP_ID`               | App Client ID used to mint tokens            |

4. Grant the App **Contents**, **Workflows** and **Pull requests** read/write. GitHub supplies Metadata read. Merge tokens request only Contents and Workflows write; PR comment and label tokens request Pull requests write. A separate read-only `GITHUB_TOKEN` reads gate evidence.
5. Check that the default branch has these workflows and that the variables and secret are available. An App ID without its key is an error. Test minting only in an authorized exercise: dispatch can land other eligible PRs. If the App is off, follow the [manual landing procedure](#manual-landing-with-an-app-only-ruleset) wherever an App-only ruleset blocks ordinary manual landing.

All `HEAD_AUTH_*` variables must be valid together. Plugin discovery treats all absent as unconfigured **only after complete successful pagination**; that does not automatically select native protected-auto mode. Partial, malformed, unreadable or 403 responses fail closed. Preserve the existing native protected-auto mode when it is explicitly selected by its own process.

Without the App ID, a complete `HEAD_AUTH_*` policy permits read-only evaluation; all values absent skips evaluation. With any setting present, malformed or partial policy fails. Dependabot capture requires the App to record a withdrawal.

Payload filters skip irrelevant events; trusted preflight rereads protocol comments. See the [wakeup contract](./testing/ops-model.md#merge-wakeup-contract) for recovery.

## Optional main ruleset

This is an operator-only rollout, not an assertion that a ruleset is installed. Public repositories can use branch rulesets; check availability and effective inherited rules for each repository. Keep the maintained gate and Dependabot lane enabled. Confirm the configured App installation and current exact-head policy work before changing settings; otherwise the ruleset can stop all landing. Coordinate a quiet window, drain in-flight gate jobs and check open PRs before applying: a ruleset changes live merge behavior. Do not run the following commands as part of an ordinary PR.

The target is two cumulative rulesets on `main` ([ADR-0034 D1](./architecture/adr/0034-public-kit-contract-vs-internal-delivery-tooling.md#d1--server-rulesets-around-the-merge-gate-which-stays-the-only-lander)):

- **Base ruleset, no bypass:** pull request required, required `ci` and `TruffleHog` checks bound to their producer (`product-validate` too on a Product), force-push and deletion blocked. It applies to every actor, administrators and the CI App included.
- **Update ruleset:** only the `update` restriction. Its sole bypass is the configured CI App in `pull_request` mode.

A bypass actor is exempt from every rule of the ruleset that lists it: a single ruleset with an App bypass would also lift the PR and check rules for the App. Keeping those rules in the base ruleset, which has no bypass, is the reason for the split. That GitHub evaluates the two rulesets cumulatively in this way is an assumption until demonstrated; if the demonstration below fails, do not activate.

The `update` restriction is essential: PR and green-check requirements alone still allow a writer to merge a green but unadmitted PR. Neither ruleset judges a receipt. The gate remains the only lander and must continue to enforce admission, non-draft, checks, lifecycle and Dependabot base/head evidence, rereading them right before the head-pinned merge. GitHub records required checks per commit SHA: withdrawing or editing a receipt, or reopening the PR, without a new commit leaves those checks green; only the gate's final reread refuses that merge. The check producer identifies GitHub Actions, not the workflow that published a context, so the gate's own check attribution stays required. Protect the App key and workflow provenance. Administrators and App managers can change this policy or credentials; this is not protection against them. GitHub-native approval cannot substitute for the receipt protocol: an author cannot approve their own PR, and native rules do not encode the protocol's issuer, withdrawal, exact selected receipt or Dependabot evaluated-base binding.

### Product upgrades

A [Kit upgrade](./product-consumer-contract.md#pulling-kit-upgrades) does not install GitHub rules. Keep `landing.mode` unchanged. Do not hand-edit inherited workflows or `config/kit/zero-edit-zones.json`. The upgrader omits workflows named by `kit_only`; this procedure must not restore them. Record the upgraded Kit revision and a passing `bun run zero-edit` on the Product clone.

Check the **Product** repository as an administrator under **Settings → Rules → Rulesets**. Confirm that the plan supports branch rulesets for the repository's visibility and inspect inherited rules on `main`. An empty list is not proof of unavailability; stop if access or support is unclear.

- **Unavailable:** keep the existing gate and full local checks. The [writer bypass](./testing/ops-model.md#merge-residual-github-free-private) remains; the contributor fast path (ADR-0034 D2, go-silex/unkillable-kit#882) does not apply.
- **Available:** verify that [Product CI](./product-consumer-contract.md#root-and-product-ci) is declared and that a non-draft PR runs the `product-validate` job. Confirm all three check names and producers on the same head. Stop if any is missing. The Product uses the same two rulesets below, with one extra **base** check.

Obtain separate authorization for each stage:

1. **Disposable repository:** run the matrix below with the isolated test App. Test `product-validate` failing, missing and green while the other checks stay green.
2. **Each Product:** verify the installed rules and repeat the authorized writer refusals and gate merge on the target. Use the Product's configured App only for the gate merge.

Record the effective rules, exact heads, check runs, receipts, outcomes and any untested cases with reasons. Kit evidence and local tests do not prove Product enforcement.

### Disposable demonstration

**Before activating on `main`**, demonstrate the semantics on an explicitly authorized disposable repository with an isolated test App, never the target's App or key, a test writer with write access and no bypass, and placeholder data. Record its effective inherited rules first. Use non-draft PRs without conflicts, change one variable between a refused attempt and its control, make a check red with a genuinely failing placeholder commit and never forge a status:

| Configuration            | App, red or missing required check | App, green checks | Writer, green checks          |
| ------------------------ | ---------------------------------- | ----------------- | ----------------------------- |
| Base ruleset alone       | refused by the base ruleset        | merges            | merges (control)              |
| Base and update rulesets | refused by the base ruleset        | merges            | refused by the update ruleset |

Attribute each refusal to the ruleset named in GitHub's response or rule evaluation; a refusal caused by the actor, draft state, a conflict or another protection does not count. If the App merges with a red or missing check, an expected merge is refused, or the writer merges with both active, stop and do not activate. Record each attempt with its outcome. ADR-0034 Step 1 also expects direct push, force-push and deletion of `main` to be refused for every actor, the App included, in both configurations; record each such case as exercised with its outcome or as not demonstrated, with the reason. The demonstration proves neither the target's App identity nor its effective rules; repeat the authorized refusal and merge exercises after activation and account for the same cases there.

### Prepare the two rulesets

Verify each check's name and producer against current check runs before applying. Both definitions target only `main` and add no required human approval, so the Dependabot lane remains owned by the gate.

Save the Kit base as `ruleset-base.json`. **For a Product**, append `{ "context": "product-validate", "integration_id": 15368 }` to `parameters.required_status_checks` in the `required_status_checks` rule after verifying GitHub Actions (`15368`) as its producer. Do not apply the two-check example unchanged to a Product.

```json
{
  "name": "main-base",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["refs/heads/main"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_approving_review_count": 0,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "ci", "integration_id": 15368 },
          { "context": "TruffleHog", "integration_id": 15368 }
        ]
      }
    }
  ]
}
```

Update ruleset, saved as `ruleset-update.json`:

```json
{
  "name": "main-ci-app-update",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [
    { "actor_id": 123456, "actor_type": "Integration", "bypass_mode": "pull_request" }
  ],
  "conditions": { "ref_name": { "include": ["refs/heads/main"], "exclude": [] } },
  "rules": [{ "type": "update", "parameters": { "update_allows_fetch_and_merge": false } }]
}
```

Save both files in a private operator working directory. In the first block, replace `OWNER/REPO` with the intended target; all blocks require Bash and an authenticated administrator, not the App token. The guards reject literal placeholders before any API call. `APP_ID` comes from the target repository's `HEAD_AUTH_APP_ID`, not the Client ID, bot ID or installation ID. Confirm independently that it is the App that actually merges.

```bash
REPO='OWNER/REPO' # replace with the intended target
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
APP_ID="$(gh variable get HEAD_AUTH_APP_ID --repo "$REPO")" || { echo 'Cannot read App ID' >&2; return 1 2>/dev/null || exit 1; }
[[ "$APP_ID" =~ ^[1-9][0-9]*$ && "$APP_ID" != 123456 ]] || { echo 'Invalid or placeholder App ID' >&2; return 1 2>/dev/null || exit 1; }
jq --argjson id "$APP_ID" '.bypass_actors[0].actor_id = $id' ruleset-update.json > ruleset-update-ready.json || { echo 'Cannot prepare update ruleset' >&2; return 1 2>/dev/null || exit 1; }
gh api "repos/$REPO/rulesets" --paginate
gh api "repos/$REPO/rules/branches/main" --paginate
cat ruleset-base.json ruleset-update-ready.json
```

**Stop and inspect:** confirm target, actor, ref, rules, check producers and inherited rules. Require `ci` and `TruffleHog` in the base, plus `product-validate` on a Product. Confirm the demonstration evidence and separate rollout approval. The following is a separate execution step, not a continuation to paste blindly. It creates the base ruleset first; if the update ruleset then fails, the base stays active and writers can still merge green PRs:

```bash
[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
[[ "${APP_ID:-}" =~ ^[1-9][0-9]*$ && "$APP_ID" != 123456 ]] || { echo 'Invalid or placeholder App ID' >&2; return 1 2>/dev/null || exit 1; }
jq -e '.bypass_actors == [] and .conditions.ref_name.include == ["refs/heads/main"] and ([.rules[].type] | index("update") == null)' ruleset-base.json >/dev/null || { echo 'Base ruleset mismatch' >&2; return 1 2>/dev/null || exit 1; }
jq -e --argjson id "$APP_ID" '.bypass_actors == [{"actor_id": $id, "actor_type": "Integration", "bypass_mode": "pull_request"}] and .conditions.ref_name.include == ["refs/heads/main"] and [.rules[].type] == ["update"]' ruleset-update-ready.json >/dev/null || { echo 'Update ruleset mismatch' >&2; return 1 2>/dev/null || exit 1; }
BASE_RULESET_ID="$(gh api --method POST "repos/$REPO/rulesets" --input ruleset-base.json --jq .id)" || { echo 'Base creation failed; inspect before retrying' >&2; return 1 2>/dev/null || exit 1; }
[[ "$BASE_RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid returned base ruleset ID; inspect before retrying' >&2; return 1 2>/dev/null || exit 1; }
printf 'Record base ruleset ID: %s\n' "$BASE_RULESET_ID"
UPDATE_RULESET_ID="$(gh api --method POST "repos/$REPO/rulesets" --input ruleset-update-ready.json --jq .id)" || { echo 'Update creation failed; base ruleset is active; inspect before retrying' >&2; return 1 2>/dev/null || exit 1; }
[[ "$UPDATE_RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid returned update ruleset ID; inspect before retrying' >&2; return 1 2>/dev/null || exit 1; }
printf 'Record update ruleset ID: %s\n' "$UPDATE_RULESET_ID"
gh api "repos/$REPO/rulesets/$BASE_RULESET_ID"
gh api "repos/$REPO/rulesets/$UPDATE_RULESET_ID"
gh api "repos/$REPO/rules/branches/main" --paginate
```

Compare both returned definitions and the effective rules with the reviewed JSON. REST can omit `parameters` on the `update` rule. If it does, match the recorded update ruleset ID to `RepositoryRuleset.databaseId` in GitHub GraphQL and verify that `UpdateParameters.updateAllowsFetchAndMerge` is `false`. Stop if you cannot confirm a match.

A ruleset read is not behavioral proof. In an explicitly authorized controlled exercise with a non-bypass writer credential, attempt a fast-forward direct push of a disposable commit to `main` and attempt to merge a disposable, green, non-draft PR with no receipt. Both must be refused by GitHub, including the green PR: a failed check alone does not prove the update restriction. These are real write attempts: if either unexpectedly succeeds, stop, contain and restore through a reviewed PR; do not assume rejection. Separately exercise an authorized gate merge and a Dependabot lane, verifying exact head, checks and receipt. Do not use the App credential for the refusal tests.

### Protect a deploy branch

The `main` rulesets do not cover `deploy/*`: a writer can still push `deploy/main` and ship without green CI. Where the plan supports rulesets for the repository's visibility, add a separate one per deployed branch. This is the same kind of operator-only rollout: obtain approval, then create it as an administrator.

```json
{
  "name": "deploy-main-ci-app-update",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [
    { "actor_id": 123456, "actor_type": "Integration", "bypass_mode": "always" },
    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }
  ],
  "conditions": { "ref_name": { "include": ["refs/heads/deploy/main"], "exclude": [] } },
  "rules": [{ "type": "update" }, { "type": "deletion" }, { "type": "creation" }]
}
```

- Replace `123456` with the target's `HEAD_AUTH_APP_ID`, after confirming that it is the App whose token the Deploy gate uses.
- The App needs `always`, not `pull_request`: the Deploy gate pushes the ref directly.
- `5` is the repository administrator role. It keeps [bootstrap, restore and break-glass](./deploy-cloudflare.md#break-glass) possible.
- `deletion` and `creation` stop a writer from replacing the branch instead of updating it.

Read back `repos/OWNER/REPO/rules/branches/deploy/main`, then confirm that a non-bypass writer's push is refused and that the next Deploy gate run still moves the branch. Until both are observed, enforcement is configured, not demonstrated.

The ruleset does not stop a writer who changes a workflow or a repository variable to misuse the App. Limit write access accordingly.

### Manual landing with an App-only ruleset

The update ruleset blocks **all** human landings, including verified inactive-App fallback and the manual cutover landings, even for administrators. Before those operations, obtain operator approval for a bounded disable window, pause new admissions, drain gate jobs, and record both ruleset IDs and the other effective protections. Disable only the update ruleset using the rollback block below, which refuses any ruleset other than `main-ci-app-update` on `main` with the configured App as sole bypass; verify it is disabled. The base ruleset stays active, so these landings still need a pull request and green required checks. During the window ordinary writers may merge green PRs without the gate: restrict and monitor writers and perform only the separately authorized, independently reviewed, unchanged green heads required by the procedure. This is a mitigation, not equivalent enforcement; if the risk is unacceptable, do not proceed.

After the manual landings and any required cutover reset, restore the update ruleset with the self-contained block below, verify the effective rules and re-run the authorized refusal exercises. Coordinate gate re-enable and fresh scan with the cutover procedure; then authorize and exercise a controlled Integration-actor gate merge before resuming ordinary admissions. If restoration or verification fails, keep ordinary admissions paused and escalate; do not claim protection.

For an approved rollback or temporary disable, replace both placeholders with the target and the recorded update ruleset ID. This block is self-contained:

```bash
REPO='OWNER/REPO'
UPDATE_RULESET_ID='UPDATE_RULESET_ID'
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
[[ "$UPDATE_RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Set the recorded update ruleset ID' >&2; return 1 2>/dev/null || exit 1; }
APP_ID="$(gh variable get HEAD_AUTH_APP_ID --repo "$REPO")" || { echo 'Cannot read App ID' >&2; return 1 2>/dev/null || exit 1; }
gh api "repos/$REPO/rulesets/$UPDATE_RULESET_ID" | jq -e --argjson id "$APP_ID" '.name == "main-ci-app-update" and .conditions.ref_name.include == ["refs/heads/main"] and [.rules[].type] == ["update"] and .bypass_actors == [{"actor_id": $id, "actor_type": "Integration", "bypass_mode": "pull_request"}]' >/dev/null || { echo 'Not the recorded update ruleset; never disable the base ruleset' >&2; return 1 2>/dev/null || exit 1; }
gh api --method PUT "repos/$REPO/rulesets/$UPDATE_RULESET_ID" -f enforcement=disabled
gh api "repos/$REPO/rulesets/$UPDATE_RULESET_ID" --jq .enforcement
gh api "repos/$REPO/rules/branches/main" --paginate
```

To restore after the bounded window, use the same target and recorded ID, and independently confirm the ruleset definition before enabling:

```bash
REPO='OWNER/REPO'
UPDATE_RULESET_ID='UPDATE_RULESET_ID'
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
[[ "$UPDATE_RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Set the recorded update ruleset ID' >&2; return 1 2>/dev/null || exit 1; }
APP_ID="$(gh variable get HEAD_AUTH_APP_ID --repo "$REPO")" || { echo 'Cannot read App ID' >&2; return 1 2>/dev/null || exit 1; }
gh api "repos/$REPO/rulesets/$UPDATE_RULESET_ID" | jq -e --argjson id "$APP_ID" '.name == "main-ci-app-update" and .conditions.ref_name.include == ["refs/heads/main"] and [.rules[].type] == ["update"] and .bypass_actors == [{"actor_id": $id, "actor_type": "Integration", "bypass_mode": "pull_request"}]' >/dev/null || { echo 'Not the recorded update ruleset' >&2; return 1 2>/dev/null || exit 1; }
gh api "repos/$REPO/rulesets/$UPDATE_RULESET_ID"
gh api --method PUT "repos/$REPO/rulesets/$UPDATE_RULESET_ID" -f enforcement=active
gh api "repos/$REPO/rulesets/$UPDATE_RULESET_ID" --jq .enforcement
gh api "repos/$REPO/rules/branches/main" --paginate
```

Rollback, temporary or permanent, disables only the update ruleset; this procedure never disables or deletes the base ruleset, and changing it is a separate operator decision. Do not remove unrelated rulesets. A permanent rollback leaves the writer-bypass residual until another protection is verified.

## Shared-App owner exception

An owner may explicitly accept one shared merge App within an operating organization. This is an exception to the target-only recommendation, not equivalent isolation: compromise of a PEM available in a public repository can affect every repository reachable by that App, including private repositories. A small trusted human maintainer set does not remove that exposure.

- Approve the installation and credential-reader scope before enabling automation. Keep the operational inventory and audit details outside public issues; publish only the decision and its non-sensitive limits.
- Configure each repository's own immutable ID and authorized human issuers. Keep App/bot identity consistent with the installed App and scope minted tokens to the target repository and required operation. These token restrictions do not contain a stolen PEM.
- Preserve exact-head receipts, withdrawal, required checks and trusted executable provenance. External issue or PR authorship never grants merge authority or permission to execute contributed code with credentials.
- Supply repository-level credentials and policy for private repositories on GitHub Free. Review organization-secret distribution before a public repository can inherit it; one organization's accepted exception grants no authority in another.
- A confirmed key leak requires revocation and coordinated recovery for the affected installation. Neither a successful mint nor an approved exception proves least authority or completes the publication audit.

An existing accepted installation needs no new App merely to use the same merge implementation. Enable it only after repository policy, intended readers and actual mint/merge behavior have been verified under separately authorized conditions.

## Reviewed-head authorization

Authenticated PR comments—not labels—authorize the immutable repository and PR IDs,
PR number, exact head SHA and base branch. Native admission retains its review, integrity
and budget rules. Manual issuance requires a configured operator, reviewed SHA and evidence,
and honors native ownership. Only Dependabot requires the evaluated base SHA to remain current.

Publication rechecks the captured scope and physical predecessor, then reads back the receipt.
Confirm an explicit withdrawal before stopping, reviewing or making a protected push. After
withdrawal or conflict, require fresh admission; never silently rebase. Reconcile ambiguous writes
only by exact operation ID and payload.

A changed head cannot use its predecessor's receipt. For the reviewed lane, the gate also
compares the receipt timestamp with the latest reopen, force-push, head deletion or head restore
in the PR's GitHub timeline. This covers a reopened PR at the same SHA and a branch returning to a
previously reviewed SHA. A receipt must be strictly newer than the event. Unreadable history holds
the PR. This rule is checked during evaluation and again before landing; it does not depend on
an event-triggered write.

Explicit withdrawal is still needed to stop an unchanged PR without a lifecycle event. Prior
withdrawals keep their effect. The next evaluation can remove a stale `reviewed` hint if no
current receipt supports it. The write uses a separate `pull-requests: write` token and
rechecks the PR and receipt first. The hint is not removed at push time and never authorizes
a merge.

Readers paginate all authenticated records, across heads and lanes. Match numeric operator
IDs or both App and bot IDs; the machine grant lane also requires the Dependabot PR author.
GraphQL proves identity, repository and PR association, and no edit for the selected record
and each skipped event withdrawal. Invalid scope, malformed or edited records, duplicate
operations, missing predecessors and incomplete reads hold. Ordinary comments and untrusted
copies are not receipts.

After fresh checks, landing rechecks the exact receipt. A replacement needs new evaluation.
Workflow completions, protocol comments, integration-branch pushes, statuses and default-ref
dispatch can wake the gate. Jobs use default-branch code and policy and fetch PR facts from GitHub,
without producer artefacts or PR code.

Initial evaluation checks admission before quality: an unadmitted PR is reported with its authorization reason, not a green quality verdict. Admitted PRs receive the complete quality assessment. At landing, fresh quality precedes the final fresh authorization read and exact-receipt comparison.

The [wakeup contract](./testing/ops-model.md#merge-wakeup-contract) describes which completions
trigger evaluation and how to recover from missed delivery. Evaluations without candidates
mint no merge token; default-ref dispatch retains the configured-App mint diagnostic even with
none. Neither wakeup nor mint proves admission.

## Holds, repair and residual risk

- Inspect the current PR, head, scope, issuer configuration, comment stream and API errors. Repair missing permissions or invalid variables; a failed withdrawal is not a confirmed disarm. After a confirmed withdrawal, perform fresh source admission and explicit reissue for the current head. Do not delete a denial to restore authority.
- Assess [API capacity](./testing/ops-model.md#merge-wakeup-contract) per repository before admission or rollout. A rate-limit error or budget overrun calls for holding new admissions and an operator-approved containment or rollback decision. Disabling automation or limiting wakeups is separately authorized mitigation with manual recovery, not a correction; a rollback must retain admission, revocation and required-check success.
- Append-only is a publisher contract, not immutable GitHub storage: trusted deletion or editing away of history can remove evidence of a withdrawal. The reviewed lane also relies on the lifecycle history returned by GitHub.
- The [merge residual](./testing/ops-model.md#merge-residual-github-free-private) covers writes outside the gate after its final base read, older definitions and GitHub Free private limits.

## Workflow consumers and operations

- `merge-on-green.yml`: evaluates current receipts and checks on `workflow_run` and other trusted
  wakeups; separately scoped App tokens land a merge and remove stale `reviewed` hints.
- `dependabot-automerge.yml`: after the first `CI` pull-request run completes, verifies and
  captures the current Dependabot head and base, then runs the guard before issuing a receipt.
- `deploy-gate.yml`: uses the CI App for a separately decided deploy-branch promotion.
- `staging-pin.yml`: checks the push sender against required `HEAD_AUTH_BOT_USER_ID`
  before checkout.
- `dependabot-alert-slack.yml`: optional security PR notification after the same `CI` completion;
  the manual dispatch reads Dependabot alerts with `GITHUB_TOKEN`, not an App token.

Public Products that inherit these workflows do not need an Actions policy exception for
`pull_request_target`. Standard App, repository Actions secrets and variables still apply.
GitHub documents that [a `workflow_run` receiver can use secrets and write tokens](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
even when the source run could not, including a Dependabot `pull_request` run. Keep credentials
in repository Actions secrets; do not copy them into Dependabot secrets for these workflows.

For a new Product, follow [the consumer contract](./product-consumer-contract.md) and [start-product playbook](./playbooks/start-product.md); configure the recommended target-only App, or an explicitly approved shared installation, with repository-level credentials rather than editing inherited Kit workflows. For rotation, generate a new key for that App, update every intended reader in the approved scope, verify the new mints under separately authorized conditions, then revoke the old key. A partial or unverified rotation is not complete.

For an authorized smoke exercise, record the PR and exact head, independent review, applicable green checks, selected receipt, run and observed mint/merge outcome without exposing secrets. A skipped mint is not a successful mint; a successful mint alone proves neither authorization nor live enforcement. No smoke exercise is performed by this runbook.

## Related

- Environments (product git staging/main → Wrangler → CF; kit HEAD is `main` only): [`docs/kit/environments.md`](./environments.md)
- Cloudflare deploy (account-agnostic + local profile): [`docs/kit/deploy-cloudflare.md`](./deploy-cloudflare.md)
- Product start playbook: [`docs/kit/playbooks/start-product.md`](./playbooks/start-product.md)
