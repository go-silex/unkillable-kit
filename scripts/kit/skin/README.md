# Consume a pinned local Skin

Optional build input. Keep materialized files and the adapter with the caller, outside shared Packages. The adapter translates an external shape to the [typed Visual Identity](../../../packages/ui/src/visual-identity/index.ts). It does not fetch files, install a theme, or execute code from the copy.

Implement `LocalSkinAdapter` with the supplied `readJson`. Return `sourceVersion`, normalized `identity`, optional `assets` (`logo`, `icon`, `fonts` by family) and optional `bindings`. A named Visual Context can change both light and dark; it does not choose the displayed mode. The resolver applies neutral, then Skin, then Document, then Product overrides per property. End a font stack with a system family. A binding is an ID registered by the caller, not markup, a script, a path or a module. Unknown slots or unknown IDs are errors. Omit `manifestPath` to use neutral bindings without reading Skin files.

The caller receives `identity`, selected `bindings`, a Skin-only `assets` inventory of absolute local paths, and `gaps`. An undeclared or missing logo or icon is a gap. Product asset overrides stay in `identity`; the Skin inventory is not rewritten.

[`skin-sync.ts`](skin-sync.ts) changes the local copy that `resolveLocalSkin` reads. `planSkinChange` previews a local release (`{ source }`) or `'removed'` and writes nothing. `applySkinChange` with that plan `id` adopts it. Content, permission, catalog, Document, override or resolved-result changes invalidate the preview. Repeating a release with identical paths, contents and executable bits is a no-op. `replaceLocalEdits: true` permits a new generation without deleting an edited one. A missing manifest in the active generation fails the build; an approved removal can still publish the neutral state.

Sync stages a complete generation in a private `.kit-skin-*` directory, rechecks, then publishes with one exclusive rename to `<manifest>.skin-N`. Existing files are never replaced. The reader does not follow a symlink to the new generation. Publication needs a writable parent on the same filesystem and a native exclusive directory rename (Linux or macOS); other platforms throw. Preview and build do not need that write. Publication does not fetch a source. Sync does not commit, reset or prune superseded copies.

Select the newest published generation with `installedSkinManifest`, then call read-only `resolveLocalSkin`. The original manifest is the initial baseline and is never changed. Commit the active generation with the Product. To return to a committed state, check out that revision in a separate worktree so newer untracked generations do not affect selection. Git does not preserve exact POSIX modes or empty directories.

Specimen, from the Kit root:

```sh
bun run test:skin-adapter
bun --no-install scripts/kit/skin/sync-specimen.ts diff <manifest> <release-dir>
bun --no-install scripts/kit/skin/sync-specimen.ts update <manifest> <release-dir> --plan <id>
```
