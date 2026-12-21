---
title: 'ADR-0009 — Kit/Product ownership zones: namespaces, root files, workflows and inheritance marker'
status: accepted
normative: true
date: 2026-08-21
amended: 2026-11-30
axial: false
summary: 'Kit/product ownership zones and inheritance marker'
---

# ADR-0009 — Kit/Product ownership zones

Zero-edit answers whether a product patched kit paths since its last inherit. It does not answer whether `upstream/main` is fetched. The parent is the merged commit recorded in the marker. GitHub loads only flat `.github/workflows`. Root manifests cannot move under `config/kit/`.

## Decision

**D1.** `{config,scripts,docs}/kit/**` is protected. `…/product/**` is product-owned. Anything else under those trees fails inventory, except exact tool-mandated paths. There is no "rest of config is product". Those three roots only. Kit SQL bytes are `packages/db/kit-schema/` ([ADR-0027](./0027-product-omits-kit-apps.md) D9). Executables go to `scripts/{kit,product}/`; policy to `config/{kit,product}/`. Invoke sites do not honor a product `QG_FILE_*` / `QG_FOLDER_*` pin. A tool-mandated path must be listed exactly in `tool_mandated_paths` and `protected_files`. The only entry is `docs/agents/issue-tracker.md`.

**D2.** `packages/` is kit. Kit apps are exactly the `apps/<name>/` entries of `protected_prefixes`. Every other `apps/` directory is a product app. Retiring an app is one list edit. Omitting an App that `omittable_apps` names is [ADR-0027](./0027-product-omits-kit-apps.md): zero-edit accepts only deletion of inherited paths under that prefix. An undeclared deletion stays forbidden. `tooling/` is kit-owned. `tools/` stays empty; any entry fails closed.

**D3.** `product-*.yml` and `product-*.yaml` are product workflows. Every other tracked workflow must be in `protected_files`. Root kit surfaces stay on that list. This ADR never protects a path by itself. The list shrinks only after a namespace move or an explicit product-ownership decision. Keep `bunfig.toml`, `knip.ts`, `pnpm-workspace.yaml`, `.nvmrc` and `commitlint.config.{js,cjs,mjs,ts}`: each is auto-discovered or pinned, so a product copy would silently win. `bun.lock` stays co-owned. `.dev/stack.yml` is product-owned. `check-stack-contract` refuses weakening pinned review, landing and command fields; additive keys stay free. API-only replaces `frontend` with `frontend: null`. The check does not attest baseline provenance. Products must not reintroduce `.semctx/`, `semctx.yml`, `semctx-working-empty` or a root `CONTEXT.md`.

`lefthook.yml` and `.lefthook/` are protected. Wrappers delegate to `scripts/kit/` and run on the default branch. Annotated tags are checked against the tagged commit, not the tag object. Products must not fork kit hooks, including a local overlay. Undetected does not mean permitted. CI, `secret-scan.yml` and write ACLs back up gates hooks can skip. Commit-message rules have no CI backstop.

Content-bound customization requires an externally fixed path, a kit renderer of all permitted bytes, and an exact zero-edit compare. Each path needs an amendment. The only path is `.github/dependabot.yml`, replaced only by `configure-product-dependabot.ts`: nonempty Bun-only scan of tracked product `apps/*/package.json` outside protected paths, explicit directories, inherited cooldown. Never root manifests or inherited workflows. `.github/dependabot.yaml` is forbidden. Arbitrary YAML, disabled scans and stale inventories fail. `directories` / `exclude-paths` are not a lock boundary. Limits: [consumer contract](../../product-consumer-contract.md#product-dependabot-configuration). Manual updates: [testing](../../testing.md).

**D4.** `config/product/inheritance.json` is `{ "version": 1, "upstreamCommit": "<full SHA of the parent tip actually merged>" }`. Kit and allowlisted mirrors have no marker. The checker requires that SHA locally and as an ancestor of `HEAD`. Shallow clones fail closed. Never `upstream/main`, never auto-fetch, never `ZERO_EDIT_BASE_REF`, never `docs/product/kit-baseline`. The marker is self-declared and does not prove provenance. Refuse a base whose ancestry added the marker (`git log --full-history -m --no-renames --diff-filter=A`). Day-0 pins, re-inherit and mirror children stay accepted. `stack-contract:check` uses the same rule. Accepted residual: a pre-marker base, a branch forked before introduction, history rewrite, forged author dates. `exception_expiry` is `{ max_days: 90, effective_from: "2026-10-03" }`. Grants on or after that date cap at 90 days after the grant day (author date of the commit that last extended `expires`, or today if uncommitted). Earlier exceptions stay until their own `expires`.

**D5.** Marker and non-allowlisted origin → `product`. No marker and allowlisted origin (kit or declared mirror) → `kit`. Marker on an allowlisted origin, or no marker on an unknown origin, is an error. Never silent kit. Mirrors are explicit `kit_origin_allowlist` entries. `ZERO_EDIT_MODE` is forbidden except a harness with an explicit test sentinel.

**D6.** Every tracked path under the three trees is `kit/` or `product/`, except tool-mandated paths. Every workflow is classified. Misplaced kit content under `product/` is review, not this gate.

**D7.** Zones: `config/kit/zero-edit-zones.json`. Exceptions: `config/product/zero-edit-exceptions.json`. Marker and checker as named above. Contract: [product-consumer-contract.md](../../product-consumer-contract.md). Omissions: `config/product/omitted-kit-apps.json`.

**D8.** Kit mode on a mirror does not prove parity with kit HEAD. Products pin the tip they merged.

## Rejected

Product islands under a kit root; a `tools/` polarity root; root façades; renaming workflows to `kit-`; free Dependabot YAML; tracking-ref or CI-only bases.
