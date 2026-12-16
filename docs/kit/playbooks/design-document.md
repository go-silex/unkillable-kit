# Build from DESIGN.md

Edit a Product-owned `DESIGN.md` instead of maintaining the same Visual Identity values in
TypeScript. The Kit's build-side adapter consumes the [Google DESIGN.md alpha
specification at `326ec860e51fce0241ce4d750df0fe880a374759`](https://github.com/google-labs-code/design.md/blob/326ec860e51fce0241ce4d750df0fe880a374759/docs/spec.md).
It maps a subset; it is not a general DESIGN.md linter or a renderer. The build reads local
text; it does not fetch files, resolve prose links, infer values with AI, or import React.

## Mapping

Use YAML in initial `---` front matter, top-level fenced `yaml` blocks, or both. Each top-level
key belongs to one block only. Fenced examples inside another fence, a Markdown block comment,
or a raw HTML text block such as `<pre>` are not tokens. Use `{path.to.token}` for local YAML
references, not interpolation. A reference names one exact dotted path to a value: nested and
literal dotted keys that spell the same path are the same token, so defining both is a
duplicate. A group is never a value, even when a value has the same path; there is no lookup
by similar name. Components can reference whole typography tokens. Prose gives guidance only.

| Standard field                                     | Kit mapping                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `description`                              | Required `name` sets `displayName`; optional `description` is portable document metadata and has no style effect.                                                                                                                                                                               |
| `colors.<role>`                                    | A [Kit color role](../../../packages/ui/src/visual-identity/neutral.ts) applies to both modes. Aliases: `surface` → `background`, `on-surface` → `foreground`, `on-primary` → `primary-foreground`, `on-secondary` → `secondary-foreground`, `error` → `destructive`. Use opaque six-digit hex. |
| `colors.light.<role>`, `colors.dark.<role>`        | Override the shared role in that mode only. These groups are organizational in DESIGN.md; the mode behavior is a Kit convention. Use one spelling per role per scope, not both a Kit name and an alias. Other groups can hold reference targets, but are not projected as roles.                |
| `typography.sans.fontFamily`                       | Ordered family names, separated by commas. Use Kit-safe names and generic fallbacks. Other typography properties or scales do not change the Kit font stack.                                                                                                                                    |
| `spacing.base` (or `spacing.unit`); `rounded.base` | Kit spacing unit and base radius. Use nonnegative `rem` lengths; the adapter does not assume a root font size or interpret unitless values as lengths.                                                                                                                                          |
| `components.<variant>.<property>`                  | Use separate keys for variants such as `button-primary-hover`. The adapter resolves opaque hex `backgroundColor`/`textColor` and single nonnegative `px`, `em` or `rem` values for `rounded`, `padding`, `size`, `height`, and `width`. The Product binds each variant to its own selectors.    |

Import is all or nothing. A missing `name`, a missing, malformed, group or cyclic reference,
duplicate YAML keys, merge keys, duplicate or flat/grouped colliding token paths, competing
definitions of one role, or a projected value the Kit cannot use stops import with an error
naming the path. Nothing is projected, the source file is not written, and the caller keeps
its last valid identity. Optional standard fields can be omitted; the lower Kit layers supply
them. Valid standard fields without a Kit mapping produce path-specific diagnostics and do not
block import. The resolver still owns precedence, provenance and mode contrast checks.

## Compose in a Product build

Use the Kit checkout's [`scripts/kit/design-document/index.ts`](../../../scripts/kit/design-document/index.ts)
from a Product-owned build script. From a script at the repository root:

```ts
import { readFileSync, writeFileSync } from 'node:fs'
import { resolveVisualIdentity, visualIdentityCss } from './packages/ui/src/visual-identity'
import { importDesignDocument } from './scripts/kit/design-document'

const document = importDesignDocument(readFileSync('DESIGN.md', 'utf8'))
for (const { path, message } of document.diagnostics) console.warn(`${path}: ${message}`)
const identity = resolveVisualIdentity({ document: document.layer })
const hover = document.components['button-primary-hover']
const hoverCss = hover?.backgroundColor
  ? `.primary-action:hover { background-color: ${hover.backgroundColor}; }\n`
  : ''
writeFileSync('identity.generated.css', visualIdentityCss(identity) + hoverCss)
```

The check `bun run test:design-document` uses a [synthetic Document](../../../scripts/kit/design-document/fixtures/DESIGN.md)
to generate real standalone CSS and a hover rule. Edit the Document, not the generated CSS.
Keep Product assets and layout bindings in a separate optional Product-owned manifest if the
renderer needs one. It can supply asset paths through the resolver's local overrides and bind
Product selectors or layouts in caller code. None of these fields belong in portable YAML;
no manifest is read or needed to use a plain Document.

## Export a snapshot

Call `exportDesignDocument(identity, document)` for a resolved identity and the optional
imported Document. The result contains `text` for a new standard front matter document and
`diagnostics` for unsupported input or export loss. Pass the imported Document to carry over
its description and projected component states; those are not part of the resolved identity.
Write to a separate file and keep the original: export does not reconstruct prose, comments,
reference expressions, omitted-section metadata, or unprojected tokens. It does not carry
Kit provenance, the selected Visual Context binding, assets, shadows, or density overrides.

Both mode palettes are exported as ordinary color groups with their opaque hex roles. Other
inherited CSS colors are omitted with an `export-loss` diagnostic, so the snapshot stays
importable; a Kit re-import against the same lower layers recovers them, including the
unchanged light muted pair. A mode group alone does not turn on dark mode elsewhere. Compare
supported resolved values and component styles, not source formatting or provenance.
