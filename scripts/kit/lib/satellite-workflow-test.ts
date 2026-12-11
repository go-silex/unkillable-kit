import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'
import { run, type SelfTestSuite, tempDir } from './self-test'

type Context = { [name: string]: string | boolean | Context }

function dictionary(values: Context): data.Dictionary {
  return new data.Dictionary(
    ...Object.entries(values).map(([key, value]) => ({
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

function workflowValue(expression: string, context: Context, json = false): string {
  const source = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  const tokens = new Lexer(json ? `toJSON(${source})` : source).lex().tokens
  const parsed = new Parser(tokens, Object.keys(context), []).parse()
  return new Evaluator(parsed, dictionary(context)).evaluate().coerceString()
}

function workflow(root: string, name: string): unknown {
  return Bun.YAML.parse(readFileSync(join(root, '.github/workflows', `${name}.yml`), 'utf8'))
}

export function promotionWorkflowCases(root: string, suite: SelfTestSuite) {
  suite.test('Deploy gate admits only successful pushes and dispatch', () => {
    const gate = workflow(root, 'deploy-gate') as {
      on: { workflow_run: { workflows: string[]; types: string[] }; workflow_dispatch?: object }
      concurrency: { group: string }
      jobs: { promote: { if: string } }
    }
    const guard = gate.jobs.promote.if
    const group = /^deploy-gate-(\$\{\{.*\}\})$/.exec(gate.concurrency.group)?.[1]
    assert.ok(group)
    assert.ok(gate.on.workflow_dispatch)
    const dispatch = { github: { event_name: 'workflow_dispatch' }, inputs: { branch: 'staging' } }
    assert.equal(workflowValue(guard, dispatch), 'true')
    assert.equal(workflowValue(group, dispatch), 'staging')

    assert.ok(gate.on.workflow_run.types.includes('completed'))
    for (const name of ['CI', 'Secret scan', 'Product CI']) {
      assert.ok(gate.on.workflow_run.workflows.includes(name), `${name} must wake Deploy gate`)
      for (const [event, conclusion, eligible] of [
        ['push', 'success', true],
        ['push', 'failure', false],
        ['push', 'cancelled', false],
        ['push', 'skipped', false],
        ['pull_request', 'success', false],
      ] as const) {
        const context = {
          github: {
            event_name: 'workflow_run',
            run_id: '123',
            event: { workflow_run: { name, event, conclusion, head_branch: 'main' } },
          },
          inputs: {},
        }
        assert.equal(
          workflowValue(guard, context),
          String(eligible),
          `${name}: ${event}/${conclusion}`,
        )
        assert.equal(workflowValue(group, context), eligible ? 'main' : '123')
      }
    }
  })

  suite.test('PR Title checks a ready PR, not the same PR while it is a draft', () => {
    const title = workflow(root, 'pr-title') as {
      on: { pull_request: { types: string[] } }
      jobs: { 'pr-title': { if: string } }
    }
    const types = title.on.pull_request.types
    const guard = title.jobs['pr-title'].if
    const runs = (action: string, draft: boolean) =>
      types.includes(action) &&
      workflowValue(guard, { github: { event: { action, pull_request: { draft } } } }) === 'true'
    assert.equal(runs('opened', true), false)
    assert.equal(runs('edited', true), false)
    assert.equal(runs('ready_for_review', false), true)
    for (const action of ['opened', 'edited', 'synchronize', 'reopened'])
      assert.equal(runs(action, false), true, action)
  })
}

const GH = String.raw`#!/usr/bin/env bash
printf '%s\n' "$2" >>"$STUB_LOG"
case "$*" in
  "api repos/example/product/git/ref/heads/deploy/main --include "*|"api repos/example/product/git/ref/heads/deploy/staging --include "*)
    if [[ "$2" == */main ]]; then status="$STUB_MAIN"; else status="$STUB_STAGING"; fi
    [[ "$status" != transport ]] || { echo "connection failed" >&2; exit 1; }
    printf 'HTTP/2.0 %s fixture\nContent-Type: application/json\r\n\r\n' "$status"
    if [[ "$status" == 200 ]]; then
      ref="refs/heads/deploy/$STUB_REF_BRANCH"
      if [[ "$STUB_REF_BRANCH" == requested ]]; then ref="refs/heads/deploy/$(basename "$2")"; fi
      if [[ "$5" == .ref ]]; then printf '%s\n' "$ref"; else printf '%s\t%s\n' "$ref" "$STUB_TIP"; fi
    else
      echo "gh: fixture mentions HTTP 404 (HTTP $status)" >&2
      exit 1
    fi ;;
  "api repos/example/product/actions/runs/41/attempts/2/jobs?per_page=100 --jq "*)
    [[ "$STUB_JOBS" != unreadable ]] || exit 1
    printf '%s\n' "$STUB_JOBS" ;;
  *) echo "gh stub: unexpected call: $*" >&2; exit 1 ;;
esac
`

export async function verifyWorkflowCases(
  root: string,
  check: (name: string, body: () => void) => Promise<void>,
) {
  type Step = { run?: string }
  const { jobs } = workflow(root, 'deploy-verify') as {
    jobs: {
      evaluated: { steps: Step[] }
      verify: { if: string; strategy: { matrix: { branch: string } }; steps: Step[] }
    }
  }
  const tmp = tempDir('verify-workflow-')
  const log = join(tmp, 'calls.log')
  const outputs = join(tmp, 'github-output')
  const sha = 'c'.repeat(40)

  function runStep(job: keyof typeof jobs, env: Record<string, string> = {}) {
    const script = jobs[job].steps[0].run
    assert.ok(script, `${job} should start with the branch lookup`)
    writeFileSync(log, '')
    writeFileSync(outputs, '')
    const r = run('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd: tmp,
      env: {
        PATH: `${tmp}:/usr/bin:/bin`,
        HOME: tmp,
        GITHUB_REPOSITORY: 'example/product',
        GITHUB_OUTPUT: outputs,
        EVENT_NAME: 'workflow_run',
        GATE_RUN_ID: '41',
        GATE_RUN_ATTEMPT: '2',
        DISPATCH_BRANCH: 'main',
        SOURCE_BRANCH: 'main',
        STUB_LOG: log,
        STUB_JOBS: '1 1',
        STUB_MAIN: '404',
        STUB_STAGING: '404',
        STUB_TIP: sha,
        STUB_REF_BRANCH: 'requested',
        ...env,
      },
    })
    return {
      ...r,
      outputs: readFileSync(outputs, 'utf8'),
      requests: readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((endpoint) => endpoint.replace('repos/example/product/', '')),
    }
  }

  try {
    writeFileSync(join(tmp, 'gh'), GH, { mode: 0o755 })
    await check('workflow: the verification matrix contains only existing deploy branches', () => {
      for (const [main, staging, expected] of [
        ['404', '404', '[]'],
        ['200', '404', '["main"]'],
        ['404', '200', '["staging"]'],
        ['200', '200', '["main","staging"]'],
      ]) {
        const r = runStep('evaluated', { STUB_MAIN: main, STUB_STAGING: staging })
        assert.equal(r.code, 0, r.stdout)
        assert.equal(r.outputs, `branches=${expected}\n`)
        const branches = r.outputs.trim().slice('branches='.length)
        const context = { needs: { evaluated: { outputs: { branches } } } }
        const allocate = workflowValue(jobs.verify.if, context) === 'true'
        assert.equal(allocate, expected !== '[]')
        if (allocate) {
          const matrix = workflowValue(jobs.verify.strategy.matrix.branch, context, true)
          assert.deepEqual(JSON.parse(matrix), JSON.parse(expected))
        }
      }
    })

    await check('workflow: a skipped gate stops discovery; a failed lookup does not', () => {
      const skipped = runStep('evaluated', { STUB_JOBS: '1 0', STUB_MAIN: '200' })
      assert.equal(skipped.code, 0, skipped.stdout)
      assert.equal(skipped.outputs, 'branches=[]\n')
      assert.deepEqual(skipped.requests, ['actions/runs/41/attempts/2/jobs?per_page=100'])
      const unreadable = runStep('evaluated', { STUB_JOBS: 'unreadable', STUB_MAIN: '200' })
      assert.equal(unreadable.code, 0, unreadable.stdout)
      assert.equal(unreadable.outputs, 'branches=["main"]\n')
    })

    await check('workflow: a non-404 failure publishes no partial matrix', () => {
      for (const status of ['401', '403', '500', 'transport']) {
        const r = runStep('evaluated', { STUB_MAIN: '200', STUB_STAGING: status })
        assert.equal(r.code, 1, r.stdout)
        assert.equal(r.outputs, '')
        assert.match(r.stdout, /could not read deploy\/staging/)
      }
    })

    await check('workflow: a different ref cannot schedule verification or supply a SHA', () => {
      for (const job of ['evaluated', 'verify'] as const) {
        const r = runStep(job, { STUB_MAIN: '200', STUB_REF_BRANCH: 'renamed' })
        assert.equal(r.code, 1, r.stdout)
        assert.equal(r.outputs, '')
      }
    })

    await check('workflow: dispatch checks only its chosen literal branch', () => {
      for (const branch of ['main', 'staging']) {
        const r = runStep('evaluated', {
          EVENT_NAME: 'workflow_dispatch',
          DISPATCH_BRANCH: branch,
          STUB_MAIN: branch === 'main' ? '200' : '500',
          STUB_STAGING: branch === 'staging' ? '200' : '500',
        })
        assert.equal(r.code, 0, r.stdout)
        assert.equal(r.outputs, `branches=["${branch}"]\n`)
        assert.deepEqual(r.requests, [`git/ref/heads/deploy/${branch}`])
      }
      const missing = runStep('evaluated', { EVENT_NAME: 'workflow_dispatch' })
      assert.equal(missing.code, 0, missing.stdout)
      assert.equal(missing.outputs, 'branches=[]\n')
      const invalid = runStep('evaluated', {
        EVENT_NAME: 'workflow_dispatch',
        DISPATCH_BRANCH: 'feature',
      })
      assert.equal(invalid.code, 1, invalid.stdout)
      assert.equal(invalid.outputs, '')
      assert.deepEqual(invalid.requests, [])
    })

    await check('workflow: verification re-reads the tip and only tolerates 404', () => {
      for (const [status, code, output] of [
        ['200', 0, `sha=${sha}\n`],
        ['404', 0, ''],
        ['500', 1, ''],
      ] as const) {
        const r = runStep('verify', { STUB_MAIN: status })
        assert.equal(r.code, code, r.stdout)
        assert.equal(r.outputs, output)
      }
      const invalid = runStep('verify', { STUB_MAIN: '200', STUB_TIP: 'null' })
      assert.equal(invalid.code, 1, invalid.stdout)
      assert.equal(invalid.outputs, '')
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
