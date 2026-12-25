import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseKitRoster, ZONES_FILE } from '../lib/kit-apps.ts'
import { sha256 } from '../skin/skin-tree.ts'

export type AppFile = { bytes: Buffer; hash: string; mode: number }
export type LegacyApp = {
  /** Checkout root, real path. */
  root: string
  /** App directory relative to the checkout, for example `apps/acme-web`. */
  name: string
  dir: string
  /** Every regular file the migration may read, keyed by App-relative path. */
  files: Map<string, AppFile>
  /** The App's and the checkout's own configuration files, by name. */
  configs: string[]
}

const sourceRoots = ['index.html', 'package.json', 'src', 'public']
/** Files that shape the App's own styles, under every name their tools accept. */
const buildConfig = /^(?:(?:vite|postcss|tailwind)\.config\.[cm]?[jt]s|\.postcssrc(?:\.\w+)?)$/
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function readAppFile(dir: string, path: string): AppFile {
  const absolute = join(dir, path)
  const entry = lstatSync(absolute)
  if (!entry.isFile()) throw new Error(`Identity migration: ${path} must be a regular file`)
  const bytes = readFileSync(absolute)
  return { bytes, hash: sha256(bytes), mode: entry.mode & 0o7777 }
}

/** Decode without repair: a file that is not UTF-8 is never rewritten. */
export function text(app: LegacyApp, path: string): string {
  const file = app.files.get(path)
  if (!file) throw new Error(`Identity migration: missing ${path}`)
  try {
    return utf8.decode(file.bytes)
  } catch (cause) {
    throw new Error(`Identity migration: ${path} is not UTF-8`, { cause })
  }
}

function collect(dir: string, path: string, files: Map<string, AppFile>) {
  const entry = lstatSync(join(dir, path), { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isDirectory()) {
    // A link could point the preview or a later write outside the Product's App.
    files.set(path, readAppFile(dir, path))
    return
  }
  for (const name of readdirSync(join(dir, path)).sort()) collect(dir, `${path}/${name}`, files)
}

/** Refuse every path that is not a Product-owned App before reading it. */
export function openApp(checkout: string, name: string): LegacyApp {
  const root = realpathSync(resolve(checkout))
  if (!/^apps\/[A-Za-z0-9][\w.-]*$/.test(name))
    throw new Error('Identity migration: name one App directory, for example apps/acme-web')
  const { apps } = parseKitRoster(readFileSync(join(root, ZONES_FILE), 'utf8'))
  if (apps.some((app) => `apps/${app}`.toLowerCase() === name.toLowerCase()))
    throw new Error(`Identity migration: ${name} is Kit-owned; only a Product App can migrate`)
  const dir = join(root, name)
  for (const path of [join(root, 'apps'), dir, join(dir, 'src')]) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
      throw new Error(`Identity migration: ${path} must be a local directory`)
  }
  const files = new Map<string, AppFile>()
  const configsOf = (path: string) =>
    readdirSync(path)
      .filter((file) => buildConfig.test(file))
      .sort()
  const configs = configsOf(dir)
  for (const path of [...sourceRoots, ...configs]) collect(dir, path, files)
  if (!files.has('index.html')) throw new Error(`Identity migration: ${name} has no index.html`)
  const shared = configsOf(root).map((file) => `the checkout's ${file}`)
  return { root, name, dir, files, configs: [...configs, ...shared] }
}
