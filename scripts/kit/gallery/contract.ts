import { COLOR_MODES } from '../../../packages/ui/src/display-theme.ts'
import type { ResolvedVisualIdentity } from '../../../packages/ui/src/visual-identity/index.ts'

export const PREVIEW_LOCALES = ['en', 'fr'] as const
export const PREVIEW_MODES = COLOR_MODES

type PreviewLocale = (typeof PREVIEW_LOCALES)[number]
export type PreviewMode = (typeof PREVIEW_MODES)[number]

/** Display choices only: a renderer receives them as synthetic input, never as state to persist. */
export type PreviewSelection = { locale: PreviewLocale; mode: PreviewMode; context: string }

export type PreviewRender = {
  /** A complete HTML document produced by the surface's own renderer. */
  html: string
  /** The plain-text alternative, when the surface sends one (email). */
  text?: string
  /** A stylesheet shared by many previews; the gallery adds it to the document head. */
  stylesheet?: string
  /** The resolved identity the renderer used; properties still from `neutral` are listed. */
  identity?: ResolvedVisualIdentity
  /** With `identity`: the implementation chosen per slot, and what the Skin does not supply. */
  bindings?: Record<'components' | 'templates', Record<string, string>>
  gaps?: readonly string[]
  /**
   * With `identity`: stylesheets the surface loads after its projection, relative like `source`.
   * Their tokens win over the typed values; the guidance links them and does not interpret CSS.
   */
  overrideStyles?: readonly string[]
  /**
   * With `identity`: files explaining its choices, relative like `source`. The guidance links
   * them and never copies their text.
   */
  rationale?: readonly string[]
}

/**
 * One previewable surface. Apps export `galleryPreviews` with this shape from
 * `src/gallery.preview.ts(x)`; the gallery checks it when loading, so the App needs no import
 * from outside its own source tree.
 */
export type PreviewSurface = {
  id: string
  group: string
  title: string
  /** The renderer this preview calls: relative to the App for an App, else to the checkout. */
  source: string
  /** Defaults to both modes. A surface that has a single appearance lists it. */
  modes?: readonly PreviewMode[]
  /** Visual Contexts the surface's identity declares; the first is the default. */
  contexts?: readonly { id: string; label: string }[]
  note?: string
  render(selection: PreviewSelection): PreviewRender | Promise<PreviewRender>
}
