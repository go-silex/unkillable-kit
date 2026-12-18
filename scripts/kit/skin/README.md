# Consume a pinned local Skin

A Skin is optional build input. Keep its materialized files and adapter with the caller,
outside shared Packages and standalone Documents. The adapter translates an external
shape to the [typed Visual Identity](../../../docs/kit/ui-kit.md#typed-visual-identity).
It does not fetch files, install a theme, or execute code from the copy.

## Pin and preflight

Keep these three fields in a local manifest alongside the copy:

```json
{
  "schemaVersion": 1,
  "sourceVersion": "1.2.0",
  "directory": "materialized"
}
```

`schemaVersion` selects the manifest contract. `sourceVersion` is the exact release identifier
reported by the adapter, not a range or a content digest. Track the manifest and materialized
files together. `directory` is relative to the manifest. Source and asset paths are relative to
that directory. A leading `./` is optional; use regular files, not symlinks or remote URLs.

Run [`resolveLocalSkin`](local-skin.ts) before replacing any installed output. It does not write.
An unsupported manifest version, mismatched source pin, missing required source file, malformed
data, incompatible binding, or invalid tokens stop the build. Preflight checks both color modes
for the default and every declared Visual Context, not just the requested context. The caller
publishes only after successful preflight.

## Map a different source shape

Implement `LocalSkinAdapter` using the supplied `readJson` function. Parse the source's required release metadata and identity, then return:

- `sourceVersion` and normalized `identity`. A named Visual Context can change both light and dark;
  it does not choose which mode to display. The Kit resolver applies neutral → Skin → Document →
  Product overrides per property.
- Optional `assets` (`logo`, `icon`, and `fonts` keyed by family). The result carries existing
  files separately from the normalized identity. Include a system family at the end of the font
  stack so a missing font file does not prevent rendering. Render without missing decorations;
  do not make a local icon or logo a prerequisite for using the interface.
- Optional `bindings` keyed by **component** or **template** slot. A binding is an ID of an
  implementation registered by the caller, not markup, a script, a path or a module to load.
  Unmapped slots use the caller's neutral implementations with the **resolved** tokens.
  Unknown slots or explicit unknown IDs are errors, not silent fallbacks.

The caller receives `identity`, selected `bindings`, a Skin-only `assets` inventory of absolute
local paths, and `gaps` (for example `components.input` or `assets.icon`). An undeclared or missing
logo or icon produces a gap; a declared font file that is absent also produces a gap. Product asset
overrides are resolved in `identity`; the Skin inventory is not rewritten. Omit `manifestPath` to
use neutral bindings without reading any Skin files. Explicit Document and Product choices still
apply.

## Run the synthetic specimen

The [source copy](fixture/materialized/design.json) uses an array of context entries and pairs of
slot and binding IDs. The [adapter](synthetic-adapter.ts) translates them into named patches and
maps. `workspace` and `handout` each render in light or dark. The input and summary inherit their
neutral implementations; the button and panel select caller-owned variants. The specimen uses
named system fonts and inventories its synthetic logo and icon. The controls have the same behavior
in both presentations.

From the Kit root, run:

```sh
bun run test:skin-adapter
bun --no-install scripts/kit/skin/build-specimen.ts workspace scripts/kit/skin/fixture/skin.json
bun --no-install scripts/kit/skin/build-specimen.ts workspace
```

The last two commands print HTML to stdout. The test copies only the manifest and materialized Skin
into a temporary directory, builds from there in a fresh process, then removes the copy and builds
without the manifest. Neither build needs the Skin's source repository.

## Apply, compare, update and remove

[`skin-sync.ts`](skin-sync.ts) changes the local copy that `resolveLocalSkin` reads; reading stays
in the resolver. Every change is two explicit steps:

1. `planSkinChange` previews a target without writing: a local release copy (`{ source }`),
   or `'removed'`. The plan lists added, changed and removed files (tokens, assets,
   bindings and guidance files alike), resolved property changes per context with the layer that
   wins, binding changes, unresolved slots and assets, local edits, and both resolved results for
   rendering. A new release and a published copy use the same presentation resolver.
2. `applySkinChange` with the plan's `id` adopts it. Changes to content, permissions, the
   binding catalog, Document, overrides or either resolved result invalidate the preview.
   Repeating a release with identical file paths, contents and executable bits is a no-op.
   Keep Product choices in the Document or local overrides.
   If a generation was edited locally, `replaceLocalEdits: true` permits a new generation
   without deleting or changing the edited one. A missing manifest in the active generation is
   a conflict: the build fails explicitly, but an approved removal can publish the neutral state.

Sync stages a complete generation in a private `.kit-skin-*` directory beside the Product,
checks the copy and preview again, then publishes in one exclusive rename to
`<manifest>.skin-N` in the Product directory. Existing files are never replaced. Cancellation
before publication leaves the previous generation active, without a lock to clear. Concurrent
adoptions of the same preview cannot both claim the next number. Unlike in-place replacement
or multiple renames, the reader never sees part of a newly published generation. The reader
does not follow a symlink to the new generation, and Git operations stay with the Product.

Publication requires a writable parent on the same filesystem and a native exclusive directory
rename. Publication is verified on Linux; the macOS implementation is unverified. There is no
fallback to a rename that can replace an existing entry. Previewing and building do not need
that write capability. Publication does not fetch a source.

Use `installedSkinManifest` to select the newest published generation before calling the
read-only `resolveLocalSkin`. The original manifest, if present, acts as the initial baseline
and is never changed. Removal publishes a neutral state, so the build still applies the Document
and local overrides. A missing baseline without a published generation remains an error.

Commit the active generation (including its state and local files) with the Product changes.
To return to a committed state, check out that revision in a separate Git worktree so newer
untracked generations and local edits in the current worktree do not affect selection. The sync
tool does not commit, reset, restore or run Git for you.

The state record tracks file paths, contents, and executable bits, which Git preserves.
Sync preserves exact payload modes when publishing and refuses mode changes after preview.
A manual checkout uses the Product's Git and filesystem permissions: Git does not preserve
exact POSIX modes or empty directories. Do not rely on a committed mode to restrict access
after checkout.

Each adoption publishes a full local copy. Removal records only the neutral state. Sync does
not clean up unpublished scratch or superseded copies. Inspect them before pruning manually.

The specimen CLI wires the synthetic adapter. Without `--plan`, it prints the preview and writes
nothing; `--preview <dir>` also writes rendered before and after HTML for each context and refuses
to overwrite an existing file:

```sh
bun --no-install scripts/kit/skin/sync-specimen.ts diff <manifest> <release-dir> --preview <dir>
bun --no-install scripts/kit/skin/sync-specimen.ts update <manifest> <release-dir> --plan <id>
bun --no-install scripts/kit/skin/sync-specimen.ts remove <manifest> --plan <id>
```

`bun run test:skin-adapter` also runs [`skin-sync.test.ts`](skin-sync.test.ts) on two disposable
releases: preview, adoption, repeat, conflicts, drift, cancellation before publication,
removal, and a fresh-process build after both release copies are deleted.
