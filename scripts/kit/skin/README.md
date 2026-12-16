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
