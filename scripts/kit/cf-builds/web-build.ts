import { join } from 'node:path'
import { ensureShowcaseInstall } from './install-monorepo'
import { requireDeployBranch } from './require-deploy-branch'
import { ROOT, refuse, run, useShowcasePath } from './runtime'

// Kit showcase SPA only: bun run cf:showcase:build-web → Pages project boilerplate.
useShowcasePath()
if (process.env.KIT_SHOWCASE_DEPLOY !== '1') {
  refuse(`error: refusing build — set KIT_SHOWCASE_DEPLOY=1 (kit showcase only).
  Products: build apps/<product>-web with your own VITE_API_URL.`)
}
requireDeployBranch(ROOT, 'build')
process.env.VITE_API_URL ||= 'https://api.boilerplate.roxabi.dev'
ensureShowcaseInstall(ROOT)
const app = join(ROOT, 'apps/example-web')
run('bun', ['run', 'build'], app)
console.log(`SPA dist ready: ${app}/dist (VITE_API_URL=${process.env.VITE_API_URL})`)
