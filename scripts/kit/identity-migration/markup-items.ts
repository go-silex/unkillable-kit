import { type Expression, type ObjectPropertyKind, parseSync, Visitor } from 'oxc-parser'
import { type LegacyApp, text } from './app-files.ts'
import type { Tag } from './html.ts'
import type { Item } from './model.ts'
import { accepted } from './values.ts'

const lineAt = (source: string, offset: number) => source.slice(0, offset).split('\n').length

/** Product modules, without its tests. */
export const isModule = (path: string) =>
  /\.[cm]?[jt]sx?$/.test(path) && !/\.(?:test|spec)\.|\/(?:test|__tests__)\//.test(path)

/** A value without quotes cannot be replaced by one with a space. */
const replaceable = (item: Item, quoted: boolean): Item =>
  quoted
    ? item
    : {
        ...item,
        choices: ['local'],
        reason: 'put this value in quotes to adopt the identity here',
      }

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decodeHtml = (value: string) =>
  value.replace(/&(?:#(\d{1,6})|(amp|lt|gt|quot|apos));/g, (_, code?: string, name?: string) =>
    code ? String.fromCodePoint(Number(code)) : entities[name!]!,
  )

function nameItem(path: string, id: string, source: string, start: number, raw: string): Item {
  const value = decodeHtml(raw).trim()
  const exact = !/&[#\w]+;/.test(value) && accepted('displayName', value)
  return {
    id: `${path}#${id}`,
    path,
    line: lineAt(source, start),
    source: raw.trim(),
    properties: ['displayName'],
    ...(exact ? { value } : {}),
    choices: ['keep', 'adopt', 'local'],
    adopt: { start, end: start + raw.length, with: 'name' },
  }
}

function assetItem(
  app: LegacyApp,
  item: Pick<Item, 'id' | 'path' | 'line' | 'source' | 'adopt'>,
  role: string,
): Item {
  const file = item.source.replace(/^(?:\.\/|\/)/, '')
  const present = app.files.has(`public/${file}`) && accepted(`assets.${role}`, file)
  return {
    ...item,
    properties: [`assets.${role}`],
    ...(present ? { value: file } : { reason: 'no such local file in public/' }),
    choices: ['keep', 'adopt', 'local'],
  }
}

const page = 'index.html'

/** A tag that a browser may read in another way: the owner decides, and it is never edited. */
const unclearTag = (html: string, { start, end }: Tag): Item => ({
  id: `${page}#tag`,
  path: page,
  line: lineAt(html, start),
  source: html.slice(start, Math.min(end, start + 80)),
  properties: [],
  choices: ['local'],
  reason: 'this tag cannot be read with certainty and stays as it is',
})

function metaItem(html: string, { attributes }: Tag, notices: string[]): Item | undefined {
  const content = attributes.get('content')
  const label = (attributes.get('name') ?? attributes.get('property'))?.value ?? ''
  if (label === 'theme-color') notices.push(`${page}: theme-color stays as it is`)
  if (!(content && /^(?:application-name|apple-mobile-web-app-title|og:site_name)$/.test(label)))
    return undefined
  return replaceable(nameItem(page, label, html, content.start, content.value), content.quoted)
}

function iconItem(app: LegacyApp, html: string, { attributes }: Tag): Item | undefined {
  const href = attributes.get('href')
  if (!(href?.value && /\bicon\b/.test(attributes.get('rel')?.value ?? ''))) return undefined
  const { start, value } = href
  const item = {
    id: `${page}#icon`,
    path: page,
    line: lineAt(html, start),
    source: value,
    adopt: { start, end: start + value.length, with: 'asset' as const },
  }
  return replaceable(assetItem(app, item, 'icon'), href.quoted)
}

export function markupItems(
  app: LegacyApp,
  html: string,
  tags: readonly Tag[],
  notices: string[],
): Item[] {
  const clear = tags.filter((tag) => tag.clear)
  const items: Item[] = []
  const title = clear.find(({ name }) => name === 'title')
  if (title?.text?.trim()) items.push(nameItem(page, 'title', html, title.end, title.text))
  const style = clear.find(({ name }) => name === 'style')
  if (style)
    items.push({
      id: `${page}#style`,
      path: page,
      line: lineAt(html, style.start),
      source: '<style>',
      properties: [],
      choices: ['local'],
      reason: 'inline styles were not inventoried and do not follow the identity',
    })
  for (const tag of clear) {
    const item =
      tag.name === 'meta'
        ? metaItem(html, tag, notices)
        : tag.name === 'link'
          ? iconItem(app, html, tag)
          : undefined
    if (item) items.push(item)
  }
  return [...items, ...tags.filter((tag) => !tag.clear).map((tag) => unclearTag(html, tag))]
}

function shellItem(
  app: LegacyApp,
  path: string,
  source: string,
  property: ObjectPropertyKind,
): Item | undefined {
  if (property.type !== 'Property' || property.key.type !== 'Identifier') return undefined
  const { name } = property.key
  const { value } = property
  if (value.type !== 'Literal' || typeof value.value !== 'string') return undefined
  const adopt = { start: value.start, end: value.end, with: 'text' as const }
  if (name === 'name')
    return {
      ...nameItem(path, name, source, value.start, value.value),
      ...(accepted('displayName', value.value) ? { value: value.value } : {}),
      adopt,
    }
  if (name !== 'logo' && name !== 'icon') return undefined
  const line = lineAt(source, value.start)
  return assetItem(app, { id: `${path}#${name}`, path, line, source: value.value, adopt }, name)
}

/** The value below `as const`, `satisfies` and parentheses, which do not change it. */
function bare(value: Expression | null): Expression | null {
  return value?.type === 'TSAsExpression' ||
    value?.type === 'TSSatisfiesExpression' ||
    value?.type === 'ParenthesizedExpression'
    ? bare(value.expression)
    : value
}

/** Names and assets in the literal `identity` object that earlier shells declare. */
export function shellItems(app: LegacyApp): Item[] {
  const path = 'src/identity/identity.ts'
  if (!app.files.has(path)) return []
  const source = text(app, path)
  const { program, errors } = parseSync(path, source)
  if (errors.length) throw new Error(`Identity migration: ${path} does not parse`)
  const items: Item[] = []
  new Visitor({
    VariableDeclarator({ id, init }) {
      const value = bare(init)
      if (id.type !== 'Identifier' || id.name !== 'identity' || value?.type !== 'ObjectExpression')
        return
      for (const property of value.properties) {
        const item = shellItem(app, path, source, property)
        if (item) items.push(item)
      }
    },
  }).visit(program)
  if (!items.some(({ properties }) => properties[0] === 'displayName'))
    items.push({
      id: `${path}#identity`,
      path,
      line: 1,
      source: path,
      properties: [],
      choices: ['local'],
      reason: 'no literal name was found here; the shell keeps showing its own',
    })
  return items
}

/** Files whose name suggests a logo. `named`: the shell already says which public file it is. */
export function logoCandidates(app: LegacyApp, named: boolean): Item[] {
  return [...app.files.keys()]
    .filter((path) =>
      /^(?:public|src)\/(?:.*\/)?[^/]*logo[^/]*\.(?:svg|png|webp|jpe?g)$/i.test(path),
    )
    .flatMap((path): Item[] => {
      const item = { id: `${path}#logo`, path, line: 1 }
      if (path.startsWith('src/'))
        return [
          {
            ...item,
            source: path,
            properties: [],
            choices: ['local'],
            reason: 'may be a logo; the identity only takes files of public/, so it stays as it is',
          },
        ]
      if (named) return []
      return [
        {
          ...assetItem(app, { ...item, source: path.slice(7) }, 'logo'),
          choices: ['keep', 'local'],
          reason: 'the file name suggests a logo; confirm its role',
        },
      ]
    })
}

/** Values written in components, which no identity token governs. */
export function codeItems(app: LegacyApp): Item[] {
  const items: Item[] = []
  for (const path of app.files.keys()) {
    if (!(path.startsWith('src/') && isModule(path))) continue
    const source = text(app, path)
    const found = [
      ...source.matchAll(/(?<=["'`[\s:])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi),
    ]
    if (!found.length) continue
    items.push({
      id: `${path}#values`,
      path,
      line: lineAt(source, found[0]!.index),
      source: [...new Set(found.map(([value]) => value))].join(', '),
      properties: [],
      choices: ['local'],
      reason: 'colors written in a component do not follow the identity',
    })
  }
  return items
}

/** Components that spell a name the migration would otherwise change in only some places. */
export function nameMentions(app: LegacyApp, name: string): string[] {
  return [...app.files.keys()].filter(
    (path) =>
      path.startsWith('src/') &&
      path !== 'src/identity/identity.ts' &&
      isModule(path) &&
      text(app, path).includes(name),
  )
}
