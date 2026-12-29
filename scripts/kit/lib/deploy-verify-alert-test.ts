import assert from 'node:assert/strict'
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run, tempDir } from './self-test'
import type { Step } from './workflow-expressions'

type AlertStep = Pick<Step, 'id' | 'if' | 'run' | 'uses' | 'env'>
type Context = { [name: string]: string | boolean | Context }
type Artifact = { name: string; expired: boolean; workflow_run: { id: number } }

const GH = `#!/bin/bash
set -eu
printf '%s\n' "$2" >> "$CALLS"
case "$*" in
  "api repos/example/product/actions/artifacts?name=$MARKER&per_page=100")
    [[ "$ARTIFACTS" != unavailable ]] || exit 1
    printf '%s\n' "$ARTIFACTS" ;;
  "api repos/example/product/actions/runs/$GITHUB_RUN_ID")
    echo '{"workflow_id":5}' ;;
  "api repos/example/product/actions/runs/10")
    echo '{"workflow_id":5,"event":"workflow_run"}' ;;
  "api repos/example/product/actions/runs/11")
    echo '{"workflow_id":5,"event":"workflow_dispatch"}' ;;
  "api repos/example/product/actions/runs/12")
    echo '{"workflow_id":6,"event":"workflow_run"}' ;;
  *) exit 2 ;;
esac
`

const CURL = `#!/bin/bash
set -eu
cat >/dev/null
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --data-binary ]]; then printf '%s' "$2" > "$BODY"; break; fi
  shift
done
printf 'post\n' >> "$CALLS"
printf '%s\n' "$SLACK_RESPONSE"
`

export function deployAlertCases(
  verify: { steps: AlertStep[]; outputs: Record<string, string> },
  job: { steps: AlertStep[]; concurrency: { group: string } },
  evaluate: (condition: string, context: Context) => string,
) {
  const tmp = tempDir('verify-alert-')
  const marker = `deploy-verify-alert-main-${'c'.repeat(40)}`
  const outputs = join(tmp, 'outputs')
  const calls = join(tmp, 'calls')
  const file = join(tmp, 'received.txt')
  const source = join(tmp, 'produced.txt')
  const body = join(tmp, 'slack-body.json')
  const message = 'Unserved — fixture "alert"\nmarker=synthetic data\n'
  const fixtureCredential = crypto.randomUUID()
  const artifact = (id: number, expired = false): Artifact => ({
    name: marker,
    expired,
    workflow_run: { id },
  })
  const list = (...artifacts: Artifact[]) => JSON.stringify({ artifacts })
  const record = job.steps.find(({ uses }) => uses?.startsWith('actions/upload-artifact@'))?.if
  const produce = verify.steps.find(({ id }) => id === 'handoff')?.run
  assert.ok(record && produce, 'need a producer script and a conditional post marker')
  const env = {
    PATH: `${tmp}:/usr/bin:/bin`,
    HOME: tmp,
    GITHUB_OUTPUT: outputs,
  }
  let handoffJson: string

  function execute(script: string, extra: Record<string, string>) {
    writeFileSync(outputs, '')
    return run('bash', ['-e', '-o', 'pipefail', '-c', script], {
      cwd: tmp,
      env: { ...env, ...extra },
    })
  }

  function stepOutputs() {
    return Object.fromEntries(
      readFileSync(outputs, 'utf8')
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    )
  }

  function slot(runId: string, name: string, pinned = '') {
    return evaluate(job.concurrency.group, {
      github: { run_id: runId },
      inputs: { branch: 'main', expected_sha: pinned },
      needs: { verify: { outputs: { marker: name } } },
    })
  }

  function alert(runId: string, artifacts: string, pinned = '', slackResponse = '{"ok":true}') {
    writeFileSync(calls, '')
    rmSync(file, { force: true })
    rmSync(body, { force: true })
    const context: Context = {}
    for (const { id, if: condition, run: script, env: stepEnv } of job.steps) {
      if (!(id && script)) continue
      if (
        condition &&
        evaluate(condition, { steps: context, inputs: { expected_sha: pinned } }) !== 'true'
      )
        continue
      const result = execute(script, {
        GITHUB_REPOSITORY: 'example/product',
        GITHUB_RUN_ID: runId,
        CHANNEL: 'fixture-channel',
        SLACK_BOT_TOKEN: fixtureCredential,
        SLACK_RESPONSE: slackResponse,
        SOURCE_BRANCH: 'main',
        ALERT_FILE: file,
        ARTIFACTS: artifacts,
        CALLS: calls,
        BODY: body,
        MARKER: marker,
        ...(id === 'handoff' && {
          ALERT_JSON: evaluate(stepEnv?.ALERT_JSON ?? '', {
            needs: { verify: { outputs: { alert_json: handoffJson } } },
          }),
        }),
      })
      assert.equal(result.code, 0, result.stdout || result.stderr)
      context[id] = { outputs: stepOutputs() }
    }
    const log = readFileSync(calls, 'utf8').trim().split('\n')
    return {
      posts: log.filter((line) => line === 'post').length,
      log,
      recorded: evaluate(record!, { steps: context, github: { event_name: 'workflow_run' } }),
    }
  }

  try {
    writeFileSync(source, message)
    writeFileSync(join(tmp, 'gh'), GH, { mode: 0o755 })
    writeFileSync(join(tmp, 'curl'), CURL, { mode: 0o755 })
    const jq = Bun.which('jq')
    assert.ok(jq, 'the alert workflow needs jq')
    symlinkSync(jq, join(tmp, 'jq'))
    // Shell policy runs on Ubuntu; local macOS tests need no real timeout for synthetic replies.
    const timeout = Bun.which('timeout') ?? Bun.which('gtimeout')
    if (timeout) symlinkSync(timeout, join(tmp, 'timeout'))
    else writeFileSync(join(tmp, 'timeout'), '#!/bin/bash\nshift\nexec "$@"\n', { mode: 0o755 })
    const link = join(tmp, 'link')
    symlinkSync(source, link)
    for (const path of [link, join(tmp, 'missing')]) {
      assert.equal(execute(produce, { ALERT_FILE: path }).code, 1)
      assert.deepEqual(stepOutputs(), {})
    }
    const large = join(tmp, 'large')
    writeFileSync(large, 'x'.repeat(16_385))
    assert.equal(execute(produce, { ALERT_FILE: large }).code, 1)
    assert.deepEqual(stepOutputs(), {})
    const produced = execute(produce, { ALERT_FILE: source })
    assert.equal(produced.code, 0, produced.stdout || produced.stderr)
    handoffJson = evaluate(verify.outputs.alert_json, {
      steps: { handoff: { outputs: stepOutputs() } },
    })
    const materialize = job.steps.find(({ id }) => id === 'handoff')?.run
    assert.ok(materialize)
    for (const [name, json] of [
      [`deploy-verify-alert-staging-${'c'.repeat(40)}`, handoffJson],
      [marker.slice(0, -1), handoffJson],
      [marker, ''],
      [marker, '{}'],
    ] as const) {
      const bad = execute(materialize, {
        SOURCE_BRANCH: 'main',
        MARKER: name,
        ALERT_JSON: json,
        ALERT_FILE: file,
      })
      assert.equal(bad.code, 1, bad.stdout || bad.stderr)
      assert.deepEqual(stepOutputs(), {})
    }
    const firstSlot = slot('10', marker)
    assert.equal(slot('20', marker), firstSlot, 'the same branch and SHA must serialize')
    assert.notEqual(slot('20', `deploy-verify-alert-main-${'d'.repeat(40)}`), firstSlot)
    assert.notEqual(slot('20', marker, 'c'.repeat(40)), firstSlot)
    // Both verifications already requested an alert. The first alert job's successful post and
    // marker come after the second verification, but before its alert job gets the slot.
    const first = alert('10', list())
    assert.equal(first.posts, 1)
    assert.equal(first.recorded, 'true')
    assert.equal(JSON.parse(readFileSync(body, 'utf8')).text, message)
    assert.equal(alert('20', list(artifact(10))).posts, 0, 'a stale handoff must not repost')
    assert.equal(alert('20', list(artifact(10, true), artifact(11), artifact(12))).posts, 1)
    assert.equal(alert('20', 'unavailable').posts, 1, 'a lookup failure must not hide an alert')
    const pinned = alert('20', list(artifact(10)), 'c'.repeat(40))
    assert.deepEqual(pinned.log, ['post'], 'a pinned check posts without reading prior markers')
    const notPosted = alert('10', list(), '', '{"ok":false,"error":"fixture_error"}')
    assert.equal(
      notPosted.recorded,
      'false',
      'a failed post must leave the later job free to retry',
    )
    assert.equal(alert('20', list()).posts, 1)
    assert.equal(
      JSON.parse(readFileSync(body, 'utf8')).text,
      message,
      'retry keeps the original text',
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
