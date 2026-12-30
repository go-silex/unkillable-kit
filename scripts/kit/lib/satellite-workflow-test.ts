import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deployAlertCases } from './deploy-verify-alert-test'
import { run, type SelfTestSuite, tempDir } from './self-test'
import { type Step as WorkflowStep, workflowValue } from './workflow-expressions'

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

  suite.test('Deploy gate can wait for the longest health timeout, and cannot loop', () => {
    const gate = workflow(root, 'deploy-gate') as {
      on: { workflow_run: { workflows: string[] } }
      concurrency: { 'cancel-in-progress': boolean; queue?: string }
      permissions: Record<string, string>
      jobs: { promote: { 'runs-on': string; 'timeout-minutes': number; steps: WorkflowStep[] } }
    }
    const { promote } = gate.jobs
    // ubuntu-slim stops a job at 15 minutes whatever its timeout says.
    assert.notEqual(promote['runs-on'], 'ubuntu-slim')
    assert.ok(promote['timeout-minutes'] > 60 + 10)
    // Deploy verify starts from this workflow: waking it back would loop.
    assert.ok(!gate.on.workflow_run.workflows.includes('Deploy verify'))
    assert.deepEqual(gate.permissions, { contents: 'read', actions: 'read' })
    // A single pending run would let the next green workflow replace a pending recovery dispatch.
    assert.equal(gate.concurrency.queue, 'max')
    assert.equal(gate.concurrency['cancel-in-progress'], false)
    const past = promote.steps.find((step) => step.id === 'gate')?.env?.PAST_UNSERVED_SHA
    assert.ok(past)
    const github = { event_name: 'workflow_dispatch' }
    assert.equal(workflowValue(past, { github, inputs: { past_unserved_sha: 'abc' } }), 'abc')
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
  type Step = Pick<WorkflowStep, 'id' | 'if' | 'run' | 'uses' | 'env' | 'with'>
  const { jobs: caller } = workflow(root, 'deploy-verify') as {
    jobs: {
      evaluated: { steps: Step[] }
      verify: { if: string; strategy: { matrix: { branch: string } }; uses: string }
    }
  }
  assert.equal(caller.verify.uses, './.github/workflows/deploy-verify-branch.yml')
  const { jobs: branch } = workflow(root, 'deploy-verify-branch') as {
    jobs: {
      verify: { steps: Step[]; outputs: Record<string, string> }
      alert: { concurrency: { group: string }; steps: Step[] }
    }
  }
  const jobs = { evaluated: caller.evaluated, ...branch }
  const tmp = tempDir('verify-workflow-')
  const log = join(tmp, 'calls.log')
  const outputs = join(tmp, 'github-output')
  const sha = 'c'.repeat(40)

  function runStep(job: 'evaluated' | 'verify', env: Record<string, string> = {}) {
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
        DEFAULT_BRANCH: 'trunk',
        GITHUB_REF: 'refs/heads/trunk',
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
        const allocate = workflowValue(caller.verify.if, context) === 'true'
        assert.equal(allocate, expected !== '[]')
        if (allocate) {
          const matrix = workflowValue(caller.verify.strategy.matrix.branch, context, true)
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
      const dispatch = (env = {}) =>
        runStep('evaluated', { EVENT_NAME: 'workflow_dispatch', ...env })
      for (const branch of ['main', 'staging']) {
        const r = dispatch({
          DISPATCH_BRANCH: branch,
          STUB_MAIN: branch === 'main' ? '200' : '500',
          STUB_STAGING: branch === 'staging' ? '200' : '500',
        })
        assert.equal(r.code, 0, r.stdout)
        assert.equal(r.outputs, `branches=["${branch}"]\n`)
        assert.deepEqual(r.requests, [`git/ref/heads/deploy/${branch}`])
      }
      const missing = dispatch()
      assert.equal(missing.code, 0, missing.stdout)
      assert.equal(missing.outputs, 'branches=[]\n')
      for (const [ref, target, reason] of [
        ['refs/heads/staging', 'staging', /dispatch this workflow from the default branch/],
        ['refs/heads/trunk', 'feature', /expected dispatch branch main or staging/],
      ] as const) {
        const refused = dispatch({ GITHUB_REF: ref, DISPATCH_BRANCH: target })
        assert.equal(refused.code, 1, refused.stdout)
        assert.match(refused.stdout, reason)
        assert.equal(refused.outputs, '')
        assert.deepEqual(refused.requests, [])
      }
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

    await check('workflow: tool, config and tag use distinct SHAs', () => {
      const steps = jobs.verify.steps
      const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'))
      const { DEPLOY_SHA, EXPECTED_SHA } = steps.find((s) => s.id === 'verify')?.env ?? {}
      assert.ok(checkout?.with?.ref && DEPLOY_SHA && EXPECTED_SHA)
      const github = { workflow_sha: 'a'.repeat(40) }
      const inputs = { expected_sha: 'b'.repeat(40) }
      const context = { github, inputs, steps: { deploy: { outputs: { sha } } } }
      assert.equal(workflowValue(checkout.with.ref, context), github.workflow_sha)
      assert.equal(workflowValue(DEPLOY_SHA, context), sha)
      assert.equal(workflowValue(EXPECTED_SHA, context), inputs.expected_sha)
    })

    await check('workflow: alert handoff and retries do not need an artifact download', () =>
      deployAlertCases(jobs.verify, jobs.alert, workflowValue),
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
