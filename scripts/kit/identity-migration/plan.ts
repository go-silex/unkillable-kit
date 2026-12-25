import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  type ResolvedVisualIdentity,
  resolveVisualIdentity,
  type VisualIdentityInput,
  type VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity/index.ts'
import { importDesignDocument } from '../design-document/index.ts'
import { sha256 } from '../skin/skin-tree.ts'
import { type LegacyApp, openApp } from './app-files.ts'
import {
  isSet,
  type PlannedEdit,
  type PlannedItem,
  plannedEdits,
  projectedTokens,
  stylesheet,
} from './edits.ts'
import { inventory } from './inventory.ts'
import { nameMentions } from './markup-items.ts'
import type { Choice, Inventory, Item, StyleEntry } from './model.ts'
import { readRecord, recordState } from './record.ts'
import { refuseLeftovers } from './replace.ts'
import { readValue, sameValue, setValue } from './values.ts'

type TargetLayers = Pick<VisualIdentityInput, 'skin' | 'document'>
export type MigrationInput = {
  checkout: string
  /** Checkout-relative Product App, for example `apps/acme-web`. */
  app: string
  /**
   * Without a target, the App's own values become the identity. A `document` path names the
   * Product's DESIGN.md in this checkout and is read again at every check, publication included.
   * Layers are already normalized by the caller, who answers for their source.
   */
  target?: Omit<TargetLayers, 'document'> & { document?: string | VisualIdentityLayer }
  /** The owner's choice for each inventoried place, by item ID. */
  decisions?: Readonly<Record<string, Choice>>
}

export type MigrationPlan = {
  /** Digest of everything the owner reviewed: sources, target, decisions and result. */
  id: string
  kind: 'migrate' | 'unchanged'
  items: PlannedItem[]
  /** Everything that must be settled before the plan can be applied. */
  conflicts: string[]
  notices: string[]
  /** The identity after migration; absent while it does not resolve. */
  identity?: ResolvedVisualIdentity
  edits: PlannedEdit[]
  /** New files, relative to the generated directory. */
  generated: Record<string, string>
}
export type InspectedMigration = {
  plan: MigrationPlan
  app: LegacyApp
  request: string
  /** What the preview compiles, in load order. */
  styles: StyleEntry[]
  /** Checkout-relative path of the Product source, when the target names one. */
  source?: string
}

function readTarget(root: string, { document, ...others }: NonNullable<MigrationInput['target']>) {
  if (typeof document !== 'string')
    return { layers: { ...others, ...(document ? { document } : {}) }, notices: [] }
  const file = realpathSync(resolve(root, document))
  const source = relative(root, file)
  if (isAbsolute(source) || /^\.\.(?:[\\/]|$)/.test(source))
    throw new Error(`Identity migration: ${document} must be in this checkout, with the App`)
  const { layer, diagnostics } = importDesignDocument(readFileSync(file, 'utf8'))
  const notices = diagnostics.map((diagnostic) => `${source}: ${JSON.stringify(diagnostic)}`)
  // The Product's own build can add a Skin and overrides. That is code, so it is never run here.
  if (existsSync(join(dirname(file), 'build.ts')))
    notices.push(
      `${join(dirname(source), 'build.ts')}: not read; a Skin or overrides that it adds are not in this target`,
    )
  return { layers: { ...others, document: layer }, source, notices }
}

function decisionReason(
  item: Item,
  target: ResolvedVisualIdentity,
  items: readonly Item[],
): string | undefined {
  if (item.reason) return item.reason
  if (item.properties.length && item.value === undefined && !item.neutral)
    return 'no exact typed form'
  for (const path of item.properties) {
    if (isSet(target, path) && !sameValue(readValue(target, path), item.value))
      return `the target sets ${path} to ${JSON.stringify(readValue(target, path))}`
    const other = items.find(
      (candidate) =>
        candidate.properties.includes(path) &&
        !(sameValue(candidate.value, item.value) && candidate.neutral === item.neutral),
    )
    if (other) return `${other.id} gives ${path} another value`
  }
  return undefined
}

/** Settle each place from an explicit decision, or keep it when nothing competes with it. */
function decide(
  found: Inventory,
  target: ResolvedVisualIdentity,
  decisions: Readonly<Record<string, Choice>>,
) {
  const conflicts: string[] = []
  for (const id of Object.keys(decisions)) {
    if (!found.items.some((item) => item.id === id)) conflicts.push(`${id}: no such item`)
  }
  const items = found.items.map((item): PlannedItem => {
    const reason = decisionReason(item, target, found.items)
    // Only an exact value, or a Kit default that no target replaces, can stay in the identity.
    const canKeep =
      item.value !== undefined ||
      (item.neutral && !item.properties.some((path) => isSet(target, path)))
    const choices = item.choices.filter((choice) => choice !== 'keep' || canKeep)
    const settled = { ...item, choices, ...(reason ? { reason } : {}) }
    const choice = Object.hasOwn(decisions, item.id) ? decisions[item.id] : undefined
    if (choice !== undefined && choices.includes(choice)) return { ...settled, choice }
    if (choice !== undefined)
      conflicts.push(`${item.id}: "${choice}" is not one of ${choices.join(', ')}`)
    else if (!reason) return { ...settled, choice: 'keep' }
    else conflicts.push(`${item.id}: decide ${choices.join(' or ')} (${reason})`)
    return settled
  })
  return { items, conflicts }
}

/** Kept values become the local layer, above the target, as they are in the App's cascade. */
function keptLayer(items: readonly PlannedItem[], conflicts: string[]): VisualIdentityLayer {
  const layer: VisualIdentityLayer = {}
  const owners = new Map<string, PlannedItem>()
  for (const item of items) {
    if (item.choice !== 'keep') continue
    for (const path of item.properties) {
      const owner = owners.get(path)
      if (owner && !(sameValue(owner.value, item.value) && owner.neutral === item.neutral))
        conflicts.push(`${path}: keep only one of ${owner.id} and ${item.id}`)
      owners.set(path, item)
      if (item.value !== undefined) setValue(layer, path, item.value)
    }
  }
  return layer
}

function checkIdentity(
  app: LegacyApp,
  identity: ResolvedVisualIdentity,
  items: readonly PlannedItem[],
): string[] {
  const conflicts: string[] = []
  for (const role of ['logo', 'icon'] as const) {
    const file = identity.assets[role]?.replace(/^(?:\.\/|\/)/, '')
    if (file && !app.files.has(`public/${file}`))
      conflicts.push(`assets.${role}: add ${file} to the App's public/ first`)
  }
  const names = new Set(
    items
      .filter(({ properties, choice }) => properties[0] === 'displayName' && choice === 'adopt')
      .map(({ value }) => value),
  )
  for (const name of names) {
    if (typeof name !== 'string' || name === identity.displayName) continue
    for (const path of nameMentions(app, name))
      conflicts.push(`${path}: still spells "${name}"; change it first or keep the name`)
  }
  return conflicts
}

function resolveLayers(
  input: VisualIdentityInput,
  conflicts: string[],
): ResolvedVisualIdentity | undefined {
  try {
    return resolveVisualIdentity(input)
  } catch (cause) {
    conflicts.push(`The identity does not resolve: ${(cause as Error).message}`)
    return undefined
  }
}

/** Build the whole proposal from one snapshot of the App. Never writes. */
export function inspectMigration(
  { checkout, app: name, target = {}, decisions = {} }: MigrationInput,
  ownScratch?: string,
): InspectedMigration {
  const app = openApp(checkout, name)
  refuseLeftovers(app.dir, ownScratch)
  const { layers: targetLayers, source, notices } = readTarget(app.root, target)
  const request = sha256(JSON.stringify([targetLayers, source, Object.entries(decisions).sort()]))
  const origin = source === undefined ? {} : { source }
  const record = readRecord(app.dir)
  if (record) {
    const edited = recordState(app.dir, record, request)
    const plan: MigrationPlan = {
      id: sha256(JSON.stringify([app.dir, request, record])),
      kind: 'unchanged',
      items: [],
      conflicts: [],
      notices: [
        ...notices,
        ...edited.map(
          (path) =>
            `${path}: edited in the App since the migration, or before an application that was undone; left as it is`,
        ),
      ],
      edits: [],
      generated: {},
    }
    return { plan, app, request, styles: [], ...origin }
  }
  const targetIdentity = resolveVisualIdentity(targetLayers)
  const found = inventory(app)
  const { items, conflicts } = decide(found, targetIdentity, decisions)
  const layers: VisualIdentityInput = { ...targetLayers, overrides: keptLayer(items, conflicts) }
  const identity = resolveLayers(layers, conflicts)
  let edits: PlannedEdit[] = []
  let generated: MigrationPlan['generated'] = {}
  if (identity) {
    conflicts.push(...checkIdentity(app, identity, items))
    const names = projectedTokens(items, identity, conflicts)
    edits = plannedEdits(app, items, identity, found.anchor, conflicts)
    generated = {
      'identity.json': `${JSON.stringify(layers, null, 2)}\n`,
      'identity.css': stylesheet(app, items, identity, names),
    }
  }
  const { dev, ino } = lstatSync(app.dir, { bigint: true })
  const sources = [...app.files].map(([path, { hash, mode }]) => [path, hash, mode])
  const id = sha256(
    JSON.stringify([
      app.dir,
      `${dev}:${ino}`,
      sources,
      request,
      notices,
      items,
      conflicts,
      edits,
      generated,
    ]),
  )
  return {
    plan: {
      id,
      kind: 'migrate',
      items,
      conflicts,
      notices: [...notices, ...found.notices],
      ...(identity ? { identity } : {}),
      edits,
      generated,
    },
    app,
    request,
    styles: found.styles,
    ...origin,
  }
}

export const planIdentityMigration = (input: MigrationInput): MigrationPlan =>
  inspectMigration(input).plan
