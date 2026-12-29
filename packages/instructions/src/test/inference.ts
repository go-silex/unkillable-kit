/** A controlled inference binding: scripted chat completions, counted calls, no network. */
import type { KitD1Database, KitD1Statement } from '@kit/db'
import type { InferConfig, InferenceBinding } from '@kit/infer'
import { expect, onTestFinished, vi } from 'vitest'
import type { InstructionAutomations } from '../definitions'
import { InstructionsError } from '../errors'
import { appendInstructionRevision } from '../repos/append'
import { runInstructionTrial } from '../repos/trials'
import type { InstructionScope } from '../types'
import { fixtureDefinitions, orgA, type Store } from './stores'

/** Server config: the fixture Profile `trial`, collecting logs, beside a second Profile. */
export const inferConfig: InferConfig = {
  gatewayId: 'gateway-synthetic',
  profiles: [
    { name: 'trial', collectLog: true },
    { name: 'larger', collectLog: true },
  ],
}

export type Reply =
  | { readonly text: string; readonly tokens: number }
  | { readonly status: number }
  | { readonly error: Error }
  | { readonly response: () => Response }

type Run = Parameters<InferenceBinding['run']>
type Call = { model: Run[0]; inputs: Run[1]; options: Run[2] }

export type ScriptedInference = InferenceBinding & { readonly calls: Call[] }

/** Replies in order; `before` runs inside each call, before its reply. */
export function scriptedInference(
  replies: readonly Reply[],
  before?: (call: number) => void | Promise<void>,
): ScriptedInference {
  const queue = [...replies]
  const calls: Call[] = []
  return {
    calls,
    async run(model, inputs, options) {
      calls.push({ model, inputs, options })
      await before?.(calls.length)
      const reply = queue.shift()
      if (!reply) throw new Error('unscripted inference call')
      if ('error' in reply) throw reply.error
      if ('response' in reply) return reply.response()
      if ('status' in reply) return new Response(null, { status: reply.status })
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: reply.text } }],
          usage: { total_tokens: reply.tokens },
        }),
        { status: 200 },
      )
    },
  }
}

export const valid = (tokens = 10): Reply => ({ text: 'marker-output-valid', tokens })
export const invalid = (tokens = 10): Reply => ({ text: 'marker-output-invalid', tokens })

type TrialOptions = {
  readonly scope: InstructionScope
  readonly revisionId: string
  readonly ai: InferenceBinding
  readonly db?: KitD1Database
  readonly definitions?: InstructionAutomations
  readonly precondition?: KitD1Statement
  readonly buildPrompt?: (args: { instructions: string; input: { text: string } }) => string
  readonly validate?: (args: {
    input: { text: string }
    output: string
  }) => { valid: true; preview: { summary: string } } | { valid: false }
}

/** The fixture trial: prompt = instructions + input, valid when the output says so. */
export function tryRevision(store: Store, options: TrialOptions) {
  return runInstructionTrial(
    { db: options.db ?? store.d1, ai: options.ai, inferConfig },
    {
      scope: options.scope,
      revisionId: options.revisionId,
      input: { text: 'marker-input' },
      buildPrompt:
        options.buildPrompt ?? (({ instructions, input }) => `${instructions}\n${input.text}`),
      validate:
        options.validate ??
        (({ output }) =>
          output.endsWith('-valid')
            ? { valid: true, preview: { summary: `marker-preview:${output}` } }
            : { valid: false }),
      actorId: 'actor-1',
      definitions: options.definitions ?? fixtureDefinitions(),
      ...(options.precondition ? { precondition: options.precondition } : {}),
    },
  )
}

/** Every stored trial row, raw, to prove what the store keeps. */
export function trialRows(store: Store): Record<string, unknown>[] {
  return store.sqlite
    .prepare('SELECT * FROM kit_instruction_trials ORDER BY reserved_at, id')
    .all() as Record<string, unknown>[]
}

/** Appends an edit against `expectedHeadId` and returns the new revision id. */
export async function edit(
  store: Store,
  scope: InstructionScope,
  expectedHeadId: string | null,
  content: string,
): Promise<string> {
  const result = await appendInstructionRevision(store.d1, {
    scope,
    expectedHeadId,
    revision: { origin: 'edit', content },
    actorId: 'actor-1',
    definitions: fixtureDefinitions(),
  })
  if (!result.ok) throw new Error(`expected append, got ${result.reason}`)
  return result.revision.id
}

/** No synthetic marker in any value; an error also carries no cause. */
export function noMarker(...values: unknown[]): void {
  for (const value of values) {
    expect(JSON.stringify(value) ?? '').not.toContain('marker-')
    if (value instanceof Error) {
      expect(value.message).not.toContain('marker-')
      expect(value.cause).toBeUndefined()
    }
  }
}

/** Awaits a `TRIAL_UNCONFIRMED` rejection that carries nothing but its trial id. */
export async function unconfirmed(run: Promise<unknown>): Promise<string> {
  const error = await run.then(
    () => new Error('expected TRIAL_UNCONFIRMED'),
    (error: unknown) => error,
  )
  if (!(error instanceof InstructionsError)) throw error
  expect(error).toMatchObject({ code: 'TRIAL_UNCONFIRMED', message: 'TRIAL_UNCONFIRMED' })
  noMarker(error)
  expect(error.trialId).toEqual(expect.any(String))
  return error.trialId ?? ''
}

/** Uses `count` trials of the day in `org-a`, all succeeding. */
export async function spend(store: Store, revisionId: string, count: number): Promise<void> {
  const ai = scriptedInference(Array.from({ length: count }, () => valid()))
  for (let i = 0; i < count; i++)
    expect(await tryRevision(store, { scope: orgA, revisionId, ai })).toMatchObject({ ok: true })
}

/** The next trial in `org-a` is refused without a call. */
export async function exhausted(store: Store, revisionId: string): Promise<void> {
  const ai = scriptedInference([valid()])
  expect(await tryRevision(store, { scope: orgA, revisionId, ai })).toEqual({
    ok: false,
    reason: 'trial-quota-exhausted',
  })
  expect(ai.calls).toHaveLength(0)
}

/** Every console line written during the test, for the "no content in logs" checks. */
export function captureLogs(): string[] {
  const lines: string[] = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    onTestFinished(() => spy.mockRestore())
  }
  return lines
}

type Fault = 'rollback' | 'lose-ack' | undefined

/**
 * Wraps a store's binding so `fault` can fail a batch: `rollback` throws before it runs,
 * `lose-ack` runs it, then throws. `fault` sees each statement's SQL.
 */
export function faultyD1(store: Store, fault: (sql: readonly string[]) => Fault): KitD1Database {
  const inner = new WeakMap<object, { statement: KitD1Statement; sql: string }>()
  const wrap = (statement: KitD1Statement, sql: string): KitD1Statement => {
    const outer: KitD1Statement = {
      bind: (...values) => wrap(statement.bind(...values), sql),
      first: () => statement.first(),
      run: () => statement.run(),
      all: () => statement.all(),
      raw: () => statement.raw(),
    }
    inner.set(outer, { statement, sql })
    return outer
  }
  return {
    prepare: (sql) => wrap(store.d1.prepare(sql), sql),
    async batch(statements) {
      const unwrapped = statements.map((statement) => {
        const found = inner.get(statement as object)
        if (!found) throw new Error('statement of another binding')
        return found
      })
      const kind = fault(unwrapped.map((item) => item.sql))
      if (kind === 'rollback') throw new Error('marker-batch-rolled-back')
      const results = await store.d1.batch(unwrapped.map((item) => item.statement))
      if (kind === 'lose-ack') throw new Error('marker-ack-lost')
      return results
    },
  }
}

export const isReservation = (sql: readonly string[]) =>
  sql.some((text) => text.startsWith('INSERT INTO kit_instruction_trials'))
export const isFinish = (sql: readonly string[]) =>
  sql.some((text) => text.startsWith('UPDATE kit_instruction_trials'))
