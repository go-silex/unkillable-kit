import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ResolvedVisualIdentity } from '../../../packages/ui/src/visual-identity/index.ts'
import { appSurfaces, collectGallery, type SurfaceGroup } from '../gallery/collect.ts'
import type { PreviewSurface } from '../gallery/contract.ts'
import { galleryDocument } from '../gallery/document.ts'
import type { LegacyApp } from './app-files.ts'
import type { PlannedItem } from './edits.ts'
import type { InspectedMigration } from './plan.ts'
import { generatedDir } from './record.ts'

type BuildOutput = {
  output: { type: string; fileName: string; source?: string | Uint8Array }[]
}
type ViteModule = { build(config: Record<string, unknown>): Promise<BuildOutput | BuildOutput[]> }

function linkEntries(from: string, to: string, skip: (name: string) => boolean) {
  mkdirSync(to, { recursive: true })
  if (!existsSync(from)) return
  for (const name of readdirSync(from))
    if (!skip(name)) symlinkSync(join(from, name), join(to, name))
}

/** A private copy to compile, so neither Vite's caches nor its output reach the Product. */
function copyApp(app: LegacyApp, root: string): string {
  const dir = join(root, app.name)
  linkEntries(app.root, root, (name) => name === 'apps' || name === '.git')
  mkdirSync(dirname(dir), { recursive: true })
  cpSync(app.dir, dir, {
    recursive: true,
    filter: (path) => !/\/(?:node_modules|dist|\.[^/]+)$/.test(path),
  })
  linkEntries(join(app.dir, 'node_modules'), join(dir, 'node_modules'), (name) =>
    /^\.vite/.test(name),
  )
  return dir
}

/** The CSS the App itself ships, through its own Vite configuration, with files inlined. */
async function appCss(dir: string): Promise<string> {
  const vitePath = createRequire(join(dir, 'package.json')).resolve('vite')
  const vite: ViteModule = await import(/* @vite-ignore */ pathToFileURL(vitePath).href)
  const result = await vite.build({
    root: dir,
    logLevel: 'error',
    build: { write: false, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER },
  })
  return (Array.isArray(result) ? result : [result])
    .flatMap(({ output }) => output)
    .filter(({ type, fileName }) => type === 'asset' && fileName.endsWith('.css'))
    .map(({ source }) =>
      typeof source === 'string' ? source : new TextDecoder().decode(source ?? new Uint8Array()),
    )
    .join('\n')
}

const mediaTypes: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
}

function image(dir: string, label: string, path: string | undefined): string {
  if (!path) return ''
  const file = join(dir, 'public', path.replace(/^(?:\.\/|\/)/, ''))
  const type = mediaTypes[extname(file).toLowerCase()]
  if (!(type && existsSync(file))) return ''
  const data = readFileSync(file).toString('base64')
  return `<img src="data:${type};base64,${data}" alt="${label}" width="32" height="32">`
}

const swatches = ['background', 'card', 'primary', 'secondary', 'muted', 'accent', 'sidebar']

/** Ordinary elements for the App's own rules, and each token pair as the App resolves it. */
function specimen(title: string, marks: string, css: string): PreviewSurface['render'] {
  const pairs = swatches
    .map((role) => {
      const text = role === 'background' ? 'foreground' : `${role}-foreground`
      return `<li style="padding:.6rem .8rem;border:1px solid var(--border,currentColor);border-radius:var(--radius,0);background:var(--${role},transparent);color:var(--${text},inherit)">${role}</li>`
    })
    .join('')
  return ({ mode, locale }) => ({
    stylesheet: css,
    html: `<!doctype html>
<html lang="${locale}" class="${mode}">
<head><meta charset="utf-8"><title>${title}</title></head>
<body><main>${marks}<h1>${title}</h1>
<p>Body text in the App's own styles. <a href="#">Link</a></p>
<form><label>Email <input type="email" value="person@example.test"></label><button type="button">Continue</button></form>
<ul style="display:flex;flex-wrap:wrap;gap:.5rem;padding:0;list-style:none">${pairs}</ul>
</main></body>
</html>`,
  })
}

const escapeHtml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')

async function surfaces(
  label: string,
  dir: string,
  root: string,
  names: { title: string; logo?: string; icon?: string },
  identity?: ResolvedVisualIdentity,
): Promise<SurfaceGroup[]> {
  const marks = image(dir, 'Logo', names.logo) + image(dir, 'Icon', names.icon)
  const render = specimen(escapeHtml(names.title), marks, await appCss(dir))
  const surface: PreviewSurface = {
    id: 'specimen',
    group: label,
    title: 'Compiled App styles',
    source: 'index.html',
    note: 'A fixed specimen under the CSS that the App builds',
    async render(selection) {
      return { ...(await render(selection)), ...(identity ? { identity } : {}) }
    },
  }
  const own = await appSurfaces(root)
  return [
    [
      label,
      [surface, ...own.flatMap(([, list]) => list.map((item) => ({ ...item, group: label })))],
    ],
  ]
}

/** One offline page with the App before and after the plan. The App itself is only read. */
export async function migrationPreview({ plan, app }: InspectedMigration): Promise<string> {
  if (plan.kind === 'unchanged' || !plan.identity)
    throw new Error('Identity migration: nothing to preview')
  const scratch = mkdtempSync(join(tmpdir(), 'kit-identity-preview-'))
  try {
    // A name in markup is escaped there; its value is the text that people read.
    const current = ({ properties, value, source }: PlannedItem) =>
      properties[0] === 'displayName' && typeof value === 'string' ? value : source
    const original = (path: string) => {
      const item = plan.items.find(({ properties }) => properties[0] === path)
      return item && current(item)
    }
    const before = copyApp(app, join(scratch, 'before'))
    const after = copyApp(app, join(scratch, 'after'))
    for (const edit of plan.edits) writeFileSync(join(after, edit.path), edit.after)
    mkdirSync(join(after, generatedDir))
    for (const [name, content] of Object.entries(plan.generated))
      writeFileSync(join(after, generatedDir, name), content)
    const { identity, items } = plan
    // A place left outside the identity still shows its own value after the migration.
    const shown = (path: string, adopted: string | undefined) => {
      const item = items.find(({ properties }) => properties[0] === path)
      return item && item.choice !== 'adopt' ? current(item) : adopted
    }
    const groups = [
      ...(await surfaces('Before', before, join(scratch, 'before'), {
        title: original('displayName') ?? app.name,
        logo: original('assets.logo'),
        icon: original('assets.icon'),
      })),
      ...(await surfaces(
        'After',
        after,
        join(scratch, 'after'),
        {
          title: shown('displayName', identity.displayName) ?? app.name,
          logo: shown('assets.logo', identity.assets.logo),
          icon: shown('assets.icon', identity.assets.icon),
        },
        identity,
      )),
    ]
    return galleryDocument(await collectGallery(groups))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
