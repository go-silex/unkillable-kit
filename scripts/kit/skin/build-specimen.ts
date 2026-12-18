import {
  type VisualIdentityLayer,
  visualIdentityCss,
} from '../../../packages/ui/src/visual-identity/index.ts'
import { type LocalSkinResult, resolveLocalSkin, type SkinBindingCatalog } from './local-skin.ts'
import { installedSkinManifest } from './skin-state.ts'
import { syntheticAdapter } from './synthetic-adapter.ts'

/** The caller owns both the neutral implementations and its accepted skin variants. */
export const specimenCatalog: SkinBindingCatalog = {
  components: {
    button: { neutral: 'neutral-button', skins: ['outline-button'] },
    input: { neutral: 'neutral-input', skins: [] },
  },
  templates: {
    panel: { neutral: 'neutral-panel', skins: ['framed-panel'] },
    summary: { neutral: 'neutral-summary', skins: [] },
  },
}

/** Produce a standalone specimen; no files are written before or after preflight. */
export function buildSpecimen(
  manifestPath: string | undefined,
  context: string,
  overrides?: VisualIdentityLayer,
) {
  const result = resolveLocalSkin({
    manifestPath: manifestPath === undefined ? undefined : installedSkinManifest(manifestPath),
    adapter: syntheticAdapter,
    catalog: specimenCatalog,
    context,
    overrides,
  })
  return { ...result, html: renderSpecimen(result) }
}

/** Render a resolved identity, for example each side of a skin sync preview. */
export function renderSpecimen(result: LocalSkinResult) {
  const { components, templates } = result.bindings
  // The catalog restricts these choices to local implementations, not arbitrary markup or CSS.
  const { button, input } = components
  const { panel, summary } = templates
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Visual identity specimen</title>
<style>
${visualIdentityCss(result.identity)}
@media (prefers-color-scheme: dark) {
  :root {
${Object.entries(result.identity.modes.dark.colors)
  .map(([role, color]) => `    --${role}: ${color};`)
  .join('\n')}
  }
}
* { box-sizing: border-box; }
body { margin: 0; padding: 2rem; background: var(--background); color: var(--foreground); font-family: var(--identity-font-sans); }
main { max-width: 42rem; margin: auto; }
.neutral-panel, .framed-panel { padding: calc(var(--identity-spacing-unit) * 6); border-radius: var(--radius); background: var(--card); color: var(--card-foreground); }
.framed-panel { border: 2px solid var(--primary); box-shadow: var(--identity-shadow-raised); }
.neutral-input { display: block; width: 100%; margin: 0.5rem 0 1rem; padding: 0.6rem; color: var(--foreground); background: var(--background); border: 1px solid var(--border); border-radius: var(--radius); font: inherit; }
.neutral-button, .outline-button { padding: 0.6rem 1rem; border: 1px solid var(--primary); border-radius: var(--radius); font: inherit; cursor: pointer; }
.neutral-button { background: var(--primary); color: var(--primary-foreground); }
.outline-button { background: var(--background); color: var(--primary); }
.neutral-summary { margin-top: 1.5rem; }
summary { cursor: pointer; }
</style>
</head>
<body><main><section class="${panel}">
<h1>Visual identity specimen</h1>
<p>A small, independent presentation of the selected visual identity.</p>
<form><label for="specimen-note">Note</label><input class="${input}" id="specimen-note" name="note" placeholder="Write a note"><button class="${button}" type="reset">Clear note</button></form>
<details class="${summary}"><summary>About this specimen</summary><p>The same native controls and content work with or without a skin.</p></details>
</section></main></body>
</html>\n`
  return html
}

if (import.meta.main) {
  const [context, manifestPath, ...extra] = process.argv.slice(2)
  if (!context || extra.length) {
    throw new Error('Usage: build-specimen <context> [manifestPath]')
  }
  process.stdout.write(buildSpecimen(manifestPath, context).html)
}
