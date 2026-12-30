# Create a Product: day 0

Run in the [fresh dedicated clone](./start-product.md) after an operator creates the empty
Product repository. The generator only changes that clone; first push and deployment are manual.
The generator omits maintenance files and root commands named by `kit_only`. Do not delete them by hand. Optional App omission is a later declaration, not a generator flag ([consumer contract](../product-consumer-contract.md#kit-only-maintenance-tools)).

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/create-product.ts <name> \
  --origin <owner>/<repo> --accept-parent-origin --commit [--web | --web-shell] [--mcp] \
  [--design <DESIGN.md>] [--skin <directory> --skin-adapter <module.ts>] [--skip-gh-default]
```

`<name>` is a lowercase slug beginning with a letter, at most 39 characters, using letters, digits and hyphens, with no trailing hyphen. `--origin` identifies the Product, not an allowlisted Kit parent. `--accept-parent-origin` authorizes treating the current parent origin as a disposable clone; `--commit` authorizes two local commits with normal hooks and the existing Git identity. `--web` adds a web App, `--web-shell` one with a [shell](./start-product.md#web-starters). `--mcp` adds a Product-owned stdio App using `@kit/mcp` and `fastmcp`, with ping and whoami; hosted OAuth is a separate [composition decision](./start-product.md#core-vs-opt-in).

### Visual identity

Every Product gets an editable identity in `config/product/identity/`, whichever Apps it has. Both inputs are optional, can be combined and are local files kept outside the clone:

- `--design` takes a [DESIGN.md](./design-document.md). Without it, the generator writes one that sets only the display name, to `<name>`.
- `--skin` takes the materialized directory of a [local Skin](../../../scripts/kit/skin/README.md). `--skin-adapter` takes the TypeScript module that reads it: it exports `adapter`, plus `catalog` if the Skin sets bindings. The generator runs this module, so use only one you trust. It is copied to `config/product/identity/skin-adapter.ts`; write its relative imports for that location. A Skin carries data and assets: one with links or TypeScript or JavaScript files is refused.

The Document wins over the Skin, including for the display name. App and package names, Worker names and browser storage keys always come from `<name>`. The minimal web App takes its page font, text and background from the identity; the shell takes every token, the display name, and the Skin's logo and icon. An API-only Product keeps the identity for a surface [added later](./design-document.md#product-identity). No option adds an App or turns on an optional capability.

## Preflight

Run at the clone root, with a clean tree, no merge in progress, and a single independent worktree: the Git directory and common directory must coincide and `git worktree list --porcelain` must list only that worktree. The only remote must be `origin`, pointing to an allowlisted immediate parent. The inheritance marker and generated destinations must not already exist; required starters must be present. Generated paths for the selected options are checked against the canonical protected-zone inventory at path-component boundaries. The generator refuses an already-rewired Product and does not resume partial runs. Preflight failures leave the clone untouched.

Every identity file must reach the commit, with or without a supplied source: one that `.gitignore` or the exclusions of this clone or machine leave out is refused.

A supplied Document or Skin is checked last, in a temporary copy of the clone that is then removed: dependencies are installed there, both color modes and every declared context are resolved, and the pre-commit hook's checks, secret scan included, and the other repository checks that read these files run. This needs access to the package registry or a warm Bun cache, and downloads the pinned secret scanner. A refusal names the cause; correct the input and run the same command again.

## Generated setup

1. The generator records the inherited parent tip, renames `origin` to `upstream`, adds the Product `origin` using the parent's HTTPS or SSH scheme, and sets the `upstream` push URL to `no_push`.
2. Normally it runs `gh repo set-default origin` and verifies the selected identity. This configures the local default and uses an authenticated read-only GitHub lookup; the empty Product repository must already exist and be visible. With `--skip-gh-default`, for fixtures and documentation, it skips this and reports that the `gh` default repository is **not configured**. Before any `issue-triage` write, configure and verify the real Product default.
3. It commits `config/product/inheritance.json` with the parent tip and the Product `.dev/stack.yml` values as `chore(product): pin kit inheritance`. The stack contains the Product API path, release component, optional web path or `frontend: null`, and the API `.dev.vars` worktree copy entry.
4. It copies `apps/starter-api` to `apps/<name>-api`, adapting package, Worker, D1, manifest, README and coverage identities while preserving migration bytes. `--web` likewise adapts `apps/starter-web`, `--web-shell` `apps/starter-web-shell`; `--mcp` creates the stdio App. Packages are named `@kit/<name>-<api|web|mcp>`. The API syncs the `core,audit` schema sets.
5. It materializes Product validation, CI, deploy-gate, agent entry point and coverage ordering from Kit templates, writes `config/product/identity/`, installs dependencies, generates each web App's identity file, stages App manifests, configures Dependabot and runs `zero-edit`. It commits the resulting Apps and wiring as `chore(product): bootstrap <name> apps`.
6. It runs `bun run validate:full` and `bash scripts/product/validate.sh`. Both must pass. It never creates a GitHub repository, pushes, deploys, runs `issue-triage`, or changes Git user identity.

### Identity ownership

| Path                                                                                                  | Owner                         | Change it by                                                                                    |
| ----------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `config/product/identity/DESIGN.md`, `build.ts`, `skin-adapter.ts`                                    | Product                       | Editing, then running `build.ts`                                                                |
| `config/product/identity/skin.json.skin-N/`                                                           | Product, written by Skin sync | [Skin sync](../../../scripts/kit/skin/README.md#apply-compare-update-and-remove), never by hand |
| `apps/<name>-web/src/identity/visual-identity.generated.*`, `apps/<name>-web/public/visual-identity/` | Generated                     | Running `build.ts`                                                                              |
| `apps/<name>-web/src/identity/identity.ts`, `tokens.css` (shell)                                      | Product                       | Editing: storage keys and App-only CSS                                                          |
| `scripts/kit/product-identity.ts`                                                                     | Kit                           | Kit upgrades                                                                                    |

`scripts/product/validate.sh` fails when a generated file does not match its sources, or when an asset of an earlier Skin is still public. The root `.gitattributes` keeps Git from converting the line endings of Skin files, which are pinned by digest.

## Failures and handoff

A failed `gh` lookup leaves the rewritten remotes in place. Ensure the Product repository exists and authentication can resolve it; run `gh repo set-default origin` and verify `gh repo set-default --view` equals the Product identity. The generator does not resume that partial state: finish the remaining setup manually or start again in a fresh clone. A failure after the first commit preserves that commit and the working tree for fix-forward; hook, Dependabot, zero-edit and validation failures are not bypassed. Do not reset or clean away partial work to recover.

After successful validation, the operator pushes `main`, configures the CI App, creates the triage labels on the Product repository named explicitly, chooses Product license terms, and performs Cloudflare configuration and cutover. Details and safeguards are in the [operator checklist](./start-product.md#day-0-checklist).

## Generator proof

Kit maintainers run `bun run smoke:create-product` from a committed Kit checkout to exercise fresh-clone Product combinations and generated-output dogfood. Pass `--real-origin <owner>/<repo>` for the authenticated, read-only GitHub default-repository proof against an existing repository. The default fictitious origin skips that proof and does not configure a `gh` default. This outer smoke is separate from `validate:full` because each generated Product runs that gate.
