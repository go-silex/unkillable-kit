# Contributing

Thanks for your interest in the Unkillable Kit (`go-silex/unkillable-kit`). Kit-owned work is under the [MIT License](docs/kit/licenses/MIT.txt), copyright UnkillableCompanies. These rules govern this repository and every GitHub issue, pull request and comment write about the Kit.

The private Kit source and its history stay private: never copy them, or historical issues, into this repository. Changing repository visibility or exposure is a separate, authorized operator step.

**Security reports go by email to [team@unkillablecompanies.com](mailto:team@unkillablecompanies.com).** Follow [SECURITY.md](SECURITY.md). A vulnerability does not belong in a public issue, pull request or discussion.

## Permissions

| Action                                                | Who                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Fork, clone, and push branches to a fork you control  | Anyone                                                                                                                   |
| Open an issue on `go-silex/unkillable-kit`            | Anyone, while Issues stay enabled. An outsider stays limited to issues until a maintainer explicitly grants write access |
| Open a pull request against `go-silex/unkillable-kit` | Write, maintain or admin, when a maintainer limits pull requests to collaborators; otherwise GitHub's default applies    |
| Push or merge a branch of `go-silex/unkillable-kit`   | That same grant, or merge automation, subject to the protections the repository actually enforces                        |

Keep Issues enabled. The pull-request limit is the GitHub setting **Settings → General → Features → Pull requests → Collaborators only**; this file does not turn it on and creates no branch protection or ruleset.
There is no pull-request-only role: write access to open pull requests also grants branch push and merge, except where an enforced protection withholds them → [merge residual](docs/kit/testing/ops-model.md#merge-residual-github-free-private).
Merge automation follows a current [exact-head authorization](docs/kit/ci-app-setup.md#reviewed-head-authorization) receipt; the [shared-App owner exception](docs/kit/ci-app-setup.md#shared-app-owner-exception) lives in the same file.
Labels, including `reviewed` and `deps-automerge`, are hints, not authorization. External issue or pull-request authorship grants no merge authority.

## Set up and verify

Follow the [README quickstart](README.md#quickstart): Bun, Node.js and `bun install`, which installs the Lefthook Git hooks unless `core.hooksPath` is already set. Then, while you work:

```bash
bun run lint
bun run typecheck
bun run --filter <workspace> test   # the workspaces you changed and their consumers
bun run doc:check                   # when you touch Markdown
```

The pre-push hook runs the full gate (`bun run validate:full`) when a push has changes to validate, and CI runs it again. Keep hooks enabled. The [testing strategy](docs/kit/testing.md) owns the doctrine; do not copy the gate's step list into a pull request or an issue.

## Working with an AI coding assistant

[AGENTS.md](AGENTS.md) holds the repository rules and is the only instruction file for AI coding assistants; no plugin or extra configuration is needed. Read it before changing Kit-owned paths. Some assistants load it automatically. If yours does not, start the session by asking it to read `AGENTS.md` before it edits anything.

## Commits and pull requests

- Commit messages and pull-request titles follow Conventional Commits, `type(scope): subject`. The optional scope names a module, never an issue number.
- Write issue and pull-request references as `owner/repo#N` or a full URL: a bare `#N` is ambiguous because Kit text is read in repositories that number issues independently. Hooks and `bun run doc:check` reject bare references.
- Fill in the pull-request template; a linked issue closes with `Closes owner/repo#N`.
- The development and review procedure is [dev-process.md](docs/kit/processes/dev-process.md). Maintainers release with the [Kit release procedure](docs/kit/processes/release.md).

## Issues

Use the bug or feature form for an ordinary report; blank issues stay enabled. Never file a security report through either form.
Issue creation, triage fields and relations go through the writer in [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md); this file adds no second writer. A public reporter may still open an issue; the form reminder does not replace the writer's final-payload review when an agent writes.

## Public-safe publication

Write the final public-safe payload. A private draft, a prompt or a form field is not a holding area for material that must stay unpublished.

A public-safe payload:

- states the defect or change in Kit terms
- includes only a minimal sanitized reproduction
- omits raw logs, client data, private operational inventory and secret values. Client data includes the names of private Products and their clients, and any reference to a private Product repository: its `owner/repo`, a qualified issue or pull-request reference, or a link. Describe the change in Kit terms without identifying them
- may include an App or User identifier; those identifiers are not automatically secrets

Initial vulnerability reports go only to the email in [SECURITY.md](SECURITY.md). A later public mention follows that file.

### Final-payload review

Before creating or editing an issue, a comment or a pull-request description, keep every final outgoing title, body and comment part in a local file and review it. The submitting human or agent checks semantic confidentiality and rewrites anything that is not public-safe; there is no extra human sign-off for each issue. Security-report details stay in the private disclosure channel.

A trusted secret scanner may add a best-effort check of those final drafts. Disable provider verification and automatic updates, inspect results privately, and never paste a scanner match into GitHub. A finding stops publication. An unavailable scan or a clean exit is not permission to skip the semantic review.

TruffleHog and Gitleaks can silently skip content they classify as a file format; a clean scan does not prove that every outgoing byte was checked or that the text is public-safe. Attachments, linked content and credential-free confidential prose need the same semantic review.

This protection is documentary and best-effort, not an automatic publication gate. No new publication command, scanner dependency, native adapter or plugin gate is provided, and existing issue, pull-request and comment writers are unchanged. Direct `gh` and browser writes are not intercepted; forms and checklists are reminders, and GitHub secret scanning detects supported secrets only after publication.
