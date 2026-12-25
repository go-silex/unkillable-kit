import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, join, relative } from 'node:path'
import type { LegacyApp } from './app-files.ts'
import type { StyleEntry } from './model.ts'

type Loaded = { path: string; base: string; content: string }
type Tailwind = {
  compile(
    css: string,
    options: {
      base: string
      loadModule(
        id: string,
        base: string,
        kind: string,
      ): Promise<{ path: string; base: string; module: unknown }>
      loadStylesheet(id: string, base: string): Promise<Loaded>
    },
  ): Promise<{ build(candidates: string[]): string }>
}
type Resolver = { resolveSync(context: object, base: string, id: string): string | false }
type EnhancedResolve = {
  CachedInputFileSystem: new (system: typeof fs, duration: number) => object
  ResolverFactory: { createResolver(options: object): Resolver }
}

const mediaTypes: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

/** App files as the plan has them, by App-relative path. */
export type AppContent = ReadonlyMap<string, Uint8Array>

/** An image or font as text for the page. Any other kind of file never reaches it. */
export function dataUri(path: string, bytes: Uint8Array | undefined): string | undefined {
  const type = mediaTypes[extname(path).toLowerCase()]
  return type && bytes && `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
}

/** The UI Package declares the Kit's Tailwind; the root does not. */
const ui = createRequire(join(import.meta.dirname, '../../../packages/ui/package.json'))

/** Find a Package's stylesheet as the Kit's Tailwind does, with the resolver it depends on. */
function packageResolver(): Resolver {
  const tailwind = createRequire(ui.resolve('@tailwindcss/vite')).resolve('@tailwindcss/node')
  const { CachedInputFileSystem, ResolverFactory } = createRequire(tailwind)(
    'enhanced-resolve',
  ) as EnhancedResolve
  return ResolverFactory.createResolver({
    fileSystem: new CachedInputFileSystem(fs, 4000),
    useSyncFileSystemCalls: true,
    extensions: ['.css'],
    mainFields: ['style'],
    conditionNames: ['style'],
  })
}

/**
 * Compile the App's stylesheets in memory with the Kit's own Tailwind. It only reads: no file is
 * written, and neither the App's code nor any plugin that its styles name is loaded. What this
 * leaves out is added to `notices`.
 */
export async function compileStyles(
  app: LegacyApp,
  content: AppContent,
  entries: readonly StyleEntry[],
  notices: Set<string>,
): Promise<string> {
  const tailwind = ui('tailwindcss') as Tailwind
  const resolver = packageResolver()

  const read = (path: string): Uint8Array | undefined => {
    const own = relative(app.dir, path)
    const known = isAbsolute(own) ? undefined : content.get(own.replaceAll('\\', '/'))
    if (known) return known
    return fs.statSync(path, { throwIfNoEntry: false })?.isFile()
      ? fs.readFileSync(path)
      : undefined
  }
  const locate = (id: string, base: string): string | undefined => {
    const places = id.startsWith('/')
      ? [join(app.dir, id), join(app.dir, 'public', id)]
      : [join(base, id)]
    const local = places.find((path) => read(path))
    if (local) return local
    try {
      return resolver.resolveSync({}, base, id) || undefined
    } catch {
      return undefined
    }
  }
  /** The page has no other file, so each image and font goes into the styles. */
  const inline = (css: string, base: string) =>
    css.replace(
      /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/g,
      (found: string, double?: string, single?: string, bare?: string) => {
        const target = (double ?? single ?? bare ?? '').replace(/[?#].*$/, '')
        if (!target || /^(?:[a-z][a-z+.-]*:|\/\/)/i.test(target)) return found
        const path = target.startsWith('/') ? join(app.dir, 'public', target) : join(base, target)
        const uri = dataUri(path, read(path))
        return uri ? `url("${uri}")` : found
      },
    )
  const loadStylesheet = async (id: string, base: string): Promise<Loaded> => {
    const path = locate(id, base)
    const bytes = path?.endsWith('.css') ? read(path) : undefined
    if (!(path && bytes)) {
      notices.add(`the stylesheet ${id} was not found and is left out`)
      return { path: id, base, content: '' }
    }
    const directory = dirname(path)
    return {
      path,
      base: directory,
      content: inline(new TextDecoder().decode(bytes), directory),
    }
  }
  const loadModule = async (id: string, base: string, kind: string) => {
    notices.add(`the Tailwind ${kind} ${id} is not run`)
    return { path: id, base, module: kind === 'config' ? {} : () => {} }
  }

  const styles: string[] = []
  for (const { from, name } of entries) {
    const base = dirname(join(app.dir, from))
    try {
      // On its own, as a build compiles each stylesheet that a page or module loads.
      const css = `@import ${JSON.stringify(name)};`
      const compiled = await tailwind.compile(css, { base, loadModule, loadStylesheet })
      styles.push(compiled.build([]))
    } catch (cause) {
      notices.add(`${name} cannot be compiled without the App's configuration: ${cause}`)
    }
  }
  return styles.join('\n')
}
