import assert from 'node:assert/strict'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'

/** Evaluates checked-in GitHub Actions conditions for the workflow self-tests. */

export type Step = {
  'continue-on-error'?: boolean | string
  id?: string
  name?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: Record<string, string>
}
export type Job = {
  'continue-on-error'?: boolean | string
  if?: string
  needs?: string | string[]
  steps?: Step[]
  uses?: string
  with?: Record<string, string>
  strategy?: { matrix?: Record<string, string> }
  outputs?: Record<string, string>
}

export type Value = string | boolean | { [key: string]: Value }

function dictionary(input: Record<string, Value>): data.Dictionary {
  return new data.Dictionary(
    ...Object.entries(input).map(([key, value]) => ({
      key,
      value:
        typeof value === 'string'
          ? new data.StringData(value)
          : typeof value === 'boolean'
            ? new data.BooleanData(value)
            : dictionary(value),
    })),
  )
}

/** Evaluates one expression over exactly the context names given, without status functions. */
export function workflowValue(
  expression: string,
  context: Record<string, Value>,
  json = false,
): string {
  const source = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  const tokens = new Lexer(json ? `toJSON(${source})` : source).lex().tokens
  const parsed = new Parser(tokens, Object.keys(context), []).parse()
  return new Evaluator(parsed, dictionary(context)).evaluate().coerceString()
}

export function evaluate(
  expression: string,
  context: Record<string, Value>,
  successful: boolean,
): string {
  const body = expression
    .trim()
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
  const funcs = ['always', 'success', 'failure', 'cancelled']
  const parsed = new Parser(
    new Lexer(body).lex().tokens,
    ['github', 'inputs', 'needs', 'steps', 'matrix'],
    funcs.map((name) => ({ name, minArgs: 0, maxArgs: 0 })),
  ).parse()
  return new Evaluator(
    parsed,
    dictionary(context),
    new Map(
      funcs.map((name) => [
        name,
        {
          name,
          minArgs: 0,
          maxArgs: 0,
          call: () =>
            new data.BooleanData(
              name === 'always' ||
                (name === 'success' && successful) ||
                (name === 'failure' && !successful),
            ),
        },
      ]),
    ),
  )
    .evaluate()
    .coerceString()
}

export type WorkflowEvent = 'push' | 'pull_request' | 'workflow_dispatch'
export type Result = 'success' | 'failure' | 'skipped' | 'cancelled'
export type Plan = {
  groups?: string
  parts?: string
  draft?: boolean
  outerProofRole?: string
  outerProof?: string
}
export function dependencies(job: Job): string[] {
  return job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs]
}
export function context(
  event: WorkflowEvent,
  results: Record<string, Result>,
  tooling = '',
  plan: Plan = {},
): Record<string, Value> {
  return {
    github: { event_name: event, event: { pull_request: { draft: plan.draft ?? false } } },
    needs: Object.fromEntries(
      Object.entries(results).map(([key, result]) => [
        key,
        {
          result,
          outputs: {
            tooling: key === 'coverage-plan' ? tooling : '',
            groups: key === 'coverage-plan' ? (plan.groups ?? '') : '',
            parts: key === 'coverage-plan' ? (plan.parts ?? '') : '',
            'outer-proof-role': key === 'coverage-plan' ? (plan.outerProofRole ?? 'kit') : '',
            'outer-proof': key === 'coverage-plan' ? (plan.outerProof ?? 'false') : '',
          },
        },
      ]),
    ),
  }
}
export function enabled(
  job: Job,
  event: WorkflowEvent,
  results: Record<string, Result>,
  tooling = '',
  plan: Plan = {},
): boolean {
  const needs = dependencies(job)
  for (const id of needs) assert.ok(results[id], `missing result for dependency ${id}`)
  const successful = needs.every((id) => results[id] === 'success')
  const condition = job.if ?? 'true'
  // GitHub implicitly adds success() unless a status-check function is present.
  if (!(/\b(always|success|failure|cancelled)\s*\(/.test(condition) || successful)) return false
  return (
    evaluate(
      `!!(${condition.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')})`,
      context(event, results, tooling, plan),
      successful,
    ) === 'true'
  )
}

/** The receipt artifact that the merge of `workspace` uploads in run 123, attempt 1. */
export function coverageReceiptName(merge: Job, workspace: string, proof: boolean): string {
  const upload = merge.steps?.find(
    (step) =>
      step.uses?.startsWith('actions/upload-artifact@') &&
      step.with?.path?.endsWith('/root-receipts'),
  )
  const name = upload?.with?.name
  assert.ok(name, 'coverage merge must upload its receipt')
  const scope = {
    github: { run_id: '123', run_attempt: '1' },
    inputs: { proof },
    steps: { target: { outputs: { safe: workspace.replaceAll('/', '__') } } },
  }
  return name.replace(/\$\{\{.*?\}\}/g, (expression) => evaluate(expression, scope, true))
}
