import type { ResolvedVisualIdentity } from '../../../packages/ui/src/visual-identity/index.ts'
import { collectGallery, type SurfaceGroup } from '../gallery/collect.ts'
import type { PreviewSurface } from '../gallery/contract.ts'
import { galleryDocument } from '../gallery/document.ts'
import type { PlannedItem } from './edits.ts'
import type { InspectedMigration } from './plan.ts'
import { type AppContent, compileStyles, dataUri } from './preview-css.ts'
import { generatedDir } from './record.ts'

function image(content: AppContent, label: string, name: string | undefined): string {
  if (!name) return ''
  const path = `public/${name.replace(/^(?:\.\/|\/)/, '')}`
  const uri = dataUri(path, content.get(path))
  return uri ? `<img src="${uri}" alt="${label}" width="32" height="32">` : ''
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

/**
 * One offline page with the App's styles before and after the plan, and what it cannot show. It is
 * made in memory from the files that the plan read: the App is neither copied nor run.
 */
export async function migrationPreview({
  plan,
  app,
  styles,
}: InspectedMigration): Promise<{ page: string; notices: string[] }> {
  if (plan.kind === 'unchanged' || !plan.identity)
    throw new Error('Identity migration: nothing to preview')
  // A name in markup is escaped there; its value is the text that people read.
  const current = ({ properties, value, source }: PlannedItem) =>
    properties[0] === 'displayName' && typeof value === 'string' ? value : source
  const original = (path: string) => {
    const item = plan.items.find(({ properties }) => properties[0] === path)
    return item && current(item)
  }
  const { identity, items } = plan
  // A place left outside the identity still shows its own value after the migration, and a
  // value that no place shows does not appear.
  const shown = (path: string, adopted: string | undefined) => {
    const item = items.find(({ properties }) => properties[0] === path)
    return item && (item.choice === 'adopt' ? adopted : current(item))
  }
  const before = new Map<string, Uint8Array>(
    [...app.files].map(([path, file]) => [path, file.bytes]),
  )
  const after = new Map(before)
  for (const edit of plan.edits) after.set(edit.path, Buffer.from(edit.after))
  for (const [name, content] of Object.entries(plan.generated))
    after.set(`${generatedDir}/${name}`, Buffer.from(content))

  const notices = new Set<string>()
  const surface = async (
    label: string,
    content: AppContent,
    names: { title: string; logo?: string; icon?: string },
    identity?: ResolvedVisualIdentity,
  ): Promise<SurfaceGroup> => {
    const marks = image(content, 'Logo', names.logo) + image(content, 'Icon', names.icon)
    const css = await compileStyles(app, content, styles, notices)
    const render = specimen(escapeHtml(names.title), marks, css)
    const entry: PreviewSurface = {
      id: 'specimen',
      group: label,
      title: "The App's styles, compiled by the Kit",
      source: 'index.html',
      get note() {
        const prefix = 'preview: '
        const limits = plan.notices
          .filter((notice) => notice.startsWith(prefix))
          .map((notice) => notice.slice(prefix.length))
        return `A fixed specimen, not the App itself. ${[...limits, ...notices].join('; ')}`.trim()
      },
      async render(selection) {
        return { ...(await render(selection)), ...(identity ? { identity } : {}) }
      },
    }
    return [label, [entry]]
  }
  const groups = [
    await surface('Before', before, {
      title: original('displayName') ?? app.name,
      logo: original('assets.logo'),
      icon: original('assets.icon'),
    }),
    await surface(
      'After',
      after,
      {
        title: shown('displayName', identity.displayName) ?? app.name,
        logo: shown('assets.logo', identity.assets.logo),
        icon: shown('assets.icon', identity.assets.icon),
      },
      identity,
    ),
  ]
  return { page: galleryDocument(await collectGallery(groups)), notices: [...notices] }
}
