import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { kitAppPrefix, readKitRoster } from './lib/kit-apps.ts'

export function kitAppPrefixes(root: string): Set<string> {
  return new Set(readKitRoster(root).apps.map(kitAppPrefix))
}

// ADR-0024 D2: a Product App is an apps/<name> workspace outside the protected Kit App prefixes.
export function isProductApp(workspace: string, kitApps: Set<string>): boolean {
  return /^apps\/[^/]+$/.test(workspace) && !kitApps.has(`${workspace}/`)
}

function requireAppScripts(manifest: string, workspace: string) {
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
    scripts?: Record<string, unknown>
  }
  for (const script of ['typecheck', 'test:coverage']) {
    const command = pkg?.scripts?.[script]
    if (typeof command !== 'string' || command.trim() === '')
      throw new Error(`${workspace} must declare a non-empty ${script} script`)
  }
}

export function productCoverageOrder(
  root: string,
  order: string[],
  env: NodeJS.ProcessEnv,
): string[] {
  if (
    env.COVERAGE_PRODUCT_ONLY !== '1' ||
    env.GITHUB_ACTIONS === 'true' ||
    env.COVERAGE_ONLY ||
    env.COVERAGE_CHANGED_BASE ||
    env.COVERAGE_LIST_ONLY === '1'
  )
    throw new Error('test-coverage: invalid Product coverage selection')
  const apps = productAppWorkspaces(root)
  if (!apps.length || apps.some((app) => !order.includes(app)))
    throw new Error('test-coverage: incomplete Product coverage selection')
  return order.filter((workspace) => apps.includes(workspace))
}

export function productAppWorkspaces(root: string): string[] {
  const kitApps = kitAppPrefixes(root)
  const appsDir = join(root, 'apps')
  if (!existsSync(appsDir)) return []

  const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    workspaces?: unknown
  }
  // Coverage discovery accepts `<base>/*`; only `apps/*` yields canonical direct App paths.
  const discoversApps =
    Array.isArray(rootManifest?.workspaces) && rootManifest.workspaces.includes('apps/*')
  const workspaces: string[] = []
  for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const workspace = `apps/${entry.name}`
    if (!isProductApp(workspace, kitApps)) continue
    const manifest = join(root, workspace, 'package.json')
    if (!existsSync(manifest)) continue
    if (!discoversApps)
      throw new Error(
        `${workspace} is outside root workspace discovery (missing apps/* in package.json workspaces)`,
      )

    requireAppScripts(manifest, workspace)
    workspaces.push(workspace)
  }
  return workspaces.sort()
}
