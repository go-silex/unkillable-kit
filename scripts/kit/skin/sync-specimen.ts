import { mkdirSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { renderSpecimen, specimenCatalog } from './build-specimen.ts'
import {
  applySkinChange,
  planSkinChange,
  type SkinChangeInput,
  type SkinChangePlan,
  type SkinTarget,
} from './skin-sync.ts'
import { syntheticAdapter } from './synthetic-adapter.ts'

const usage = `Usage:
  sync-specimen diff <manifest> <source> [--preview <dir>]
  sync-specimen apply|update <manifest> <source> [--plan <id>] [--replace-local-edits]
  sync-specimen remove|restore <manifest> [--plan <id>] [--replace-local-edits]
Without --plan, a change prints its preview and writes nothing.`

const accepted: Record<string, SkinChangePlan['kind'][]> = {
  apply: ['install'],
  update: ['update'],
  remove: ['remove'],
  restore: ['restore'],
}

const show = (value: unknown) => (value === undefined ? '(none)' : JSON.stringify(value))

export function report(plan: SkinChangePlan): string {
  const { added, changed, removed } = plan.files
  const lines = [
    `plan ${plan.id}`,
    `kind ${plan.kind}: ${plan.from ?? '(none)'} -> ${plan.to ?? '(none)'}`,
    `files: ${[...added.map((p) => `+${p}`), ...changed.map((p) => `~${p}`), ...removed.map((p) => `-${p}`)].join(' ') || '(no change)'}`,
    ...plan.identity.map(
      ({ context, path, before, after, source }) =>
        `identity [${context ?? 'default'}] ${path}: ${show(before)} -> ${show(after)} (${source})`,
    ),
    ...plan.bindings.map(
      ({ slot, before, after }) => `binding ${slot}: ${before ?? '(none)'} -> ${after}`,
    ),
    `unresolved: ${plan.unresolved.join(', ') || '(none)'}`,
    `conflicts: ${plan.conflicts.join('; ') || '(none)'}`,
  ]
  return `${lines.join('\n')}\n`
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const flag = (name: string) => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args.splice(index, 2)[1]
  }
  const replaceLocalEdits = args.includes('--replace-local-edits')
  if (replaceLocalEdits) args.splice(args.indexOf('--replace-local-edits'), 1)
  const plan = flag('--plan')
  const previewDir = flag('--preview')
  const [command, manifestPath, source, ...extra] = args
  const sourced = command === 'diff' || command === 'apply' || command === 'update'
  if (!(command && manifestPath) || extra.length || sourced !== (source !== undefined)) {
    throw new Error(usage)
  }
  if (command !== 'diff' && !accepted[command]) throw new Error(usage)
  const target: SkinTarget =
    source !== undefined ? { source } : command === 'remove' ? 'removed' : 'previous'
  const input: SkinChangeInput = {
    manifestPath,
    target,
    adapter: syntheticAdapter,
    catalog: specimenCatalog,
    contexts: ['workspace', 'handout'],
  }
  const preview = planSkinChange(input)
  process.stdout.write(report(preview))
  if (previewDir) {
    mkdirSync(previewDir, { recursive: true })
    for (const { context = 'default', before, after } of preview.preview) {
      // `wx`: never overwrite an existing file with a preview.
      if (before) {
        writeFileSync(join(previewDir, `${context}.before.html`), renderSpecimen(before), {
          flag: 'wx',
        })
      }
      writeFileSync(join(previewDir, `${context}.after.html`), renderSpecimen(after), {
        flag: 'wx',
      })
    }
  }
  if (command !== 'diff' && preview.kind !== 'unchanged') {
    if (!accepted[command]!.includes(preview.kind)) {
      throw new Error(`Skin sync: ${command} cannot perform a ${preview.kind}`)
    }
    if (plan === undefined) {
      process.stdout.write(`Nothing written. Adopt with --plan ${preview.id}\n`)
    } else {
      // Hold termination signals until the swap has completed or rolled back.
      const deferred: NodeJS.Signals[] = []
      const defer = (signal: NodeJS.Signals) => deferred.push(signal)
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
      for (const signal of signals) process.on(signal, defer)
      try {
        applySkinChange({ ...input, plan, replaceLocalEdits })
        process.stdout.write(`${preview.kind} done\n`)
      } finally {
        // Let a signal received during the swap reach its handler before restoring defaults.
        await nextTurn()
        for (const signal of signals) process.off(signal, defer)
      }
      // Exit as the deferred signal would have, once the copy is whole again.
      if (deferred[0]) process.exit(128 + constants.signals[deferred[0]])
    }
  }
}
