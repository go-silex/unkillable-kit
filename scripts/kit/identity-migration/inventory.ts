import { existsSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import { parseSync } from 'oxc-parser'
import { identityDestinations } from '../lib/create-product-destinations.ts'
import { generatedHeader } from '../product-identity.ts'
import { buildConfig, type LegacyApp, text } from './app-files.ts'
import { type AtRule, type CssParser, cssParser, type Stylesheet, styleItems } from './css-items.ts'
import { readTags, type Tag } from './html.ts'
import { codeItems, isModule, logoCandidates, markupItems, shellItems } from './markup-items.ts'
import type { Inventory, Item, StyleEntry } from './model.ts'

type Graph = {
  sheets: Stylesheet[]
  /** Sheets that load before the Kit stylesheet, which therefore overrides them. */
  beforeKit: Set<string>
  /** After the Kit import, when a stylesheet of the App makes it. */
  anchor?: Inventory['anchor']
  notices: string[]
  entries: StyleEntry[]
}

function importName(params: string) {
  const match = /^(?:url\(\s*)?(["']?)([^"')\s]+)\1\s*\)?\s*(.*)$/s.exec(params)
  return { name: match?.[2] ?? params, condition: match?.[3]?.trim() ?? '' }
}

type Loading = { layered: boolean; conditional: boolean }
const plain: Loading = { layered: false, conditional: false }

function visitSheet(
  app: LegacyApp,
  parser: CssParser,
  graph: Graph,
  path: string,
  inherited: Loading,
) {
  if (graph.sheets.some((sheet) => sheet.path === path)) return
  const source = text(app, path)
  if (source.includes('/* WEB_IDENTITY_TOKENS */'))
    throw new Error(
      `Identity migration: ${app.name} already projects a typed identity; edit src/identity/identity.ts`,
    )
  // PostCSS drops the mark, which would shift every edit.
  if (source.startsWith('\uFEFF'))
    throw new Error(`Identity migration: remove the byte order mark from ${path}`)
  const root = parser.parse(source, { from: path })
  for (const node of root.nodes) {
    if (node.type !== 'atrule' || (node as AtRule).name !== 'import') continue
    const { name, condition } = importName((node as AtRule).params)
    loadStylesheet(app, parser, graph, path, name, {
      layered: inherited.layered || /^layer\b/.test(condition),
      conditional: inherited.conditional || condition !== '',
      kitAnchor: { path, offset: node.source!.end!.offset },
    })
  }
  graph.sheets.push({ path, root, ...inherited })
}

function loadStylesheet(
  app: LegacyApp,
  parser: CssParser,
  graph: Graph,
  from: string,
  name: string,
  { kitAnchor, ...loading }: Loading & { kitAnchor?: Graph['anchor'] },
) {
  if (/^@kit\/ui\/.+\.css$/.test(name)) {
    graph.anchor = kitAnchor
    graph.beforeKit = new Set(graph.sheets.map(({ path }) => path))
    return
  }
  const local = posix.join(posix.dirname(from), name)
  if (!/^(?:[a-z]+:)?\/\//i.test(name) && app.files.has(local))
    visitSheet(app, parser, graph, local, loading)
  else graph.notices.push(`${from}: ${name} is loaded as is and was not inventoried`)
}

const suffixes = ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts']

/** Modules run depth first, so their stylesheets load in import order. */
function visitModules(
  app: LegacyApp,
  path: string,
  seen: Set<string>,
  onStylesheet: (from: string, name: string) => void,
) {
  if (seen.has(path)) return
  seen.add(path)
  const source = text(app, path)
  const { module } = parseSync(path, source)
  const names = [
    ...module.staticImports.map(({ moduleRequest }) => moduleRequest.value),
    ...module.dynamicImports.map(({ moduleRequest: { start, end } }) =>
      source.slice(start + 1, end - 1),
    ),
  ]
  for (const request of names) {
    const name = request.replace(/\?.*$/, '')
    if (name.endsWith('.css')) {
      onStylesheet(path, name)
      continue
    }
    if (!name.startsWith('.')) continue
    const base = posix.join(posix.dirname(path), name)
    const next = suffixes.map((suffix) => base + suffix).find((file) => app.files.has(file))
    if (next && isModule(next)) visitModules(app, next, seen, onStylesheet)
  }
}

const localPath = (tag: Tag, name: string) => tag.attributes.get(name)?.value.replace(/^\//, '')

/** A link with a medium, or an alternate one, supplies its values only some of the time. */
function loadLinks(app: LegacyApp, parser: CssParser, graph: Graph, tags: readonly Tag[]) {
  for (const tag of tags) {
    const href = localPath(tag, 'href')
    const rel = tag.attributes.get('rel')?.value ?? ''
    if (!(tag.name === 'link' && href && /\bstylesheet\b/i.test(rel))) continue
    const media = tag.attributes.get('media')?.value.trim() ?? ''
    const conditional = !/^(?:all)?$/i.test(media) || /\balternate\b/i.test(rel)
    if (conditional)
      graph.notices.push(`preview: ${href} loads only in some cases and is not shown`)
    else graph.entries.push({ from: 'index.html', name: href })
    loadStylesheet(app, parser, graph, 'index.html', href, { layered: false, conditional })
  }
}

/** Stylesheets in load order: the document, then its entry module and what that imports. */
function stylesheets(app: LegacyApp, tags: readonly Tag[]): Graph {
  const parser = cssParser(app)
  const graph: Graph = { sheets: [], beforeKit: new Set(), notices: [], entries: [] }
  loadLinks(app, parser, graph, tags)
  const seen = new Set<string>()
  for (const tag of tags) {
    const entry = tag.name === 'script' ? localPath(tag, 'src') : undefined
    if (entry && app.files.has(entry) && isModule(entry))
      visitModules(app, entry, seen, (from, name) => {
        graph.entries.push({ from, name })
        loadStylesheet(app, parser, graph, from, name, plain)
      })
  }
  // Reached only through an alias or not at all: they may load before the identity and lose to it.
  for (const path of [...app.files.keys()].filter(isModule))
    visitModules(app, path, seen, (from, name) => {
      graph.entries.push({ from, name })
      graph.notices.push(`preview: ${from} may not load ${name}, which is shown last`)
      loadStylesheet(app, parser, graph, from, name, { layered: true, conditional: true })
    })
  const loaded = new Set(graph.sheets.map(({ path }) => path))
  for (const path of app.files.keys())
    if (path.endsWith('.css') && !loaded.has(path))
      graph.notices.push(`${path}: not loaded by the App, ignored`)
  return graph
}

/** What shapes the App's own styles or views and has no part in the preview. */
function previewLimits(app: LegacyApp): string[] {
  const configs = [
    ...[...app.files.keys()].filter((path) => buildConfig.test(path)),
    ...readdirSync(app.root)
      .filter((name) => buildConfig.test(name))
      .map((name) => `the checkout's ${name}`),
  ]
  const others = [...app.files.keys()].filter(
    (path) =>
      /^src\/gallery\.preview\.tsx?$/.test(path) || /\.(?:s[ac]ss|less|styl|pcss)$/.test(path),
  )
  return [
    ...configs.map((name) => `preview: ${name} is not run; what it changes in the CSS is missing`),
    ...others.map((path) => `preview: ${path} is not shown`),
  ]
}

function importAnchor({ anchor, sheets, beforeKit }: Graph): Inventory['anchor'] {
  if (anchor) return anchor
  const first = sheets.find(({ path, conditional }) => !(conditional || beforeKit.has(path)))
  if (!first) return undefined
  const [node] = first.root.nodes
  const charset = node?.type === 'atrule' && (node as AtRule).name === 'charset'
  return { path: first.path, offset: charset ? node.source!.end!.offset : 0 }
}

function unique(items: Item[]): Item[] {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const count = (seen.get(item.id) ?? 0) + 1
    seen.set(item.id, count)
    return count === 1 ? item : { ...item, id: `${item.id}~${count}` }
  })
}

/**
 * A file that the Product's identity build writes has one owner already, and is not ours to edit.
 * `create-product` fixes where it writes for its own App, whatever the file says; the header
 * identifies any other output.
 */
function refuseProjection(app: LegacyApp) {
  const product = posix.basename(app.name).replace(/-web$/, '')
  const owned = (['web', 'web-shell'] as const).flatMap((starter) => {
    const { build, output } = identityDestinations(product, starter)
    return existsSync(join(app.root, build)) ? [output] : []
  })
  for (const [path, { bytes }] of app.files)
    if (
      owned.includes(`${app.name}/${path}`) ||
      (/\.(?:css|ts)$/.test(path) && bytes.includes(generatedHeader))
    )
      throw new Error(
        `Identity migration: ${app.name}/${path} already projects config/product/identity; edit that source and run its build.ts`,
      )
}

/** Read where the App carries identity today. Reads only the snapshot; writes nothing. */
export function inventory(app: LegacyApp): Inventory {
  refuseProjection(app)
  const html = text(app, 'index.html')
  const tags = readTags(html)
  const graph = stylesheets(
    app,
    tags.filter(({ clear }) => clear),
  )
  const { notices, sheets, beforeKit } = graph
  const shell = shellItems(app)
  const items = [
    ...markupItems(app, html, tags, notices),
    ...shell,
    ...(shell.some(({ properties }) => properties[0] === 'assets.logo') ? [] : logoCandidates(app)),
    ...styleItems(sheets, beforeKit),
    ...codeItems(app),
  ]
  return {
    items: unique(items),
    notices: [...notices, ...previewLimits(app)],
    styles: graph.entries,
    anchor: importAnchor(graph),
  }
}
