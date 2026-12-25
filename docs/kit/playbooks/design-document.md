# Build from DESIGN.md

Edit a Product-owned `DESIGN.md` instead of maintaining the same Visual Identity values in
TypeScript. The Kit's build-side adapter consumes the [Google DESIGN.md alpha
specification at `326ec860e51fce0241ce4d750df0fe880a374759`](https://github.com/google-labs-code/design.md/blob/326ec860e51fce0241ce4d750df0fe880a374759/docs/spec.md).
It maps a subset; it is not a general DESIGN.md linter or a renderer. The build reads local
text and does not infer values with AI
([`importDesignDocument`](../../../scripts/kit/design-document/index.ts)). It does not load React
([ADR-0033](../architecture/adr/0033-typed-visual-identity.md#decision)).

## Mapping

Use YAML in initial `---` front matter, fenced `yaml` or `yml` blocks at the top level of the
Markdown document, or both. Each top-level key belongs to one block only. Bun's built-in
CommonMark parser decides the top level: a fence inside a list item, a block quote, a raw HTML
block (including comments and `<pre>`) or another fence is prose. An unclosed fence runs to the
end of the document, like any CommonMark fence. Use `{path.to.token}` for local YAML references,
not interpolation. A reference names one exact dotted path to a value: nested and literal
dotted keys that spell the same path are the same token, so defining both is a duplicate. A
group is never a value, even when a value has the same path; there is no lookup by similar
name. Prose gives guidance only.

Values follow the pinned model's types: `colors` hold CSS colors, `rounded` px, em or rem
dimensions, `spacing` dimensions or numbers (a quoted number such as `'1.5'` counts), and each
typography property its own type. Entries directly under `typography` are tokens or groups,
whatever their name. A reference must reach a value of the type its position expects, so a
spacing dimension cannot stand in for a color. Components can reference whole typography
tokens from `typography`.
Component properties match by their whole key: `icon.padding` is reported, not read as
`padding`.

| Standard field                                     | Kit mapping                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `description`                              | Required `name` sets `displayName`; optional `description` is portable document metadata and has no style effect.                                                                                                                                                                               |
| `colors.<role>`                                    | A [Kit color role](../../../packages/ui/src/visual-identity/neutral.ts) applies to both modes. Aliases: `surface` → `background`, `on-surface` → `foreground`, `on-primary` → `primary-foreground`, `on-secondary` → `secondary-foreground`, `error` → `destructive`. Use opaque six-digit hex. |
| `colors.light.<role>`, `colors.dark.<role>`        | Override the shared role in that mode only. These groups are organizational in DESIGN.md; the mode behavior is a Kit convention. Use one spelling per role per scope, not both a Kit name and an alias. Other groups can hold reference targets, but are not projected as roles.                |
| `typography.sans.fontFamily`                       | Ordered family names, separated by commas. Use Kit-safe names and generic fallbacks. Other typography properties or scales do not change the Kit font stack.                                                                                                                                    |
| `spacing.base` (or `spacing.unit`); `rounded.base` | Kit spacing unit and base radius. Use nonnegative `rem` lengths; the adapter does not assume a root font size or interpret unitless values as lengths.                                                                                                                                          |
| `components.<variant>.<property>`                  | Use separate keys for variants such as `button-primary-hover`. The adapter resolves opaque hex `backgroundColor`/`textColor` and single nonnegative `px`, `em` or `rem` values for `rounded`, `padding`, `size`, `height`, and `width`. The Product binds each variant to its own selectors.    |

Import is all or nothing. A missing `name`, a missing, malformed, group, cyclic or mistyped
reference, a value of the wrong type for its section or property (an empty font family
included), a typography property holding a mapping, duplicate YAML keys, merge keys,
duplicate or flat/grouped colliding token paths, competing definitions of one role, or a
projected value the Kit cannot use stops import with an error naming the path. Nothing is
projected, the source file is not written, and the caller keeps its last valid identity.
Optional standard fields can be omitted; the lower Kit layers supply them. Valid standard
fields without a Kit mapping produce path-specific diagnostics and do not block import. The
resolver still owns precedence, provenance and mode contrast checks.

## Product identity

A generated Product keeps its Document in `config/product/identity/DESIGN.md`
([inputs and ownership](create-product-day0.md#visual-identity)). After an edit, run from the
repository root:

```sh
bun --no-env-file config/product/identity/build.ts          # write the generated files
bun --no-env-file config/product/identity/build.ts --check  # compare only
```

Invalid input stops the command before it writes, so the Apps keep their last valid identity.
Values a Document cannot express (shadows, density, contexts, Product asset paths) go in
`overrides` in `build.ts`.

To use the identity in a surface added later, add its file to `outputs` and run the command:

```ts
outputs: [
  { file: 'apps/sample-api/src/identity/visual-identity.generated.ts' },
  { file: 'apps/sample-site/src/visual-identity.generated.css' },
],
```

- A `.ts` output exports `visualIdentity`, holding only the explicit choices and any named contexts.
  Pass it to the resolver: `resolveVisualIdentity({ overrides: visualIdentity })`. The App needs
  `@kit/ui` as a dependency, but not React or a web App.
- A `.css` output declares every custom property for both modes and needs no dependency.
- `assets: 'apps/<app>/public'` on a `.ts` output copies the Skin's logo and icon there, under
  `visual-identity/`. Without it, the output leaves them out. Skin fonts are never installed.
  No other location is accepted. In every App, `public/visual-identity/` is reserved for generated
  files: when a Skin or `outputs` change leaves an old asset there, both commands fail and name it
  until you delete it. They never delete it themselves.

## Compose in a Product build

An existing Product, or a renderer with its own needs, can call the same functions directly.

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
imported Document. Pass the imported Document to carry over its description and projected
component states; those are not part of the resolved identity. Omissions (prose, provenance,
context bindings, assets, shadows, density, non-opaque colors) are stated by
[`exportDesignDocument`](../../../scripts/kit/design-document/index.ts).

The inherited light muted pair follows [ADR-0033](../architecture/adr/0033-typed-visual-identity.md#decision).
A mode group alone does not turn on dark mode elsewhere. Compare supported resolved values
and component styles, not source formatting.
