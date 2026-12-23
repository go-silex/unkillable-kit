import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { webIdentity } from '../../packages/config/vite-web-identity.mts'
import { identity, identityAssetUrl } from './src/identity/identity.ts'

export default defineConfig({
  plugins: [webIdentity({ identity, assetUrl: identityAssetUrl }), react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true } },
  },
})
