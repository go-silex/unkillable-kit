# Dependabot — version updates vs CVE / security

## Two channels

|             | Version updates                                          | Vulnerability alerts and remediation                                                 |
| ----------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Config      | [`.github/dependabot.yml`](../../.github/dependabot.yml) | Repository Dependabot alerts; security-update settings only for supported ecosystems |
| Bun support | **Yes**, text `bun.lock` (not `npm` / `bun.lockb`)       | **No native Bun security-update PRs**                                                |
| Cadence     | Weekly (Mon), cooldown: patch/minor 3d, major 7d         | Review available alerts/advisories; fix through the manifest owner's reviewed update |
| Output      | Version-update PR                                        | Alert when GitHub can identify the dependency; no promise of a Bun security PR       |

[GitHub's current ecosystem table](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories#bun)
lists Bun version updates, but **not security updates**. Keep alerts enabled;
enabling the security-update setting cannot add unsupported Bun coverage. `cooldown` only controls
version updates, not the supported ecosystems' security updates.

`package-ecosystem: npm` does not own `bun.lock`. Those PRs fail CI at `bun install --frozen-lockfile` before the suite runs.

## Kit and Product ownership

Ownership follows the **manifest path**, not a dependency's name. A dependency used by both a Package and a Product App can have different reviewed ranges and resolutions.

| Update                                                                     | Route                                                                                                                        |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Root `package.json`, `packages/*`, Example Apps or inherited workflow pins | Update and review in the Kit, then inherit into the Product                                                                  |
| `apps/<product>-*/package.json`                                            | Update in the Product; keep every protected manifest unchanged                                                               |
| Shared `bun.lock`                                                          | Review the **entire** diff, including all workspaces and transitives; never transplant the Kit lock over Product resolutions |

The Kit scans root Bun and Actions; the [Product scan](./product-consumer-contract.md#product-dependabot-configuration)
scans Apps only. Review Product workflow pins locally.

`directories` limits scanning, not Bun mutations. Hold PRs that change another owner's resolutions.

Need a Kit-shared security fix before release? Land the bump in the Kit first, then inherit it.

Manual route for Product-only dependencies:

1. Update only the owning App using the pinned Bun. Never replace the shared lock wholesale.
2. Review all manifests and `bun.lock`; run `bun run zero-edit`, `bun run lock-ranges:check`,
   and `bun install --frozen-lockfile --minimum-release-age 0`.
3. Run the whole-lock dependency guard and applicable gates. Obtain independent review and
   ordinary current-head authorization, not bot-signature admission.

Do not disable alerts, remove the lock, relax supply-chain checks, or add a permanent zero-edit exception to rescue a cross-owner bump.

### Ignored version updates

Kit registry names ignore three version `update-types`, not `versions` (which affects security
updates). Kit upgrades refresh the list; Product-only names keep weekly PRs.
The generator accepts only `workspace:` specs or `N.N.N` with an optional single prefix (`^`, `~`,
`>=`, `<=`, `>`, `<`, `=`), prerelease and build metadata (no archive suffixes), and only literal
relative workspace directories or `<dir>/*` (path segments match `[A-Za-z0-9_-][A-Za-z0-9._-]*`);
other forms are refused.
Record `@dependabot ignore …` comments; change shared policy in the Kit renderer.

`trufflesecurity/trufflehog` (all version updates, `github-actions`): Pin SSoT is
`config/kit/trufflehog.version`. CI runs the shared script, not the action;
`scripts/kit/trufflehog-check.ts --assert-pin` requires zero action `uses:` lines to prevent
the unsafe range walk from returning. Update the version, release archive and extracted binary
hashes for every supported target, historical `action_sha` metadata and workflow version
annotation together. A security PR for the action cannot land on its own; close it and update
the SSoT instead. The alert remains in the Security tab.

Kit maintainers removed the temporary Markdown version hold after real-document formatting and
idempotence checks with Biome 2.6.7, with one accepted layout change: fenced code following text in
two ordered lists makes those lists loose. Text, links, code and item order remain unchanged, but
rendered paragraph spacing changes. Future tight lists containing adjacent fenced blocks can
likewise become loose when the staged formatter runs; review those diffs.

### Excluded from the group: `wrangler` (own PR, operator-authorized merge)

`wrangler` is not ignored: every update, including a manually prepared security fix, gets its own PR outside `bun-dependencies`, and the guard withholds it with `REGENERATE_TYPES`. Every Worker App that commits `src/worker-configuration.d.ts` regenerates it with each bump; the Kit Apps' `typecheck` runs `wrangler types --check`.

Kit route: a maintainer replaces the Dependabot PR with a branch from `main`; Dependabot's lock drops row metadata ([below](#bun-updates-that-drop-lock-metadata)). A Product inherits the Kit Apps' bump; its own Worker Apps follow the [Product-only route](#kit-and-product-ownership), with caps in `config/product/file_exemptions.txt`.

Set `BRANCH` to a name no earlier pull request used, for example `chore/deps-wrangler-4.176.0`:
with a reused name, the merge gate can hold on the `ci` check skipped while the pull request was a draft.
Then run:

```bash
test -z "$(git status --porcelain)" && git fetch origin &&
  git switch --no-track -c "${BRANCH:?Set BRANCH}" origin/main &&
  git grep -l '"wrangler"' -- '*package.json'
```

If that succeeds, set the Dependabot range in each listed manifest, then run in the same shell:

```bash
(
  set -e
  [ "$(git branch --show-current)" = "${BRANCH:?Set BRANCH}" ]
  git diff --quiet origin/main -- bun.lock
  [ "bun@$(bun --version)" = "$(jq -er .packageManager package.json)" ]
  bun install
  decls=$(git ls-files -- '*/src/worker-configuration.d.ts')
  [ -n "$decls" ]
  for decl in $decls; do
    (cd "${decl%/src/worker-configuration.d.ts}" && bun run types)
  done
  wc -l $decls
)
```

Every listed declaration has a row in `config/kit/file_exemptions.txt`. Set its cap to the printed
line count and its Wrangler version to the one `bun.lock` now resolves, then run
`bun run quality-gates:check`.

Under `## Unreleased`, in `### Dependencies` of `CHANGELOG.md`, add an entry starting
`- Update Wrangler to <version> with regenerated Worker declarations for every Kit Worker`, with the
issue reference and what the new declarations add or remove, and any upload or configuration
change. Follow it with this Product action, unchanged:

```text
- **Product action:** If a Product Worker App commits its Wrangler declarations and checks them
  with `wrangler types --check`, run `bun run types` in that App after the upgrade and commit the
  result. Apps scaffolded by the Kit generate their declarations before each `typecheck`.
```

Bun may pick a newer version the range and age gate admit. Review the full diff and push; pre-push `validate:full` includes `lock-provenance:check`. Then current-head proof, independent review and normal authorized landing (never add `reviewed`); close the replaced Dependabot PR.

`bun run types` runs `wrangler types` under Node; never run `bunx --bun wrangler types`, which can corrupt the declarations.

### Bun updates that drop lock metadata

The [Dependabot image](https://github.com/dependabot/dependabot-core/blob/main/bun/Dockerfile)
pinned Bun 1.4.2 when checked. Locally it dropped `"trustedDependencies": []`
(go-silex/unkillable-kit#134) and `libc` / `hasInstallScript` from rows it rewrote.
`lock-provenance:check` requires an explicit `trustedDependencies` array in `package.json`;
an absent key in `bun.lock` is treated as `[]`. For lock rows checked against the registry,
missing `libc` or `hasInstallScript` fails only when the registry projection expects the field.
Products may omit those fields for IDs already known at the base, or when no base lock is
available; the Kit has no such exception (go-silex/unkillable-kit#330). Regenerate rejected rows
from the base lock before landing.

Confirm [explicit withdrawal](./ci-app-setup.md#reviewed-head-authorization) of any live grant
and rebase the PR on `main` (`@dependabot rebase`). Set `PR_NUMBER` and run:

```bash
test -z "$(git status --porcelain)" && gh pr checkout "${PR_NUMBER:?Set PR_NUMBER}" &&
  git fetch origin +main:refs/remotes/origin/main &&
  git merge-base --is-ancestor origin/main HEAD &&
  [ "bun@$(bun --version)" = "$(jq -er .packageManager package.json)" ] &&
  git checkout origin/main -- bun.lock && bun install &&
  git commit --only -m "chore(deps): regenerate Bun lockfile" -- bun.lock && git push
```

Pre-push checks the commit. Bun may pick a newer version the range and age gate admit.
The commit triggers `FOREIGN_COMMIT`: get current-head proof and independent review of the
**full** lock diff, then fresh admission by normal authorized landing; never add `reviewed`.

## Automatic authorization

- The existing native or manual review admission issues a head-bound reviewed receipt; `reviewed` and `deps-automerge` labels are only hints, not authorization.
- Machine admission requires configured numeric IDs and verified Dependabot patch/minor commits. No majors or `wrangler` bumps. A human reviews session cookie signing and `getSession` for `better-auth` and `@better-auth/*`, including mixed updates.
- Automatic admission reads the ownership policy from the same trusted checkout as the guard code
  and the Product identity at captured merge-base, base and head. A protected manifest or inherited
  workflow change in a Product is withheld, even if zero-edit has an active exception. Product-owned
  workflow pin changes retain the action integrity checks; unclassified workflow names are withheld.
  Unreadable policy, ambiguous identity or identity transitions withhold rather than granting
  authorization. After an upstream merge changes the marker, open Dependabot PRs need a rebase and
  fresh evaluation.
- Dependabot Auto-merge wakes on the first attempt of a completed `CI` `pull_request` run. The
  receiver rereads the source run, identifies one same-repository PR for its branch, and verifies
  the current head and numeric Dependabot author. An advanced head or ambiguous PR association
  cannot issue a receipt. The base is the one read and verified at capture, not a workflow payload
  field. No source-run files are used.
- The workflow records a withdrawal against that scope before running the guard. If the scope
  or predecessor changes before publication, the run cannot grant. A new head or a changed
  Dependabot baseline needs a fresh first-attempt CI wakeup; rerunning the old CI attempt is
  not a substitute. Merge on Green independently requires current green checks.
- Selection uses the newest authenticated record over the whole PR stream, not a label or a filtered matching head. See [CI App setup](./ci-app-setup.md#reviewed-head-authorization) for issuer, predecessor, edit-proof and failure rules.

## Install-time layers

Both are in the tree, so they bind every install path (CI, Workers Builds, worktrees, an agent's `bun add`).

- **Age gate:** [`bunfig.toml`](../../bunfig.toml) sets `[install] minimumReleaseAge = 259200`
  (3 d = Dependabot `cooldown`). Ordinary resolutions gate versions under 3 d when publish
  timestamps exist: `bun add`, `bun update`, non-frozen `bun install`. Bun's
  [stability check](https://bun.com/docs/pm/cli/install#minimum-release-age) skips rapid-fix
  pairs outside the gate. Older versions and exact exemptions pass.
- **Install-script lockdown:** `package.json` `trustedDependencies: []` blocks dependency `preinstall`, `install` and `postinstall`. The field **replaces** Bun's [built-in allow list](https://bun.com/docs/pm/lifecycle#behavior-of-the-trustedDependencies-field); `[]` means none. It does not block code run by importing or executing a package.

Pinned Bun 1.4.5 does not re-check locked versions (1.4.0 did). Lock reproduction keeps
`--minimum-release-age 0` as a guard, not for new resolutions. `bun audit fix` can install a young
fix: review the resulting lock. Native dependencies needing install scripts go in the kit `package.json`
`trustedDependencies` and `config/kit/lock-policy.json`, reason in the PR; products
promote them.

### Young-version exemptions

Exempt security fixes or explicit operator decisions recorded in the PR.
Review young versions, including transitives; exempt only exact `name@version`
entries, e.g. `@scope/package@1.2.3` or `package@1.2.3-beta.1`. Bare names, ranges, tags,
`||` lists and malformed entries are forbidden. Ordinary resolutions gate unlisted young versions
when publish timestamps exist.

The PR records the exact list including transitives, why the change cannot wait, and when each
version passes the three-day gate. The Kit lists each entry, reason and `Refs:` beside it, in
`bunfig.toml`; a Product never edits it and uses `config/product/lock-policy.json`, then resolves
with Bun's one-shot `--minimum-release-age-excludes` flag. Both keys are
`minimumReleaseAgeExcludes`, checked offline. `lock-provenance:check` accepts either list and
refuses dropping the last exemption of a young locked version. Kit rows never wait in a Product.

Never use `--minimum-release-age 0` for new resolutions: it disables the gate for the entire
resolution, including transitives. The dependency guard's `TOO_YOUNG` finding still requires
appropriate review and authorization; an exemption is not automatic admission.

## Auto-merge guard

[`scripts/kit/check-deps-guard.ts`](../../scripts/kit/check-deps-guard.ts) (rules in
`scripts/kit/deps-guard/`) judges an immutable captured PR snapshot. Human mode exits `0` PASS, `2`
WITHHOLD or `1` error. Machine `--pr-evaluate` emits a bounded JSON verdict with the captured
identity and exits `0` for either ALLOW or WITHHOLD, `1` on error. Self-test:
`bun run test:deps-guard` (recorded fixtures, no network). In the Kit that suite is part of `validate:tooling`, a `kit_only` command absent from a Product. It is not part of `validate:full`. Manual examples:

```bash
bun run deps-guard -- --repo OWNER/REPO --pr <N> --repository-id <ID> --pull-request-id <ID> --head <SHA> --base <SHA> --base-ref <REF>
bun run deps-guard -- --base-lock old/bun.lock --head-lock new/bun.lock
```

PR mode requires a read token and the captured repository, PR, head and base identity; lock-only
mode checks npm rules and cannot authorize a PR. The read-only guard runs trusted captured
default-branch code and reads immutable comparison and content data, with verified commit metadata;
it does not execute PR-head code. Comparison pagination failures and the 300-file comparison cap
hold. The clean publication job accepts only an ALLOW result bound to that captured snapshot and
rechecks scope and predecessor. WITHHOLD, cancellation, malformed result or error cannot issue a
grant; the separate `<!-- kit-deps-guard -->` report comment is not admission. Remediation still
needs the appropriate existing admission, review and CI.

| Code                                                | Fires when                                                                                                                                           | Catches                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `PROVENANCE_DOWNGRADE`                              | previous version had `dist.attestations`, the new one has none                                                                                       | publish from a stolen token instead of the CI pipeline                                   |
| `PUBLISHER_CHANGE`                                  | previous `_npmUser.name` existed and differs (including removal), or both OIDC configs exist and differ; same-repository provenance can clear it     | maintainer/account takeover, hand-off, publish from an unrelated repository              |
| `NEW_INSTALL_SCRIPT` / `NEW_PACKAGE_INSTALL_SCRIPT` | a `preinstall`/`install`/`postinstall` absent from (or different in) the previous version, or in a package new to the lock                           | worm-style install payloads (also blocked at install by `trustedDependencies: []`)       |
| `TOO_YOUNG`                                         | published < cooldown ago (`bunfig.toml` value); `lock-provenance:check` also refuses a young version new to the lock on every PR                     | an update prepared outside the version scheduler, including a manual Bun security fix    |
| `NON_REGISTRY`                                      | git / github / tarball / file / non-default-registry resolution; the Root gate refuses it on every PR unless `lock-policy.json` lists it             | dependency swapped for an unreviewed source                                              |
| `INTEGRITY_CHANGED`                                 | same `name@version`, different integrity; `lock-provenance:check` refuses any new or changed row whose integrity is not the registry's               | tarball replaced under a fixed version                                                   |
| `ADVISORY`                                          | a bulk advisory matches the head version but not the selected previous version (or there is no previous version)                                     | vulnerability newly introduced by the change                                             |
| `METADATA_UNAVAILABLE`                              | the registry has no record of the version, its publish time, or the previous version                                                                 | fail closed                                                                              |
| `REGENERATE_TYPES`                                  | `wrangler` changed                                                                                                                                   | see above                                                                                |
| `ACTION_IMPOSTOR`                                   | a new pinned action SHA is not on the action repo's default branch (GitHub `compare` = behind/identical) and is not the commit of its `# vX.Y.Z` tag | fork-network impostor commit that resolves under the parent repo's URL                   |
| `ACTION_UNPINNED`                                   | a new `uses:` ref is not a 40-hex SHA                                                                                                                | floating ref sneaking in                                                                 |
| `WORKFLOW_BEYOND_PINS`                              | a touched workflow differs from base in anything but `uses:` pins                                                                                    | an actions PR smuggling a `run:` step                                                    |
| `FOREIGN_COMMIT`                                    | a PR commit is not authored by `dependabot[bot]`, committed by `web-flow`, GitHub-verified; or the PR author is not Dependabot                       | a human push onto the branch (RED-05)                                                    |
| `UNEXPECTED_FILE`                                   | a changed file is not `bun.lock`, a `package.json` or a workflow; or nothing verifiable changed                                                      | a bump PR carrying source changes                                                        |
| `KIT_PATH`                                          | a changed path is Kit-protected in a Product                                                                                                         | a root/Package/Example App manifest or inherited workflow pin updated on the wrong owner |
| `OWNERSHIP_UNAVAILABLE`                             | immutable policy or repository/Product identity is missing, malformed, unreadable or changes across the evaluated revisions                          | automatic admission without ownership evidence                                           |

For `PUBLISHER_CHANGE`, the new version's npm provenance must name the same SLSA source repository
as the previous version's own attestation, or its packument `repository` field if it has none
(`host/owner/repo`, case-insensitive). The reason distinguishes missing provenance, provenance from
another repository, an unresolvable previous repository, and an unreadable attestation (fetch
error, fail closed). An accepted change is listed under `checked`.

The npm rules compare `bun.lock` at the PR head with the merge base. They judge each `name@version`
new to the lock once, direct or transitive, and separately flag changed integrity for an existing ID.
The previous version is the highest lower registry version of the same name in the base, or the
highest registry version there if none is lower. The general diff ignores removals and relocations
of an identical ID and integrity; the Better Auth rule separately checks additions, removals and
name or version changes at each lock key.

### Residual — what no layer here catches

Malicious code in an ordinary file, published by the usual maintainer, with provenance, under the
same publisher, with no install script, and still undetected after the 3-day cooldown. Only content
scanning sees that. **Optional, human setup, not done by this repo:** install the
[Socket.dev GitHub app](https://github.com/apps/socket-security) (or an equivalent) on the
repository; it comments on dependency diffs with behavioural findings, independent of this guard.
Also unmitigated: a compromised GitHub account of an action's maintainer pushing to the default
branch (the SHA is then "on the default branch"); the 3-day cooldown is the only net there.

## Alerts and notification setup

Keep Dependabot alerts enabled and security updates enabled where supported. The optional
[Slack workflow](../../.github/workflows/dependabot-alert-slack.yml) has no schedule: every Product
inherits it, so a recurring run would announce one Kit vulnerability once per Product. To post open
alerts regularly, run one central pass over the organization, outside the Kit, in a private
repository: Actions logs of a public repository would expose private alerts
(go-silex/unkillable-kit#981). Actions has no native `dependabot_alert` trigger.

The pull-request path wakes after `CI` completes for a Dependabot PR,
reads current PR metadata from GitHub and never checks out PR code. It posts only when it finds
a recognized generated security notice; the post contains only the repository and PR link.
If there is no recognized notice, Actions logs that no post was sent. An unmarked group cannot
be confirmed this way: check the repository Security tab rather than inferring from its name.

[GitHub does not start PR CI during a merge conflict](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request).
Without CI there is no automatic Slack run. Let Dependabot resolve the conflict or request it
with `@dependabot rebase`; the first completed CI on the resulting head wakes the receiver.

The default-branch manual `workflow_dispatch` reads up to 100 open repository Dependabot alerts and
posts the list, even when it is empty. It fails without the token: use it to check Slack delivery
independently of CI. It does not replay a PR notification or verify the automatic trigger. Bun has
no native security-update PRs, so its alerts reach Slack only through that dispatch or a central
pass.

Review the repository Security tab / paginated alerts API and the relevant advisories; the guard's
registry bulk-advisory check covers changed lock versions, not continuous scanning of unchanged
dependencies. For a Bun advisory, identify the affected manifest owners, prepare the manual route
above, and escalate protected ranges or transitives requiring a Kit change to Kit maintainers before
inheritance. An urgent young fix requires an explicit reviewed age override; it is not automatically
admitted.

The automatic path serializes delivery per PR and records a bot-owned marker before posting.
A later run does not send a duplicate. Missing configuration and delivery errors are visible
in Actions and do not affect merge admission. A definitive Slack refusal releases the reservation
for an operator retry. An unconfirmed delivery keeps it; check the channel before sending
manually. A successful Actions run alone does not prove that a post was delivered.

Set both `SLACK_FLINT_BOT_TOKEN` and `SLACK_CHANNEL_BUGS_ALERT` to enable automatic PR notices.
The manual dispatch reads alerts with `GITHUB_TOKEN` and `vulnerability-alerts: read`; it needs no
GitHub App.
The automatic receiver uses Actions secrets, not Dependabot secrets. Public Products need no
override of the GitHub Actions event policy for either Dependabot workflow.

Event delivery is not an authorization guarantee. A stale label cannot replace a current receipt, and a withdrawal error must not be reported as a confirmed disarm.

## Manual checks

```bash
# Alerts API
gh api repos/kit-parent/dependabot/alerts --jq 'length'

# Enable (admin) if ever off
gh api -X PUT repos/kit-parent/vulnerability-alerts
gh api -X PUT repos/kit-parent/automated-security-fixes
```
