import { writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { webIdentity } from '../../packages/config/vite-web-identity.mts'
import { designGallery } from './scripts/design-gallery.ts'
import { webComposition } from './scripts/web-composition.ts'
import { identity, identityAssetUrl } from './src/identity/identity.ts'
import { buildSpaCsp } from './src/lib/csp.ts'

export default defineConfig(({ mode }) => {
  const fileEnv = loadEnv(mode, import.meta.dirname, 'VITE_')
  const spaApiUrl = process.env.VITE_API_URL || fileEnv.VITE_API_URL
  const csp = buildSpaCsp(spaApiUrl)

  /** API origin for Vite proxy (e2e-ci may set E2E_API_URL when using non-default ports). */
  const apiProxyTarget =
    process.env.E2E_API_URL ?? process.env.VITE_API_PROXY ?? 'http://127.0.0.1:8787'

  const frameHeaders = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  }

  const securityHeaders = {
    'Content-Security-Policy': csp.header,
    ...frameHeaders,
  }

  function spaCspPlugin(): Plugin {
    return {
      name: 'kit-spa-csp',
      apply: 'build',
      transformIndexHtml(html) {
        return html.replace(
          '<!-- CSP_INJECT -->',
          `<meta http-equiv="Content-Security-Policy" content="${csp.meta}" />`,
        )
      },
      writeBundle(output) {
        if (!output.dir) return
        writeFileSync(
          join(output.dir, '_headers'),
          [
            '/*',
            `  Content-Security-Policy: ${csp.header}`,
            '  X-Frame-Options: DENY',
            '  X-Content-Type-Options: nosniff',
            '  Referrer-Policy: strict-origin-when-cross-origin',
            '',
          ].join('\n'),
        )
      },
    }
  }

  /**
   * `localhost` resolves to [::1] first: browsers reach 127.0.0.1 only when nothing
   * listens on [::1]:<port>. Fail like a taken port instead of serving another app there.
   */
  function ipv6LoopbackGuard(): Plugin {
    return {
      name: 'kit-ipv6-loopback-guard',
      apply: 'serve',
      configureServer(server) {
        const { port } = server.config.server
        const { promise, resolve, reject } = Promise.withResolvers<void>()
        const probe = createServer()
        probe.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT') resolve()
          else if (error.code === 'EADDRINUSE')
            reject(new Error(`Port ${port} is already in use on [::1]`))
          else reject(error)
        })
        probe.listen({ host: '::1', port, ipv6Only: true }, () => probe.close(() => resolve()))
        return promise
      },
    }
  }

  return {
    plugins: [
      webIdentity({ identity, assetUrl: identityAssetUrl }),
      webComposition(),
      designGallery(),
      react(),
      tailwindcss(),
      spaCspPlugin(),
      ipv6LoopbackGuard(),
    ],
    server: {
      // Loopback only: `true` would listen on every network interface. `localhost` can
      // bind [::1] alone, which would break http://127.0.0.1:5173. `ipv6LoopbackGuard`
      // checks at start that nothing holds [::1]:5173, so http://localhost:5173 falls
      // back to this server.
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      // No CSP here: @vitejs/plugin-react injects an inline Refresh preamble.
      headers: frameHeaders,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
        '/health': {
          target: apiProxyTarget,
          changeOrigin: true,
        },
      },
    },
    preview: {
      headers: securityHeaders,
    },
  }
})
