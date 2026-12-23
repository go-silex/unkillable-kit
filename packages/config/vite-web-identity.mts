/**
 * Shared Vite plugin projecting App-owned Visual Identity into `index.html`,
 * the CSS entry point and a standalone classic `/theme-boot.js` script.
 *
 * `packages/config/` is a tooling-asset directory, not a Package: Vite is
 * resolved from the consuming App's root so no root or `@kit/ui` runtime
 * dependency on `vite` is introduced.
 */
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type * as VisualIdentity from '../ui/src/visual-identity/index.ts'

const bootFile = 'theme-boot.js'
const visualIdentityEntry = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../ui/src/visual-identity/index.ts',
)

type WebIdentityInput = Omit<VisualIdentity.VisualIdentityLayer, 'displayName' | 'contexts'> & {
  name: string
}

export type WebIdentityOptions = {
  identity: WebIdentityInput
  assetUrl?: (path: string, base: string) => string
  bootEntry?: string
  cssEntry?: string
}

type ViteBuildOutput = {
  output: readonly { type: string; isEntry?: boolean; code?: string }[]
}

type ViteModule = {
  build(config: Record<string, unknown>): Promise<unknown>
  runnerImport<T>(moduleId: string, inlineConfig?: Record<string, unknown>): Promise<{ module: T }>
}

export interface WebIdentityPlugin {
  name: string
  enforce: 'pre'
  configResolved(config: { root: string; base: string }): Promise<void>
  configureServer(server: {
    middlewares: {
      use(
        fn: (
          request: { url?: string },
          response: {
            setHeader(name: string, value: string): unknown
            end(chunk: string): unknown
          },
          next: () => void,
        ) => void,
      ): unknown
    }
  }): Promise<void>
  generateBundle(this: {
    emitFile(file: { type: 'asset'; fileName: string; source: string }): string
  }): Promise<void>
  transform(source: string, id: string): string | undefined
  transformIndexHtml: {
    order: 'post'
    handler(html: string): string
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function defaultAssetUrl(path: string, base: string): string {
  return base + path.replace(/^(?:\.\/|\/)/, '')
}

async function loadAppVite(root: string): Promise<ViteModule> {
  const vitePath = createRequire(join(root, 'package.json')).resolve('vite')
  return (await import(/* @vite-ignore */ pathToFileURL(vitePath).href)) as ViteModule
}

function extractBootChunk(result: unknown): string {
  const outputs = Array.isArray(result) ? result : [result]
  for (const output of outputs) {
    if (typeof output !== 'object' || output === null || !('output' in output)) continue
    const chunk = (output as ViteBuildOutput).output.find(
      (item) => item.type === 'chunk' && item.isEntry,
    )
    if (chunk?.type === 'chunk' && typeof chunk.code === 'string') return chunk.code
  }
  throw new Error('Expected one classic theme boot script')
}

/** Project the same App-owned identity into the document and its existing CSS entry. */
export function webIdentity({
  identity,
  assetUrl = defaultAssetUrl,
  bootEntry = 'src/identity/theme-boot.ts',
  cssEntry = 'src/index.css',
}: WebIdentityOptions): WebIdentityPlugin {
  let visual: VisualIdentity.ResolvedVisualIdentity
  let css = ''
  let root: string
  let base: string
  let vite: Promise<ViteModule> | undefined
  let boot: Promise<string> | undefined

  function appVite(): Promise<ViteModule> {
    vite ??= loadAppVite(root)
    return vite
  }

  // A classic, same-origin script runs before the first paint, independent of the App module graph.
  function bootCode(): Promise<string> {
    boot ??= appVite()
      .then((mod) =>
        mod.build({
          configFile: false,
          root,
          publicDir: false,
          logLevel: 'silent',
          build: {
            write: false,
            lib: {
              entry: resolve(root, bootEntry),
              name: 'themeBoot',
              formats: ['iife'],
            },
            minify: true,
          },
        }),
      )
      .then(extractBootChunk)
    return boot
  }

  return {
    name: 'web-identity',
    enforce: 'pre',
    async configResolved(config) {
      root = config.root
      base = config.base
      // Loaded through Vite's module runner so Node need not resolve extensionless TS imports.
      const { module } = await (await appVite()).runnerImport<typeof VisualIdentity>(
        visualIdentityEntry,
        { root },
      )
      const { name, assets, tokens, modes } = identity
      visual = module.resolveVisualIdentity({
        overrides: {
          displayName: name,
          ...(assets === undefined ? {} : { assets }),
          ...(tokens === undefined ? {} : { tokens }),
          ...(modes === undefined ? {} : { modes }),
        },
      })
      css = ''
      if (tokens || modes) css = module.visualIdentityCss(visual)
      if (tokens?.typography?.sans) {
        css += '\n:root { --font-sans: var(--identity-font-sans); }'
      }
    },
    async configureServer(server) {
      const source = await bootCode()
      server.middlewares.use((request, response, next) => {
        if (request.url?.split('?')[0] !== base + bootFile) return next()
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.end(source)
      })
    },
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: bootFile, source: await bootCode() })
    },
    transform(source, id) {
      if (id.split('?')[0] !== resolve(root, cssEntry)) return
      return source.replace('/* WEB_IDENTITY_TOKENS */', css)
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const title = escapeHtml(visual.displayName)
        const { icon, logo } = visual.assets
        const asset = (path: string) => escapeHtml(assetUrl(path, base))
        const parts = [`<title>${title}</title>`]
        if (icon) parts.push(`<link rel="icon" href="${asset(icon)}" />`)
        parts.push(`<script src="${escapeHtml(base + bootFile)}"></script>`)
        const mark = logo ? `<img src="${asset(logo)}" alt="" width="32" height="32" />` : ''
        return html
          .replace('<!-- WEB_IDENTITY_HEAD -->', () => parts.join('\n    '))
          .replace(
            '<!-- WEB_IDENTITY_BRAND -->',
            () => `<div class="boot-brand">${mark}<span>${title}</span></div>`,
          )
      },
    },
  }
}
