import { posix } from 'node:path'
import {
  type ResolvedVisualIdentity,
  visualIdentityCss,
} from '../../../packages/ui/src/visual-identity/index.ts'
import { type LegacyApp, text } from './app-files.ts'
import { cssParser, type Declaration, type Rule } from './css-items.ts'
import type { Choice, Inventory, Item } from './model.ts'
import { generatedDir, isEditable } from './record.ts'
import { colorPath, colorRoles, modes, readValue, sameValue } from './values.ts'

export type PlannedItem = Item & { choice?: Choice }
export type PlannedEdit = { path: string; before: string; after: string }

export const isSet = (identity: ResolvedVisualIdentity, path: string) =>
  identity.provenance[path] !== 'neutral'

const tokenProperties: Record<string, readonly string[]> = {
  '--font-sans': ['tokens.typography.sans'],
  '--radius': ['tokens.radii.base'],
  '--identity-spacing-unit': ['tokens.spacing.unit'],
  '--identity-density': ['tokens.density.scale'],
  '--identity-shadow-raised': ['x', 'y', 'blur', 'color'].map(
    (key) => `tokens.shadows.raised.${key}`,
  ),
  ...Object.fromEntries(
    [...colorRoles].map((role) => [`--${role}`, modes.map((mode) => colorPath(mode, role))]),
  ),
}

/** A kept `:root` loads after the identity, so without its `.dark` twin it also decides dark mode. */
function refuseUncoveredDark(
  items: readonly PlannedItem[],
  identity: ResolvedVisualIdentity,
  conflicts: string[],
) {
  for (const role of colorRoles) {
    const light = colorPath('light', role)
    const dark = colorPath('dark', role)
    const declared = items.filter(({ token }) => token === `--${role}`)
    const twins = declared.filter(({ properties: [first] }) => first === dark)
    if (twins.length === 0 || twins.some(({ choice }) => choice !== 'adopt')) continue
    for (const { id, choice, properties, value } of declared)
      if (
        choice === 'keep' &&
        properties.includes(light) &&
        !sameValue(readValue(identity, dark), value)
      )
        conflicts.push(
          `${id}: it would replace the adopted dark value; adopt it too, or keep ${twins.at(-1)!.id}`,
        )
  }
}

/** The variable that supplies an adopted place. */
const suppliedBy = ({ token, adopt }: PlannedItem) =>
  token ?? (adopt?.with.startsWith('--') ? adopt.with : undefined)

const mixed = 'adopt or leave every declaration of the token, not a mix'

/** The variables that the App keeps for itself, with what adopting one of them would break. */
function localVariables(items: readonly PlannedItem[]): Map<string, string> {
  const tokens = items.flatMap(({ choice, token }) => (choice === 'local' && token ? [token] : []))
  const variables = new Map(tokens.map((token) => [token, mixed]))
  // It only repeats the other variable, so it has no value of its own to supply.
  if (variables.has('--identity-font-sans') && !variables.has('--font-sans'))
    variables.set(
      '--font-sans',
      'nothing would supply the adopted font, because --identity-font-sans stays local; leave every declaration of --font-sans as it is',
    )
  return variables
}

/** The declarations that must exist for the identity to take effect, and no other. */
export function projectedTokens(
  items: readonly PlannedItem[],
  identity: ResolvedVisualIdentity,
  conflicts: string[],
) {
  const names = new Set(
    Object.entries(tokenProperties)
      .filter(([, paths]) => paths.some((path) => isSet(identity, path)))
      .map(([name]) => name),
  )
  const adopted = new Set(
    items.flatMap((item) => (item.choice === 'adopt' ? (suppliedBy(item) ?? []) : [])),
  )
  for (const name of adopted) names.add(name)
  if (names.has('--font-sans')) names.add('--identity-font-sans')
  // Removing a scoped font also needs a font from elsewhere, unless the App still declares one.
  if (
    items.some(({ choice, source }) => choice === 'adopt' && source.startsWith('--font-sans:')) &&
    !items.some(({ choice, token }) => choice !== 'adopt' && token === '--font-sans')
  )
    adopted.add('--font-sans')
  for (const [name, reason] of localVariables(items)) {
    names.delete(name)
    if (adopted.has(name)) conflicts.push(`${name}: ${reason}`)
  }
  refuseUncoveredDark(items, identity, conflicts)
  return names
}

/** Color tokens whose light value nobody set or gave up, so the App must keep its own absence. */
function darkOnlyTokens(items: readonly PlannedItem[], identity: ResolvedVisualIdentity) {
  const givesUpLight = ({ choice, token, adopt, properties }: PlannedItem, role: string) =>
    choice === 'adopt' &&
    (token === `--${role}` || adopt?.with === `--${role}`) &&
    !(properties.length === 1 && properties[0] === colorPath('dark', role))
  return new Set(
    [...colorRoles]
      .filter(
        (role) =>
          !(
            isSet(identity, colorPath('light', role)) ||
            items.some((item) => givesUpLight(item, role))
          ),
      )
      .map((role) => `--${role}`),
  )
}

export function stylesheet(
  app: LegacyApp,
  items: readonly PlannedItem[],
  identity: ResolvedVisualIdentity,
  names: ReadonlySet<string>,
): string {
  const darkOnly = darkOnlyTokens(items, identity)
  const root = cssParser(app).parse(
    `${visualIdentityCss(identity)}\n:root {\n  --font-sans: var(--identity-font-sans);\n}\n`,
  )
  for (const rule of [...root.nodes]) {
    const light = (rule as Rule).selector === ':root'
    for (const node of [...(rule.nodes ?? [])] as Declaration[])
      if (!names.has(node.prop) || (light && darkOnly.has(node.prop))) node.remove()
    if (rule.nodes?.length === 0) rule.remove()
  }
  return `/* Generated by the identity migration together with identity.json. Do not edit. */\n${root
    .toString()
    .trim()}\n`
}

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

function replacement(item: PlannedItem, identity: ResolvedVisualIdentity): string | undefined {
  const { adopt, properties } = item
  if (!adopt || adopt.with === 'nothing') return ''
  if (adopt.with.startsWith('--')) {
    const property = item.source.slice(0, item.source.indexOf(':'))
    const priority = item.source.endsWith('!important') ? ' !important' : ''
    return `${property}: var(${adopt.with})${priority};`
  }
  if (!isSet(identity, properties[0]!)) return undefined
  const value = String(readValue(identity, properties[0]!))
  if (adopt.with === 'name') return escapeHtml(value)
  if (adopt.with === 'asset') return `/${value.replace(/^(?:\.\/|\/)/, '')}`
  return `'${JSON.stringify(value).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`
}

type Splice = { start: number; end: number; text: string }

function applySplices(source: string, splices: Splice[]): string {
  let result = source
  for (const { start, end, text: inserted } of splices.sort((a, b) => b.start - a.start)) {
    let from = start
    let to = end
    if (!inserted) {
      // Drop the whole line when the declaration was alone on it.
      while (/[ \t]/.test(result[from - 1] ?? '')) from--
      const newline = /^[ \t]*\r?\n/.exec(result.slice(to))
      if (newline && (from === 0 || result[from - 1] === '\n')) to += newline[0].length
      else from = start
    }
    result = result.slice(0, from) + inserted + result.slice(to)
  }
  return result
}

export function plannedEdits(
  app: LegacyApp,
  items: readonly PlannedItem[],
  identity: ResolvedVisualIdentity,
  anchor: Inventory['anchor'],
  conflicts: string[],
): PlannedEdit[] {
  const splices = new Map<string, Splice[]>()
  const add = (path: string, splice: Splice) => {
    splices.set(path, [...(splices.get(path) ?? []), splice])
  }
  if (anchor) {
    const from = posix.relative(posix.dirname(anchor.path), `${generatedDir}/identity.css`)
    const statement = `@import "${from.startsWith('.') ? from : `./${from}`}";`
    const inserted = anchor.offset ? `\n${statement}` : `${statement}\n`
    add(anchor.path, { start: anchor.offset, end: anchor.offset, text: inserted })
  } else conflicts.push('The App loads no stylesheet of its own that could import the identity')
  for (const item of items) {
    if (item.choice !== 'adopt' || !item.adopt) continue
    const inserted = replacement(item, identity)
    if (inserted === undefined)
      conflicts.push(`${item.id}: nothing to adopt; the target has no ${item.properties[0]}`)
    else add(item.path, { start: item.adopt.start, end: item.adopt.end, text: inserted })
  }
  return [...splices].sort().flatMap(([path, list]) => {
    if (!isEditable(path)) {
      conflicts.push(`${path}: only index.html and files in src/ can be migrated; move it to src/`)
      return []
    }
    const before = text(app, path)
    const after = applySplices(before, list)
    return after === before ? [] : [{ path, before, after }]
  })
}
