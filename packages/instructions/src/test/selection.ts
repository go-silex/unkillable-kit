/** Activation and admission helpers over the synthetic stores. */
import type { KitD1Database, KitD1Statement } from '@kit/db'
import { expect } from 'vitest'
import type { InstructionAutomations } from '../definitions'
import { activateInstructionRevision, readInstructionSelection } from '../repos/activation'
import {
  admitInstructionPin,
  planAdmitInstructionPin,
  resolveInstructionPin,
} from '../repos/admission'
import type { InstructionScope } from '../types'
import { edit, scriptedInference, tryRevision, valid } from './inference'
import { fixtureDefinitions, orgA, type Store } from './stores'

/** Activates `revisionId` at `expectedVersion` as `actor-1`. */
export function activate(
  store: Store,
  scope: InstructionScope,
  revisionId: string,
  expectedVersion: number,
  options: { db?: KitD1Database; precondition?: KitD1Statement } = {},
) {
  return activateInstructionRevision(options.db ?? store.d1, {
    scope,
    revisionId,
    expectedVersion,
    actorId: 'actor-1',
    ...(options.precondition ? { precondition: options.precondition } : {}),
  })
}

/** Admits `admissionKey` under `definitions` (the fixture's by default). */
export function admit(
  store: Store,
  scope: InstructionScope,
  admissionKey: string,
  definitions: InstructionAutomations = fixtureDefinitions(),
) {
  return admitInstructionPin(store.d1, { scope, admissionKey, definitions })
}

/** A plan admitting `admissionKey` for `orgA`, for the caller to commit; throws on refusal. */
export async function planned(
  store: Store,
  admissionKey: string,
  definitions: InstructionAutomations = fixtureDefinitions(),
) {
  const plan = await planAdmitInstructionPin(store.d1, { scope: orgA, admissionKey, definitions })
  if (!plan.ok) throw new Error(`expected a plan, got ${plan.reason}`)
  return plan
}

export function resolve(store: Store, scope: InstructionScope, admissionKey: string) {
  return resolveInstructionPin(store.d1, { scope, admissionKey })
}

/** The scope's selection version and Active revision id. */
export async function selectionOf(store: Store, scope: InstructionScope) {
  const { selection } = await readInstructionSelection(store.d1, { scope })
  return { version: selection.version, active: selection.activeRevisionId }
}

/** Appends `content` against `expectedHeadId` and records a succeeded trial of it. */
export async function tested(
  store: Store,
  scope: InstructionScope,
  expectedHeadId: string | null,
  content: string,
): Promise<string> {
  const revisionId = await edit(store, scope, expectedHeadId, content)
  const result = await tryRevision(store, { scope, revisionId, ai: scriptedInference([valid()]) })
  expect(result).toMatchObject({ ok: true, outcome: 'succeeded' })
  return revisionId
}

const TABLES = {
  selections: 'SELECT * FROM kit_instruction_selections ORDER BY org_id, automation_key',
  defaults: 'SELECT * FROM kit_instruction_defaults ORDER BY org_id, automation_key, version',
  pins: 'SELECT * FROM kit_instruction_pins ORDER BY org_id, automation_key, admission_key',
} as const

/** Rows of one module table, raw, to prove what the store keeps. */
export function rows(store: Store, table: keyof typeof TABLES): Record<string, unknown>[] {
  return store.sqlite.prepare(TABLES[table]).all() as Record<string, unknown>[]
}
