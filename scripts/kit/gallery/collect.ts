import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  PREVIEW_LOCALES,
  PREVIEW_MODES,
  type PreviewMode,
  type PreviewRender,
  type PreviewSelection,
  type PreviewSurface,
} from './contract.ts'
import { kitSurfaces } from './kit-surfaces.ts'

export type GalleryVariant = {
  /** Indexes into `GalleryData.documents`, so identical output is stored once. */
  html: number
  text?: number
  stylesheet?: number
  /** Identity properties the renderer still takes from the Kit neutral layer, of `total`. */
  neutral?: readonly string[]
  total?: number
}

export type GalleryEntry = Omit<PreviewSurface, 'render' | 'modes' | 'contexts'> & {
  owner: string
  modes: readonly PreviewMode[]
  contexts: readonly { id: string; label: string }[]
  /** Keyed by `locale/mode/context`. */
  variants: Record<string, GalleryVariant>
}

export type GalleryData = { documents: string[]; entries: GalleryEntry[] }

export type SurfaceGroup = readonly [owner: string, surfaces: readonly PreviewSurface[]]

export const variantKey = ({ locale, mode, context }: PreviewSelection) =>
  `${locale}/${mode}/${context}`

const PREVIEW_FILES = ['src/gallery.preview.ts', 'src/gallery.preview.tsx']

/** The subset of Vite used here; Vite is resolved from the App, which declares it. */
type ViteModule = {
  createServer(config: Record<string, unknown>): Promise<{
    ssrLoadModule(url: string): Promise<Record<string, unknown>>
    close(): Promise<void>
  }>
}

function checkSurface(value: unknown, file: string): PreviewSurface {
  const surface = value as Partial<PreviewSurface> | null
  for (const key of ['id', 'group', 'title', 'source'] as const) {
    if (typeof surface?.[key] !== 'string' || !surface[key])
      throw new Error(`${file}: each preview needs a non-empty string ${key}`)
  }
  if (typeof surface?.render !== 'function') throw new Error(`${file}: preview needs render()`)
  return surface as PreviewSurface
}

/** Load through the App's own Vite configuration so its styles compile as they do for the App. */
async function loadAppPreviews(appDir: string, file: string): Promise<Record<string, unknown>> {
  const config = join(appDir, 'vite.config.ts')
  // The preview module and Vite are selected per App at runtime.
  if (!existsSync(config)) return import(/* @vite-ignore */ pathToFileURL(join(appDir, file)).href)
  const vitePath = createRequire(join(appDir, 'package.json')).resolve('vite')
  const vite: ViteModule = await import(/* @vite-ignore */ pathToFileURL(vitePath).href)
  const server = await vite.createServer({
    root: appDir,
    configFile: config,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
  try {
    return await server.ssrLoadModule(`/${file}`)
  } finally {
    await server.close()
  }
}

/** Every App in the checkout that opts in with a preview module; omitted Apps are simply absent. */
export async function appSurfaces(root: string): Promise<SurfaceGroup[]> {
  const apps = join(root, 'apps')
  if (!existsSync(apps)) return []
  const result: SurfaceGroup[] = []
  for (const name of readdirSync(apps).sort()) {
    const appDir = join(apps, name)
    const file = PREVIEW_FILES.find((candidate) => existsSync(join(appDir, candidate)))
    if (!file) continue
    const label = `apps/${name}/${file}`
    const { galleryPreviews } = await loadAppPreviews(appDir, file)
    if (!Array.isArray(galleryPreviews)) throw new Error(`${label}: export galleryPreviews`)
    result.push([`apps/${name}`, galleryPreviews.map((value) => checkSurface(value, label))])
  }
  return result
}

function neutralProperties({ identity }: PreviewRender) {
  if (!identity) return {}
  const properties = Object.entries(identity.provenance)
  const neutral = properties
    .filter(([, source]) => source === 'neutral')
    .map(([property]) => property)
  return { neutral, total: properties.length }
}

function selections(locales: readonly PreviewSelection['locale'][], entry: GalleryEntry) {
  return locales.flatMap((locale) =>
    entry.modes.flatMap((mode) =>
      entry.contexts.map(({ id: context }) => ({ locale, mode, context })),
    ),
  )
}

async function renderEntry(
  owner: string,
  { render, modes = PREVIEW_MODES, contexts, ...surface }: PreviewSurface,
  store: (value: string) => number,
): Promise<GalleryEntry> {
  const entry: GalleryEntry = {
    ...surface,
    id: owner === 'Kit' ? surface.id : `${owner}:${surface.id}`,
    source: owner === 'Kit' ? surface.source : `${owner}/${surface.source}`,
    owner,
    modes,
    contexts: contexts?.length ? contexts : [{ id: 'default', label: 'Default' }],
    variants: {},
  }
  for (const selection of selections(PREVIEW_LOCALES, entry)) {
    const output = await render(selection)
    entry.variants[variantKey(selection)] = {
      html: store(output.html),
      ...(output.text === undefined ? {} : { text: store(output.text) }),
      ...(output.stylesheet === undefined ? {} : { stylesheet: store(output.stylesheet) }),
      ...neutralProperties(output),
    }
  }
  return entry
}

/** Render every locale, mode and Visual Context of each surface with its own renderer. */
export async function collectGallery(groups: readonly SurfaceGroup[]): Promise<GalleryData> {
  const documents: string[] = []
  const index = new Map<string, number>()
  const store = (value: string) => {
    const known = index.get(value)
    if (known !== undefined) return known
    index.set(value, documents.length)
    return documents.push(value) - 1
  }
  const entries: GalleryEntry[] = []
  for (const [owner, surfaces] of groups) {
    for (const surface of surfaces) {
      const entry = await renderEntry(owner, surface, store)
      if (entries.some(({ id }) => id === entry.id))
        throw new Error(`Duplicate preview ${entry.id}`)
      entries.push(entry)
    }
  }
  return { documents, entries }
}

/** Kit Package surfaces, plus App previews unless the caller must not load other Apps. */
export async function collectCheckout(root: string, { apps = true } = {}) {
  return collectGallery([['Kit', kitSurfaces], ...(apps ? await appSurfaces(root) : [])])
}
