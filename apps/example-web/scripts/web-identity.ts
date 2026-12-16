import { resolve } from 'node:path'
import type { ResolvedVisualIdentity } from '@kit/ui/visual-identity'
import { build, type Plugin, runnerImport } from 'vite'
import { identity, identityAssetUrl } from '../src/identity/identity.ts'
import type * as Projection from './identity-projection'

const bootFile = 'theme-boot.js'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** Project the same App-owned identity into the document and its existing CSS entry. */
export function webIdentity(): Plugin {
  let visual: ResolvedVisualIdentity
  let css = ''
  let root: string
  let base: string
  let boot: Promise<string> | undefined

  // A classic, same-origin script runs before the first paint, independent of the App module graph.
  function bootCode() {
    boot ??= build({
      configFile: false,
      root,
      publicDir: false,
      logLevel: 'silent',
      build: {
        write: false,
        lib: {
          entry: resolve(root, 'src/identity/theme-boot.ts'),
          name: 'themeBoot',
          formats: ['iife'],
        },
        minify: true,
      },
    }).then((result) => {
      const outputs = Array.isArray(result) ? result : [result]
      for (const output of outputs) {
        if (!('output' in output)) continue
        const chunk = output.output.find((item) => item.type === 'chunk' && item.isEntry)
        if (chunk?.type === 'chunk') return chunk.code
      }
      throw new Error('Expected one classic theme boot script')
    })
    return boot
  }

  return {
    name: 'web-identity',
    enforce: 'pre',
    async configResolved(config) {
      root = config.root
      base = config.base
      const { module } = await runnerImport<typeof Projection>(
        resolve(root, 'scripts/identity-projection.ts'),
        { root },
      )
      const { name, storageKeys: _storageKeys, ...layer } = identity
      visual = module.resolveVisualIdentity({ overrides: { ...layer, displayName: name } })
      if (layer.tokens || layer.modes) css = module.visualIdentityCss(visual)
      if (layer.tokens?.typography?.sans) {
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
      if (id.split('?')[0] !== resolve(root, 'src/index.css')) return
      return source.replace('/* WEB_IDENTITY_TOKENS */', css)
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const title = escapeHtml(visual.displayName)
        const { icon, logo } = visual.assets
        const asset = (path: string) => escapeHtml(identityAssetUrl(path, base))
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
