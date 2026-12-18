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

## Apply, compare, update, remove and restore

[`skin-sync.ts`](skin-sync.ts) changes the local copy that `resolveLocalSkin` reads; reading stays
in the resolver. Every change is two explicit steps:

1. `planSkinChange` previews a target without writing: a local release copy (`{ source }`),
   `'removed'` or `'previous'`. The plan lists added, changed and removed files (tokens, assets,
   bindings and guidance files alike), resolved property changes per context with the layer that
   wins, binding changes, unresolved slots and assets, local edits, and both resolved results for
   rendering. The target is validated exactly as a build would read it. A restore previews the
   saved revision's own files and refuses a saved revision that has no manifest to build from.
2. `applySkinChange` with the plan's `id` adopts it. The comparison runs while holding the sync
   lock. A different `id` means the copy, target, binding catalog, Document, overrides or either
   whole resolved result, assets included (for example a changed adapter), changed since the preview:
   the change is refused. The incoming revision, a release or a saved entry, is copied into staging
   and checked against the preview; then the swap reads the live copy again and refuses it if it
   changed. Adopting a release that is already installed is a no-op.

Sync writes only the manifest, its recorded materialized directory and `<manifest>.sync/` beside
the manifest. Editing the manifest's `directory` is a local edit; it never redirects sync to other
files. Every step, including history saves and rollback, is checked: a path whose existing
parent below the manifest's directory is a link or a file is refused before anything is written.
Track `<manifest>.sync/record.json` with the manifest; it records what sync wrote, so
an edited, added or deleted file in the copy is reported as a local edit and adoption stops.
Keep Product choices in the Document or local overrides, not in the synchronized copy. To replace
local edits anyway, pass `replaceLocalEdits: true`: the edited copy is saved, not discarded.

Each change saves the replaced copy as the next `<manifest>.sync/history/N` entry and moves the
new one in inside the Product tree. Sync never replaces or deletes a file: a live file leaves by a
rename into a directory the change has just created, the manifest and record are created only if
their name is free, and directories move by rename, which refuses a non-empty destination. The
Product root, `<manifest>.sync`, its history and staging are pinned when the lock is taken; if
one is moved or replaced, or a destination is taken, the change stops. Cancellation through
`signal`, or any failure during the swap, moves completed steps back the same way and leaves no
partial history entry; if a step cannot move back, every copy stays in staging. The CLI holds
`SIGINT`, `SIGTERM` and `SIGHUP` until the swap has completed or rolled back, then exits. A concurrent or interrupted change leaves
`<manifest>.sync/staging`, and later changes stop until it is inspected and removed. `'previous'`
copies the latest saved entry back and saves the current state as a new entry, so restoring twice
returns to where you started. Sync never deletes saved entries; prune history yourself.

Disk cost: every change except a no-op adds one entry holding the whole replaced copy, and a
restore also keeps the entry it copied. History therefore grows by about one Skin copy per change.
A change cancelled or refused after staging keeps its staged copies in
`<manifest>.sync/discarded/N`. Both are plain directories to prune by hand: history oldest first,
once no rollback to it is needed.

After `'removed'`, the record says so and `installedSkinManifest` returns `undefined`, so the build
renders neutral bindings with Document and override choices still applied. A missing manifest
without a recorded removal remains an error.

Swapping renamed directories was chosen over overwriting files in place, which can leave a mix
of two releases, and over a symlink to versioned directories, which the reader refuses. Git
operations are left to the Product's workflow. A forced kill or crash between two renames is not
journaled: the staging directory blocks further changes and history keeps every moved file.

The specimen CLI wires the synthetic adapter. Without `--plan`, it prints the preview and writes
nothing; `--preview <dir>` also writes rendered before and after HTML for each context and refuses
to overwrite an existing file:

```sh
bun --no-install scripts/kit/skin/sync-specimen.ts diff <manifest> <release-dir> --preview <dir>
bun --no-install scripts/kit/skin/sync-specimen.ts update <manifest> <release-dir> --plan <id>
bun --no-install scripts/kit/skin/sync-specimen.ts remove <manifest> --plan <id>
bun --no-install scripts/kit/skin/sync-specimen.ts restore <manifest> --plan <id>
```

`bun run test:skin-adapter` also runs [`skin-sync.test.ts`](skin-sync.test.ts) on two disposable
releases: preview, adoption, repeat, conflicts, drift, cancellation partway through the swap,
rollback, removal, and a fresh-process build after both release copies are deleted.
