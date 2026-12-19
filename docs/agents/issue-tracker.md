# Issue tracker: GitHub

Issues and specs for this repository live as GitHub issues in the repository behind `origin`.
`gh` does not infer that on its own: with no default set it ranks a remote named `upstream`
ahead of `origin`, so a product clone (which has both) must run `gh repo set-default
<org>/<product>` once per clone. This file names no repository, so a product inherits it
unchanged: it is a kit surface (`tool_mandated_paths` +
`protected_files` in `config/kit/zero-edit-zones.json`, ADR-0009 D1 amendment) and a product
never edits it.

**Product additions** — extra label families, lanes, external-tracker mirrors — live in
`docs/product/issue-tracker.md`. Read it too when it exists; it extends this contract and never
overrides the writer, the tier or the relations below.

`issue-triage init` and `/feature init` keep this file: an existing contract is authoritative
(`contract: keep-existing`, byte-identical after a run). `issue-triage init` creates any missing
label from [Labels](#labels) in the colour listed there.

## Writer

Every issue write goes through the `issue-triage` skill (`issue-triage:issue-triage`): creation,
`size:`, priority, type, and every relation.

Never `gh issue create`. Never a `Blocked by:` line in a body — it is invisible to
`gh issue view` and to the frontier query. If the skill is unavailable, stop and say so; do not
fall back to `gh issue create` for anything carrying a relation or a tier.

Before any write, apply [Public-safe publication](../../CONTRIBUTING.md#public-safe-publication) to every final title, body and comment part. The submitting human or agent performs the semantic confidentiality review; there is no extra human sign-off for each issue.

Existing-tool scanning is an additional best-effort check, not proof that the text is safe. No automatic publication gate or new scanner command is installed. `issue-triage` remains the only issue writer; do not add a wrapper or a second writer. Direct `gh` and browser writes remain subject to the same review.

Reads use `gh`:

- **Read an issue**: `gh issue view <number> --comments`, and fetch labels.
- **List issues**: `gh issue list --state open --limit 500 --json number,title,body,labels,comments`
  with the filters the question needs (the default stops at 30).
- **Comment**: `gh issue comment <number> --body-file <file>`. A comment is not a relation and not
  a label.
- **Close**: comment first with `--body-file`, then `gh issue close <number>`, once the work is
  done. Text you did not write never goes on a command line. Do not close as a substitute for a
  missing relation.

## Pull requests as a triage surface

**PRs as a request surface: no.** A pull request is the landing surface, not an intake queue. Merge follows a current exact-head authorization receipt plus the maintained checks. The `reviewed` and `deps-automerge` labels are hints, not authorization. See [`docs/kit/testing.md`](../kit/testing/ops-model.md) § _Merge residual_ and [`docs/kit/ci-app-setup.md`](../kit/ci-app-setup.md).

## When a skill says "publish to the issue tracker"

Create a GitHub issue through `issue-triage`, with a `size:` label and the relations the work
implies. When an issue already tracks the subject, amend that issue instead of publishing a
second one.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.

## Labels

The triage vocabulary is exactly these eight labels (`reviewed`, `deps-automerge`, and type labels are separate,
below). They are not authorization. `issue-triage` exits 1 on a label the repository does not carry, so a clone without them
cannot be triaged. This table is the only list of their names and colours; create them once per
repository (kit and every product). `size:` is the only source of the review tier — see
[Tier](#tier).

| Role        | Label         | Colour   |
| ----------- | ------------- | -------- |
| Size / tier | `size:S`      | `bfd4f2` |
| Size / tier | `size:M`      | `fbca04` |
| Size / tier | `size:L`      | `d93f0b` |
| Size / tier | `size:XL`     | `b60205` |
| Priority    | `P0-critical` | `b60205` |
| Priority    | `P1-high`     | `d93f0b` |
| Priority    | `P2-medium`   | `fbca04` |
| Priority    | `P3-low`      | `0e8a16` |

```bash
gh label create 'size:S' --color bfd4f2 --force
gh label create 'size:M' --color fbca04 --force
gh label create 'size:L' --color d93f0b --force
gh label create 'size:XL' --color b60205 --force
gh label create 'P0-critical' --color b60205 --force
gh label create 'P1-high' --color d93f0b --force
gh label create 'P2-medium' --color fbca04 --force
gh label create 'P3-low' --color 0e8a16 --force
```

Type is a GitHub issue type written by `issue-triage --type` (`feat`, `fix`, `docs`, `chore`,
`ci`, `refactor`, …), not a label. Any other label family — for example labels mirrored from an
external tracker — is a product surface, not this vocabulary: never use it in place of `size:` or
`P0-critical`. `reviewed` and `deps-automerge` are label hints, not triage and not authorization.

## Tier

The `size:` label is the **only** source of the review tier τ. Do not infer τ from the diff size,
the issue title, or a spec file.

| Label     | τ   | κ    | What it costs                                                                                                                                                                                                                               |
| --------- | --- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `size:S`  | S   | 1–3  | No SC→Test matrix or decision brief. One independent reviewer, at most one round.                                                                                                                                                           |
| `size:M`  | M   | 4–6  | SC→Test matrix in the PR body; native `/feature` writes the decision brief. One independent reviewer, at most two rounds.                                                                                                                   |
| `size:L`  | L   | 7    | Same as M. One independent reviewer plus one targeted reviewer per affected risk axis: authentication and authorization, Organization isolation, migrations, and external effects (real sends, payments, production). At most three rounds. |
| `size:XL` | XL  | 8–10 | Never implemented. Before any branch or worktree, split into child issues of at most L with `issue-triage create --parent "#N"`. The XL issue stays the parent and is never delivered itself.                                               |

Review rules for all tiers:

1. Review starts on the draft PR head, never on plans, slices, candidates, local diffs or claims before the PR exists. An open framing decision goes to the operator (`grilling`) or `codebase-design`, not a reviewer.
2. The reviewer checks the diff against the issue's acceptance criteria, not the framing.
3. A round is one full review of a head by the tier's reviewers, followed by its corrections.
4. After corrections, the same reviewers run a closing check: read only the delta since the reviewed head, confirm every blocking finding is fixed, and bind their verdict to the new head. This is not a new round unless the delta leaves or introduces a blocking defect. Non-blocking remarks become known limits or follow-up issues, not another fix loop.
5. Write a witness (falsifying) test only for a blocking finding that can occur in normal use.
6. The round counter belongs to the PR; renaming or re-prefixing rounds does not reset it. At the tier's bound, stop for the operator unless the manual path below permits continuation. The operator decides whether to redesign, split, abandon, or merge with an explicitly accepted and recorded risk exception.
7. R-advisor, elon and R-architect run only when the operator explicitly asks.

**Manual review budget.** Record the budget (`strict` or `bounded`) before the first review.
The tier limits are initial; the closing check still applies. Revisions, splits and replacements
keep the frozen budget, prior attempts and remaining allowance. A budget grants no authority.

- In manual OMP reviews, follow `review-loop` for the budget and remaining allowance. Session
  autonomy requires native consent. Beyond the tier limit, continue only with a diagnosed
  technical correction within the existing mandate and active, revocable delegation.
- Outside OMP, use `strict` unless the operator explicitly delegates technical decisions for
  a new `bounded` review. With that revocable delegation active, diagnose and verify one
  in-mandate technical redesign at the limit. If it blocks, diagnose afresh; the delegate
  may confirm at most one further technical correction before it is applied.

For each continuation, record the blocking invariant, the evidence for the cause and why the
design addresses it. Run a regression case that fails before and passes after, then obtain
independent verification on the resulting exact head. Stop for the operator if delegation is
absent or revoked, the allowance is exhausted and a blocker remains, or the proposal changes
scope, acceptance criteria or accepted risk. Only the operator can decide those changes or any
further extension; the frozen budget is not changed retroactively.

This path adds no automatic retries and changes no approval, CI, admission or merge
requirement. It does not re-arm exhausted admission.

No `size:` label → τ = `M`, and say so out loud: a silent default is the failure
`issue-triage` exists to prevent. The tier is derived from the body by the κ rubric in
`issue-triage`; κ is advisory, the label is the record. A body edit that changes a κ input
(scope, acceptance, unknowns) re-opens the tier: re-assert it with `issue-triage set`, or say in a
comment that it is unchanged.

## Relations

Ticket links are native GitHub relations, written only by `issue-triage`:

- **Parent / child**: `--parent "#E"`. Planned decomposition (epic → phase) is parent/child.
- **Blocked-by**: `--blocked-by "#N"`. The frontier reads
  `GET /repos/{owner}/{repo}/issues/{n}/dependencies/blocked_by` and counts **open** blockers. Do
  not trust `issue_dependencies_summary.blocked_by` in the turn that wrote the edge — that counter
  lags.
- **Cross-repository**: `OWNER/REPO#N`, never a bare `#N`, when the other end lives elsewhere.

A `Blocked by:` line in the body is not a relation.

## Wayfinding operations

`wayfinder` uses one map issue and native child issues as decision tickets.

- **Map**: create it through `issue-triage create --label wayfinder:map --size S`. A published
  map always carries a `size:` label and this body shape:

  ```markdown
  ## Destination

  ## Notes

  ## Decisions so far

  ## Not yet specified

  ## Out of scope
  ```

- **Child ticket**: create it through `issue-triage create --parent <map> --label
  wayfinder:<type>`, where `<type>` is `research`, `prototype`, `grilling`, or `task`. Assign a
  claimed ticket to the developer driving it.
- **Blocking**: write only the native relation through `issue-triage set <child> --blocked-by
  <blocker>`; never add a `Blocked by:` body line.
- **Frontier**: query the map's open children with `GET
  /repos/{owner}/{repo}/issues/{map}/sub_issues`. Exclude children with an open blocker from `GET
  /repos/{owner}/{repo}/issues/{child}/dependencies/blocked_by` (never
  `issue_dependencies_summary` in the turn that wrote the edge), and those with an assignee. The
  first remaining child in map order wins.
- **Claim**: `gh issue edit <number> --add-assignee @me`.
- **Resolve**: `gh issue comment <number> --body-file <file>`, then `gh issue close <number>`,
  then add a gist and link to the map's **Decisions so far** through `issue-triage set <map>
  --body-file <file>`.

Wayfinding labels are not triage vocabulary and never replace `size:` or priority:

| Wayfinding label      | Colour   |
| --------------------- | -------- |
| `wayfinder:map`       | `5319e7` |
| `wayfinder:research`  | `c5def5` |
| `wayfinder:grilling`  | `d4c5f9` |
| `wayfinder:prototype` | `fef2c0` |
| `wayfinder:task`      | `e4e669` |

```bash
gh label create 'wayfinder:map' --color 5319e7 --force
gh label create 'wayfinder:research' --color c5def5 --force
gh label create 'wayfinder:grilling' --color d4c5f9 --force
gh label create 'wayfinder:prototype' --color fef2c0 --force
gh label create 'wayfinder:task' --color e4e669 --force
```

## Deferred follow-ups are siblings

A follow-up deferred out of issue A is a **sibling** of A under their shared parent, blocked-by A
— never a child of A. This keeps the epic's fan-out flat instead of building a nested cascade.
Planned decomposition (epic → phase) _is_ parent/child; post-hoc deferral is not.

Create that sibling through `issue-triage`, with `--parent` set to A's parent (omit it when A has
none) and `--blocked-by` set to A. Never `--parent` A.

GitHub shares one number space across issues and PRs, so a bare issue number may be either: resolve with
`gh pr view 42` and fall back to `gh issue view 42`.
