import assert from 'node:assert/strict'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

// CP-FALSIFY: distinguish assertion failures in the mutation from runner failures.
type Assertion = { status: string; failureMessages?: string[] }
type Suite = { status: string; message?: string; assertionResults?: Assertion[] }
type Report = {
  numTotalTests?: number
  numFailedTests?: number
  success?: unknown
  testResults?: Suite[]
}
type Kind = 'ok' | 'fail' | 'infra'
// String.trim() would strip a BOM that this classifier must reject.
const trim = (text: string) => text.replace(/^[^\S\uFEFF]+|[^\S\uFEFF]+$/g, '')
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0
function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0
  return Boolean(value)
}

function parseReport(text: string): Report | undefined {
  for (const candidate of [text, ...text.split(/\r?\n/)].map(trim)) {
    if (!candidate.startsWith('{')) continue
    try {
      return JSON.parse(candidate)
    } catch {
      // A noisy reporter can put the JSON report on one line among other output.
    }
  }
}

function assertionLine(assertion: Assertion): string {
  if (assertion.status !== 'failed') return ''
  const message = assertion.failureMessages?.[0]
  return typeof message === 'string' ? message.split(/\r?\n/, 1)[0].trim() : ''
}

function suiteFailure(suite: Suite): string {
  if (suite.status !== 'failed' || pyTruthy(suite.assertionResults)) return ''
  const message = suite.message ?? ''
  return pyTruthy(message) ? message.trim() : ''
}

function diagnostics(report: Report) {
  const assertions: string[] = []
  const infra: string[] = []
  for (const suite of report.testResults ?? []) {
    const message = suiteFailure(suite)
    if (message) infra.push(message)
    for (const assertion of suite.assertionResults ?? []) {
      const line = assertionLine(assertion)
      if (line) assertions.push(line)
    }
  }

  return { assertions, infra }
}

function classifyBaseline(
  code: number,
  raw: string,
  total: number,
  failed: number,
  success: unknown,
  hint: string,
): [Kind, string] {
  if (total <= 0) return ['infra', `baseline collected 0 tests: ${hint}`]
  if (code !== 0) {
    const tail = raw
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)
      .slice(-12)
      .join('\n')
    return ['fail', `baseline exit ${code} (expected 0)\n${tail}`]
  }
  if (failed !== 0 || !pyTruthy(success)) {
    return ['fail', `baseline unhealthy: ${failed}/${total} failed`]
  }
  return ['ok', `baseline green (${total} tests)`]
}

function classify(mode: 'baseline' | 'mutated', code: number, raw: string): [Kind, string] {
  const report = parseReport(raw)
  if (!report) return ['infra', 'no parseable Vitest JSON report']
  const { numTotalTests: total, numFailedTests: failed } = report
  if (!(isCount(total) && isCount(failed))) {
    return ['infra', 'invalid Vitest test counts']
  }
  const { assertions, infra } = diagnostics(report)
  const hint = infra[0] ?? '0 tests collected'
  if (mode === 'baseline') return classifyBaseline(code, raw, total, failed, report.success, hint)
  if (code === 0) return ['fail', 'mutated oracle still passed (tautological?)']
  if (total <= 0) return ['infra', `mutated run executed 0 tests: ${hint}`]
  if (!assertions.length) {
    return ['infra', infra[0] ?? `non-zero exit but no assertion failures (failedTests=${failed})`]
  }
  return ['ok', assertions.slice(0, 3).join('; ')]
}

async function runSelfTest() {
  const healthy = JSON.stringify({
    numTotalTests: 6,
    numFailedTests: 0,
    success: true,
    testResults: [
      { status: 'passed', assertionResults: [{ status: 'passed', failureMessages: [] }] },
    ],
  })
  const mutated = JSON.stringify({
    numTotalTests: 6,
    numFailedTests: 2,
    success: false,
    testResults: [
      {
        status: 'failed',
        assertionResults: [
          { status: 'failed', failureMessages: ['AssertionError: expected throw'] },
        ],
      },
    ],
  })
  const importFail = JSON.stringify({
    numTotalTests: 0,
    numFailedTests: 0,
    success: false,
    testResults: [
      { status: 'failed', message: 'Failed to resolve import "zod"', assertionResults: [] },
    ],
  })
  const withoutMessage = (failureMessages: string[]) =>
    JSON.stringify({
      ...JSON.parse(mutated),
      testResults: [
        { status: 'failed', assertionResults: [{ status: 'failed', failureMessages }] },
      ],
    })
  const withCounts = (counts: Record<string, unknown>) =>
    JSON.stringify({ ...JSON.parse(healthy), ...counts })
  const cases = [
    ['baseline-healthy', 'baseline', 0, healthy, 'ok'],
    ['mutated-assertions', 'mutated', 1, mutated, 'ok'],
    ['baseline-no-report', 'baseline', 1, '', 'infra'],
    ['baseline-import', 'baseline', 1, importFail, 'infra'],
    ['mutated-import', 'mutated', 1, importFail, 'infra'],
    ['mutated-still-green', 'mutated', 0, healthy, 'fail'],
    ['mutated-no-failure-messages', 'mutated', 1, withoutMessage([]), 'infra'],
    ['mutated-empty-failure-message', 'mutated', 1, withoutMessage(['']), 'infra'],
    ['baseline-nonnumeric-total', 'baseline', 0, withCounts({ numTotalTests: 'NaN' }), 'infra'],
    ['baseline-fractional-total', 'baseline', 0, withCounts({ numTotalTests: 0.5 }), 'infra'],
    ['baseline-negative-failed', 'baseline', 0, withCounts({ numFailedTests: -1 }), 'infra'],
    ['baseline-nonnumeric-failed', 'baseline', 0, withCounts({ numFailedTests: '0' }), 'infra'],
    ['baseline-bom', 'baseline', 0, `\ufeff${healthy}`, 'infra'],
    ['baseline-empty-array-success', 'baseline', 0, withCounts({ success: [] }), 'fail'],
    ['baseline-empty-object-success', 'baseline', 0, withCounts({ success: {} }), 'fail'],
    [
      'baseline-nonempty-object-success',
      'baseline',
      0,
      withCounts({ success: { valid: true } }),
      'ok',
    ],
  ] as const
  const suite = createSuite('CP-FALSIFY classifier self-test')
  for (const [name, mode, code, payload, expected] of cases) {
    suite.test(name, () => {
      const [kind, detail] = classify(mode, code, payload)
      assert.equal(kind, expected, detail)
    })
  }
  await suite.finish()
  if (process.exitCode !== 1) console.log('self-test: classifier OK')
}

const kitRoot = resolve(import.meta.dir, '../..')
const auth = join(kitRoot, 'packages/auth')
const targetName = 'src/better-auth-env.ts'
const oracleFile = 'src/better-auth-origins.test.ts'
const target = join(auth, targetName)
const testFile = join(auth, oracleFile)

async function falsify() {
  assert.ok(statSync(target).isFile(), `missing ${target}`)
  assert.ok(statSync(testFile).isFile(), `no oracle test file found (${testFile})`)
  assert.ok(
    readFileSync(testFile, 'utf8').includes('assertTrustedOrigins'),
    `${testFile} does not exercise assertTrustedOrigins`,
  )
  assert.ok(
    readFileSync(target, 'utf8').includes('isGlobOrNullOrigin'),
    `isGlobOrNullOrigin not found in ${target}`,
  )

  const temp = tempDir('kit-falsify.')
  const suite = createSuite('CP-FALSIFY oracle')
  let stage = 'CP-FALSIFY baseline'
  try {
    const fixtureAuth = join(temp, 'packages/auth')
    mkdirSync(fixtureAuth, { recursive: true })
    // .turbo logs can be rewritten concurrently by another lane.
    const excluded = new Set(['node_modules', '.vitest', '.turbo'])
    cpSync(auth, fixtureAuth, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (source) => source === auth || !excluded.has(basename(source)),
    })
    symlinkSync(join(auth, 'node_modules'), join(fixtureAuth, 'node_modules'))
    symlinkSync(join(kitRoot, 'node_modules'), join(temp, 'node_modules'))
    symlinkSync(join(kitRoot, 'packages/config'), join(temp, 'packages/config'))
    symlinkSync(join(kitRoot, 'packages/ui'), join(temp, 'packages/ui'))

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
    )
    const json = join(temp, 'oracle.json')
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    function runOracle(cwd: string) {
      writeFileSync(json, '')
      // Bun 1.4.5 does not implement the fork pool's child.channel.unref().
      const result = run(
        process.execPath,
        [
          '--no-env-file',
          `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
          '--bun',
          'run',
          'test',
          '--',
          oracleFile,
          '--reporter=json',
          `--outputFile=${json}`,
          '--pool=threads',
          `--fsModuleCachePath=${join(temp, 'vitest-cache')}`,
        ],
        { cwd, env },
      )
      const raw = chomp(decoder.decode(readFileSync(json)))
      rmSync(json)
      return { code: result.code, raw }
    }

    console.log('== CP-FALSIFY baseline ==')
    const baseline = runOracle(auth)
    const [baselineKind, baselineDetail] = classify('baseline', baseline.code, baseline.raw)
    assert.equal(
      baselineKind,
      'ok',
      `${baselineKind === 'infra' ? 'baseline infrastructure error' : 'unhealthy baseline'} — ${baselineDetail}`,
    )
    console.log(`  ${baselineDetail}`)
    suite.report(stage, true)
    stage = 'CP-FALSIFY mutated oracle'

    const mutation = join(fixtureAuth, targetName)
    const source = readFileSync(mutation, 'utf8')
    const pattern = /function isGlobOrNullOrigin\([^)]*\):\s*boolean\s*\{.*?\n\}/s
    assert.match(source, pattern, `could not locate isGlobOrNullOrigin body in ${mutation}`)
    writeFileSync(
      mutation,
      source.replace(
        pattern,
        'function isGlobOrNullOrigin(_o: string): boolean {\n  return false\n}',
      ),
    )

    console.log('== CP-FALSIFY mutated oracle ==')
    const mutated = runOracle(fixtureAuth)
    const [mutatedKind, mutatedDetail] = classify('mutated', mutated.code, mutated.raw)
    assert.equal(
      mutatedKind,
      'ok',
      `${mutatedKind === 'infra' ? 'mutated run failed for infrastructure reasons — ' : ''}${mutatedDetail}\n${mutated.raw}`,
    )
    suite.report(stage, true)
    stage = 'CP-FALSIFY post-restore baseline'
    copyFileSync(target, mutation)

    console.log('== CP-FALSIFY post-restore baseline ==')
    const restored = runOracle(fixtureAuth)
    const [restoredKind, restoredDetail] = classify('baseline', restored.code, restored.raw)
    assert.equal(restoredKind, 'ok', `post-restore baseline — ${restoredDetail}`)
    console.log(`  ${restoredDetail}`)
    console.log(`broke packages/auth/${targetName} → test failed with ${mutatedDetail}`)
    suite.report(stage, true)
  } catch (error) {
    suite.report(stage, false, error)
  } finally {
    rmSync(temp, { recursive: true, force: true })
    await suite.finish()
  }
}

if (process.argv[2] === '--self-test') {
  console.log('== CP-FALSIFY classifier self-test ==')
  await runSelfTest()
} else {
  await falsify()
}
