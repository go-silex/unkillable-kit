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
references, not interpolation. Nested and literal dotted keys can serve as reference targets.
For example, set `typography.sans.fontFamily` to `'{typography.body-md.fontFamily}'` to reuse a
palette's type choice without defining it again. Prose gives guidance only.

| Standard field                                     | Kit mapping                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `description`                              | `name` sets `displayName`; `description` is portable document metadata and has no style effect.                                                                                                                                                                                                 |
| `colors.<role>`                                    | A [Kit color role](../../../packages/ui/src/visual-identity/neutral.ts) applies to both modes. Aliases: `surface` → `background`, `on-surface` → `foreground`, `on-primary` → `primary-foreground`, `on-secondary` → `secondary-foreground`, `error` → `destructive`. Use opaque six-digit hex. |
| `colors.light.<role>`, `colors.dark.<role>`        | Override the shared role in that mode only. These groups are organizational in DESIGN.md; the mode behavior is a Kit convention. Use one spelling per role per scope, not both a Kit name and an alias. Other groups can hold reference targets, but are not projected as roles.                |
| `typography.sans.fontFamily`                       | Ordered family names, separated by commas. Use Kit-safe names and generic fallbacks. Other typography properties or scales do not change the Kit font stack.                                                                                                                                    |
| `spacing.base` (or `spacing.unit`); `rounded.base` | Kit spacing unit and base radius. Use nonnegative `rem` lengths; the adapter does not assume a root font size or interpret unitless values as lengths.                                                                                                                                          |
| `components.<variant>.<property>`                  | Use separate keys for variants such as `button-primary-hover`. The adapter resolves opaque hex `backgroundColor`/`textColor` and single nonnegative `px`, `em` or `rem` values for `rounded`, `padding`, `size`, `height`, and `width`. The Product binds each variant to its own selectors.    |

Invalid or cyclic token references, duplicate YAML keys, merge keys, competing definitions
of the same role and flat/grouped token collisions stop import. Unsupported mappings produce
path-specific diagnostics and are not applied. An unsupported mode-specific choice is not
replaced by the shared Document choice; that mode inherits from the lower Kit layers instead.
A build can fail on any diagnostic rather than accept partial projection. The resolver still
owns precedence, provenance, explicit color validation, and mode contrast checks.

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

Both mode palettes are exported as ordinary color groups. Other DESIGN.md consumers can read
inherited CSS colors as written; the Kit cannot re-import them as explicit hex choices. A Kit
re-import against the same neutral defaults recovers those inherited values, including the
unchanged light muted pair. A mode group alone does not turn on dark mode elsewhere. Compare
supported resolved values and component styles, not source formatting or provenance.
