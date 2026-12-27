import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isCssColor } from '../design-document/css-color.ts'
import type { LegacyApp } from './app-files.ts'
import type { Item } from './model.ts'
import { convert, isIdentityToken, isNeutral, type Mode, modes, tokenPaths } from './values.ts'

/** The PostCSS nodes used here; Vite, which the App declares, supplies the parser. */
type Position = { start?: { offset: number; line: number }; end?: { offset: number } }
type Node = { type: string; parent?: Node; nodes?: Node[]; source?: Position; remove(): void }
export type AtRule = Node & { name: string; params: string }
export type Rule = Node & { selector: string }
export type Declaration = Node & { prop: string; value: string; important?: boolean }
type Root = Node & {
  nodes: Node[]
  walkDecls(visit: (node: Declaration) => void): void
}
export type CssParser = { parse(source: string, options?: { from?: string }): Root }

export function cssParser(app: LegacyApp): CssParser {
  const vite = createRequire(join(app.dir, 'package.json')).resolve('vite')
  return createRequire(vite)('postcss') as CssParser
}

const lightSelectors = new Set([':root'])
const darkSelectors = new Set(['.dark', ':root.dark', 'html.dark', '.dark:root'])
const pageSelectors = new Set([':root', 'html', 'body'])

export type Stylesheet = { path: string; root: Root; layered: boolean; conditional: boolean }

type Place = {
  sheet: Stylesheet
  node: Declaration
  selectors: string[]
  context: string
  layered: boolean
  /** The modes it sets for the whole page; absent in a scope, a state or a condition. */
  pageModes?: readonly Mode[] | undefined
}

const splitSelector = (rule: Node) => (rule as Rule).selector.split(',').map((part) => part.trim())
/** A cascade layer or a Tailwind theme: it changes the priority, not where a value applies. */
const isLayer = ({ type, name }: Node & { name?: string }) =>
  type === 'atrule' && (name === 'layer' || name === 'theme')

function place(sheet: Stylesheet, node: Declaration): Place {
  const parents: Node[] = []
  for (let parent = node.parent; parent && parent.type !== 'root'; parent = parent.parent)
    parents.unshift(parent)
  const context = parents.map((parent) => {
    if (parent.type !== 'atrule') return (parent as Rule).selector.replace(/\s+/g, ' ')
    const { name, params } = parent as AtRule
    return `@${name}${params ? ` ${params}` : ''}`
  })
  const [rule] = parents
  // Only a plain, unconditional, top-level rule has the simple cascade the mapping relies on.
  const plain = parents.length === 1 && rule!.type === 'rule' && !sheet.conditional
  const last = parents.at(-1)!
  let pageModes: readonly Mode[] | undefined
  if (!sheet.conditional && parents.slice(0, -1).every(isLayer)) {
    if (last.type === 'rule') pageModes = appliedModes(splitSelector(last))
    else if (isLayer(last)) pageModes = modes
  }
  return {
    sheet,
    node,
    selectors: plain ? splitSelector(rule!) : [],
    context: context.join(' '),
    layered: sheet.layered || parents.some(isLayer),
    pageModes,
  }
}

function appliedModes(selectors: readonly string[]): readonly Mode[] | undefined {
  const known = selectors.every((name) => lightSelectors.has(name) || darkSelectors.has(name))
  if (!known || selectors.length === 0) return undefined
  return modes.filter((mode) =>
    selectors.some((name) => (mode === 'light' ? lightSelectors : darkSelectors).has(name)),
  )
}

function base({ sheet, node, context }: Place) {
  const { start, end } = node.source!
  return {
    id: `${sheet.path}#${context} ${node.prop}`,
    path: sheet.path,
    line: start!.line,
    source: `${node.prop}: ${node.value}${node.important ? ' !important' : ''}`,
    span: { start: start!.offset, end: end!.offset },
  }
}

type Token = Place & { applies: readonly Mode[]; order: number }

/** `:root` supplies dark mode too, unless a later `.dark` declaration replaces it. */
function tokenItem(token: Token, all: readonly Token[], beforeKit: ReadonlySet<string>): Item {
  const { span, ...item } = base(token)
  const { prop, value } = token.node
  const twins = all.filter(({ node }) => node.prop === prop)
  const hasDark = twins.some(({ applies }) => !applies.includes('light'))
  const applies = token.applies.includes('light') && !hasDark ? modes : token.applies
  const properties = tokenPaths(prop, applies)
  const typed = convert(properties[0]!, value)
  const neutral = properties.every((path) => isNeutral(path, value))
  let reason: string | undefined
  if (beforeKit.has(token.sheet.path)) reason = 'loads before @kit/ui, which overrides it'
  else if (
    !token.applies.includes('light') &&
    twins.some(({ applies: other, order }) => other.includes('light') && order > token.order)
  )
    reason = 'a later :root declaration may override it'
  else if (typed === undefined && !neutral) reason = 'no exact typed form'
  return {
    ...item,
    properties,
    token: prop,
    ...(typed === undefined || reason ? {} : { value: typed }),
    ...(neutral && !reason ? { neutral } : {}),
    choices: ['keep', 'adopt', 'local'],
    ...(reason ? { reason } : {}),
    adopt: { ...span, with: 'nothing' },
  }
}

function pageProperty({ prop, value }: Declaration) {
  if (prop === 'color') return { role: 'foreground', variable: '--foreground' as const }
  if (prop === 'background-color' || (prop === 'background' && isCssColor(value)))
    return { role: 'background', variable: '--background' as const }
  if (prop === 'font-family') return { variable: '--identity-font-sans' as const }
}

/** A literal on the page itself: its role is inferred, so the owner confirms it. */
function pageItem(at: Place): Item | undefined {
  const target = pageProperty(at.node)
  if (!target || at.layered || at.selectors.length === 0) return undefined
  if (!at.selectors.every((name) => pageSelectors.has(name))) return undefined
  const { span, ...item } = base(at)
  const properties = target.role
    ? tokenPaths(`--${target.role}`, modes)
    : tokenPaths('--font-sans', modes)
  const typed = convert(properties[0]!, at.node.value)
  return {
    ...item,
    properties,
    ...(typed === undefined ? {} : { value: typed }),
    choices: ['keep', 'adopt', 'local'],
    reason: `written directly on the page; keep makes it the App-wide ${target.role ?? 'font family'}`,
    adopt: { ...span, with: target.variable },
  }
}

const inherited = /^(?:inherit|initial|unset|revert|revert-layer|transparent|currentcolor|none)$/i

function isLiteral({ prop, value }: Declaration): boolean {
  // A variable that the identity itself declares: this value competes with it.
  if (prop.startsWith('--identity-')) return true
  if (prop === 'font-family') return !(value.includes('var(') || inherited.test(value))
  // The family is the last part of the shorthand.
  if (prop === 'font') return !(/var\([^()]*\)$/.test(value) || inherited.test(value))
  if (/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lch|lab|color)\(/i.test(value)) return true
  if (!/color|background|border|outline|shadow|fill|stroke|^--/.test(prop)) return false
  return value.split(/[\s,()]+/).some((word) => !inherited.test(word) && isCssColor(word))
}

function customItem(path: string, nodes: readonly Declaration[]): Item {
  const values = nodes.map(({ prop, value, source }) => `${source!.start!.line} ${prop}: ${value}`)
  return {
    id: `${path}#custom`,
    path,
    line: nodes[0]!.source!.start!.line,
    source: values.join('; '),
    properties: [],
    choices: ['local'],
    reason: 'custom styles that do not follow the identity',
  }
}

/** A token whose priority or place the identity cannot represent; only a whole page can adopt it. */
function overrideItem(at: Place): Item {
  const { span, ...item } = base(at)
  const applies = tokenModes(at)
  const light = applies?.includes('light')
  return {
    ...item,
    properties: applies && !light ? tokenPaths(at.node.prop, applies) : [],
    // A layered declaration loses to the identity, so leaving it alone must exclude the token.
    ...(at.layered || light ? { token: at.node.prop } : {}),
    ...(applies
      ? {
          choices: ['adopt', 'local'],
          reason: 'an identity token in a cascade layer or marked !important',
          adopt: { ...span, with: 'nothing' },
        }
      : {
          choices: ['local'],
          reason: 'a scoped or conditional override of an identity token, which stays in the App',
        }),
  }
}

/** A variable of the identity itself, set where the identity would win: only the App can keep it. */
function variableItem(at: Place): Item {
  const { span: _, ...item } = base(at)
  return {
    ...item,
    properties: [],
    token: at.node.prop,
    choices: ['local'],
    reason: 'sets a variable of the identity, which leaves it to the App',
  }
}

/** The modes a page-level token supplies; radius and font have no dark variant. */
function tokenModes({ node, pageModes }: Place): readonly Mode[] | undefined {
  const shared = node.prop === '--radius' || node.prop === '--font-sans'
  return shared && !pageModes?.includes('light') ? undefined : pageModes
}

/** The same, for a declaration that also has the simple cascade the mapping relies on. */
const plainModes = (at: Place) => (at.layered || at.node.important ? undefined : tokenModes(at))

function sheetItems(sheet: Stylesheet, tokens: Token[], beforeKit: ReadonlySet<string>): Item[] {
  const items: Item[] = []
  const custom: Declaration[] = []
  sheet.root.walkDecls((node) => {
    if ((node.parent as AtRule).name === 'font-face') return
    const at = place(sheet, node)
    if (isIdentityToken(node.prop)) {
      const applies = plainModes(at)
      if (applies) tokens.push({ ...at, applies, order: tokens.length })
      else items.push(overrideItem(at))
      return
    }
    if (node.prop.startsWith('--identity-') && (at.layered || beforeKit.has(sheet.path))) {
      items.push(variableItem(at))
      return
    }
    if (!isLiteral(node)) return
    const page = pageItem(at)
    if (page) items.push(page)
    else custom.push(node)
  })
  return custom.length ? [...items, customItem(sheet.path, custom)] : items
}

/** Classify every declaration of the loaded stylesheets, in load order. */
export function styleItems(sheets: readonly Stylesheet[], beforeKit: ReadonlySet<string>): Item[] {
  const tokens: Token[] = []
  const items = sheets.flatMap((sheet) => sheetItems(sheet, tokens, beforeKit))
  return [...tokens.map((token) => tokenItem(token, tokens, beforeKit)), ...items]
}
