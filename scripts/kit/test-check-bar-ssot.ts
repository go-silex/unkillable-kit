import assert from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createPrePushProbe } from './lib/pre-push-probe'
import { createSuite, run, tempDir } from './lib/self-test'

const root = resolve(import.meta.dir, '../..')
const tmp = tempDir('cp-bar-ssot-')
const suite = createSuite('CP-BAR-SSOT')
const bun = process.execPath
const cli = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install']
const laneWrapper = '.lefthook/pre-push/validate.sh'
const laneScript = 'scripts/kit/pre-push-validate.ts'
const ci = '.github/workflows/ci.yml'
const full = 'bun run validate:full'
const tooling = 'bun run validate:tooling'
const select = 'bun scripts/kit/select-tooling.ts'
const pointer = 'Primary bar: `bun run validate:full`.\n'
const lefthook = `pre-push:
  scripts:
    "validate.sh":
      runner: bash
      args: '"{1}"'
      skip: false
      use_stdin: true
`
const hookSource = readFileSync(join(root, laneScript), 'utf8')

function put(tree: string, path: string, content: string, mode?: number) {
  const target = join(tree, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, { mode })
}

function wiring(...commands: string[]) {
  return `jobs:\n  quality:\n    steps:\n${commands.map((cmd) => `      - run: ${cmd}\n`).join('')}`
}

function seed(tree: string) {
  for (const path of [
    'config/kit/bunfig.gates.toml',
    'config/kit/lock-policy.json',
    'scripts/kit/resolve-tree-identity.ts',
    'scripts/kit/root-gate.ts',
    'scripts/kit/check-lock-provenance.ts',
    'scripts/kit/check-release-age-excludes.ts',
    'scripts/kit/lib',
    'scripts/kit/lock-provenance',
    laneWrapper,
    laneScript,
    '.lefthook/pre-push/deny-upstream.sh',
    'scripts/kit/deny-upstream-push.ts',
    ...readdirSync(join(root, 'scripts/kit'))
      .filter((name) => /^root-gate-.*\.ts$/.test(name) && !name.endsWith('.test.ts'))
      .map((name) => `scripts/kit/${name}`),
  ])
    cpSync(join(root, path), join(tree, path), { recursive: true })
  for (const path of [
    'AGENTS.md',
    'docs/kit/README.md',
    'docs/kit/testing.md',
    'docs/kit/standards/stack.md',
    'docs/kit/processes/dev-process.md',
  ])
    put(tree, path, pointer)
  put(tree, 'lefthook.yml', lefthook)
  put(tree, 'bun.lock', '{"lockfileVersion":1,"workspaces":{"":{}},"packages":{}}\n')
  put(
    tree,
    'config/kit/zero-edit-zones.json',
    '{"protected_prefixes":["apps/example-api/"],"omittable_apps":[]}\n',
  )
  put(tree, 'apps/example-api/package.json', '{}\n')
  put(
    tree,
    'scripts/kit/test-coverage.ts',
    `
if (process.env.COVERAGE_LIST_PARTS === '1') console.log('apps/example-api 2')
else if (process.env.COVERAGE_LIST_ONLY === '1') console.log('apps/example-api')
`,
  )
  const plan =
    'bun --no-env-file --config=config/kit/bunfig.gates.toml run scripts/kit/root-gate.ts'
  const fullTasks =
    'uniquely-zz-gate lint typecheck banlist zod-major ts-major import-boundary test:kit-schema-sync wrangler-migrations:check test:wrangler-migrations zero-edit extract-dry-run test:coverage'
  const toolingTasks = 'tooling-one tooling-two tooling-three'
  put(
    tree,
    'package.json',
    JSON.stringify({
      trustedDependencies: [],
      scripts: {
        'validate:full': `${plan} ${fullTasks}`,
        'validate:tooling': `${plan} ${toolingTasks}`,
        ...Object.fromEntries(
          `${fullTasks} ${toolingTasks}`.split(' ').map((task) => [task, 'true']),
        ),
      },
    }),
  )
}

function check(tree: string, code: number, diagnostic?: string) {
  const result = run(bun, [...cli, 'scripts/kit/check-bar-ssot.ts'], {
    cwd: root,
    env: { ...process.env, BAR_SSOT_ROOT: tree },
  })
  assert.equal(result.code, code, `${result.stdout}${result.stderr}`)
  if (diagnostic) assert.ok(result.stderr.includes(diagnostic), result.stderr)
}

function matrix() {
  suite.test('live Kit tree', () => check(root, 0))
  const baseline = join(tmp, 'baseline')
  seed(baseline)
  suite.test('pointer-only docs', () => check(baseline, 0))
  suite.test('relative root override remains relative to the caller', () => {
    const result = run(
      bun,
      [
        '--no-env-file',
        `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
        '--no-install',
        join(root, 'scripts/kit/check-bar-ssot.ts'),
      ],
      { cwd: tmp, env: { ...process.env, PWD: tmp, CDPATH: '', BAR_SSOT_ROOT: 'baseline' } },
    )
    assert.equal(result.code, 0, result.stderr)
  })
  suite.test('bare root override with CDPATH is ambiguous', () => {
    const caller = join(tmp, 'bar-caller')
    const target = join(caller, 'target')
    const cdpath = join(tmp, 'bar-cdpath')
    cpSync(baseline, target, { recursive: true })
    put(
      join(cdpath, 'target'),
      'package.json',
      JSON.stringify({
        scripts: { 'validate:full': `sh -c 'echo "redirected CDPATH plan failed" >&2; exit 1'` },
      }),
    )
    const scan = (operand: string, searchPath: string) =>
      run(
        bun,
        [
          '--no-env-file',
          `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
          '--no-install',
          join(root, 'scripts/kit/check-bar-ssot.ts'),
        ],
        {
          cwd: caller,
          env: {
            ...process.env,
            PATH: `${dirname(bun)}${delimiter}${process.env.PATH}`,
            PWD: caller,
            CDPATH: searchPath,
            BAR_SSOT_ROOT: operand,
          },
        },
      )
    for (const [operand, searchPath] of [
      ['target', ''],
      ['./target', cdpath],
      [target, cdpath],
    ]) {
      const result = scan(operand, searchPath)
      assert.equal(result.code, 0, result.stdout + result.stderr)
    }
    const result = scan('target', cdpath)
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.equal(
      result.stderr,
      'check-bar-ssot: ambiguous under CDPATH: target; use ./target or an absolute path\n',
    )
  })
  const logicalAlias = join(tmp, 'logical-alias')
  const physicalParent = join(tmp, 'physical-parent')
  const physicalChild = join(physicalParent, 'child')
  mkdirSync(physicalChild, { recursive: true })
  cpSync(baseline, join(physicalParent, 'baseline'), { recursive: true })
  symlinkSync(physicalChild, logicalAlias)
  const splitRoot = /logical and physical roots differ/
  suite.test('absolute symlink/.. override cannot mix inventory and plans across roots', () => {
    const result = run(bun, [...cli, 'scripts/kit/check-bar-ssot.ts'], {
      cwd: root,
      env: { ...process.env, BAR_SSOT_ROOT: `${logicalAlias}/../baseline` },
    })
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stderr, splitRoot)
  })
  suite.test('relative .. override from symlink PWD cannot mix inventory and plans', () => {
    const result = run(
      'bash',
      [
        '-ec',
        'cd "$1"; shift; exec "$@"',
        'fixture',
        logicalAlias,
        bun,
        '--no-env-file',
        `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
        '--no-install',
        join(root, 'scripts/kit/check-bar-ssot.ts'),
      ],
      { cwd: root, env: { ...process.env, BAR_SSOT_ROOT: '../baseline' } },
    )
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stderr, splitRoot)
  })
  if (process.platform === 'linux') {
    suite.test('default root cannot silently follow the script into another checkout', () => {
      const entry = 'scripts/kit/check-bar-ssot.ts'
      const alias = join(tmp, 'aliased-bar', entry)
      mkdirSync(dirname(alias), { recursive: true })
      symlinkSync(join(root, entry), alias)
      const result = run(bun, [...cli, alias], {
        cwd: root,
        env: { ...process.env, BAR_SSOT_ROOT: '' },
      })
      assert.equal(result.code, 1, result.stdout + result.stderr)
      assert.match(
        result.stderr,
        /^check-bar-ssot: default root differs from the script entry root/,
      )
    })
  }
  suite.test('looks up plan Bun from the override root, not the caller', () => {
    const mark = join(tmp, 'plan-ran')
    put(
      baseline,
      'plan-bin/bun',
      `#!/bin/sh\n: > "$PLAN_MARK"\nprintf '%s\\n' '{"tasks":["fixture-plan"]}'\n`,
      0o755,
    )
    const result = run(bun, [...cli, 'scripts/kit/check-bar-ssot.ts'], {
      cwd: root,
      env: {
        ...process.env,
        BAR_SSOT_ROOT: baseline,
        PATH: `plan-bin${delimiter}${process.env.PATH}`,
        PLAN_MARK: mark,
      },
    })
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.ok(existsSync(mark), 'expected the Bun at the override root')
  })
  suite.test('lossy root override refuses a literal replacement-character alias', () => {
    const tree = join(tmp, 'root-\uFFFD')
    cpSync(baseline, tree, { recursive: true })
    check(tree, 0)
    const result = run(
      'bash',
      [
        '-c',
        `export BAR_SSOT_ROOT="$1/root-"$'\\xff'; shift; exec "$@"`,
        'fixture',
        tmp,
        bun,
        ...cli,
        'scripts/kit/check-bar-ssot.ts',
      ],
      { cwd: root },
    )
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /non-UTF-8 path in BAR_SSOT_ROOT/)
  })
  suite.test('refuses selected Bun from a raw PATH entry before reading plans', () => {
    const result = run(
      'bash',
      [
        '-ec',
        `bad="$1/plan-bin-"$'\\xff'; mkdir "$bad"; ln -s "$2" "$bad/bun"; export PATH="$bad:$PATH"; shift; exec "$@"`,
        'fixture',
        tmp,
        bun,
        ...cli,
        'scripts/kit/check-bar-ssot.ts',
      ],
      { cwd: root, env: { ...process.env, BAR_SSOT_ROOT: baseline } },
    )
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /cannot launch bun from a non-UTF-8 PATH element/)
  })
  const fixture = (
    name: string,
    code: number,
    change: (tree: string) => void,
    diagnostic?: string,
  ) => {
    suite.test(name, () => {
      const tree = join(tmp, 'case')
      cpSync(baseline, tree, { recursive: true })
      try {
        change(tree)
        check(tree, code, diagnostic)
      } finally {
        rmSync(tree, { recursive: true, force: true })
      }
    })
  }
  const changeFile = (
    name: string,
    code: number,
    file: string,
    content: string,
    diagnostic?: string,
  ) => fixture(name, code, (tree) => put(tree, file, content), diagnostic)
  const changeRecipe = (tree: string, lane: string, extra: string) => {
    const pkg = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8'))
    pkg.scripts[lane] += ` ${extra}`
    put(tree, 'package.json', JSON.stringify(pkg))
  }
  changeFile(
    'single-line inventory',
    1,
    'AGENTS.md',
    '# kit\nCI = validate:full (= lint · typecheck · banlist · zod-major · test:kit-schema-sync · wrangler-migrations)\n',
  )
  changeFile(
    'normative stack inventory',
    1,
    'docs/kit/standards/stack.md',
    '# stack\nCI = validate:full (= lint · typecheck · banlist · zod-major)\n',
  )
  changeFile(
    'split testing section inventory',
    1,
    'docs/kit/testing/section.md',
    'validate:full = lint · typecheck · banlist\n',
  )
  fixture('literal replacement character in inventory document', 0, (tree) =>
    put(tree, 'docs/kit/testing/\uFFFD.md', pointer),
  )
  fixture(
    'lossy inventory document refuses its valid alias',
    1,
    (tree) => {
      put(tree, 'docs/kit/testing/\uFFFD.md', pointer)
      writeFileSync(
        Buffer.concat([
          Buffer.from(`${tree}/docs/kit/testing/`),
          Buffer.from([0xff]),
          Buffer.from('.md'),
        ]),
        'validate:full = lint · typecheck · banlist\n',
      )
    },
    'non-UTF-8 path in docs/kit/testing',
  )
  changeFile(
    'wrapped middot inventory in TS hook',
    1,
    laneScript,
    `// validate:full = uniquely-zz-gate · lint ·\n//                 typecheck · banlist\n${hookSource}`,
    'wrapped validate:full step list belongs in package.json',
  )
  changeFile(
    'two markers on a CP row',
    0,
    'docs/kit/testing.md',
    '| **CP-KIT-SCHEMA** | sync + wrangler | `bun run test:kit-schema-sync` · `bun run wrangler-migrations:check` |\n',
  )
  changeFile(
    'three markers without validate:full',
    0,
    'docs/kit/testing.md',
    '| **CP-KIT-SCHEMA** | sync + wrangler | `bun run test:kit-schema-sync` · `bun run wrangler-migrations:check` · `bun run test:wrangler-migrations` |\n',
  )
  changeFile(
    'tokenizer unique name from fixture package.json',
    1,
    'AGENTS.md',
    '# kit\nCI = validate:full (= uniquely-zz-gate · lint · typecheck)\n',
  )
  changeFile('ci plan is not full execution', 1, ci, wiring(`${full} -- --plan`, select, tooling))
  changeFile(
    'ci partial group is not full execution',
    1,
    ci,
    wiring(`${full} -- --ci-group core --receipt /tmp/root-core.json`, select, tooling),
  )
  changeFile(
    'ci echo substring is not invoke by name',
    1,
    ci,
    wiring(`echo "${full}"`, select, tooling),
  )
  changeFile('ci comment is not invocation', 1, ci, `# ${full}\n`)
  fixture('duplicate coverage in canonical recipe', 1, (tree) =>
    changeRecipe(tree, 'validate:full', 'test:coverage'),
  )
  changeFile('ci run: bun run validate:full', 0, ci, wiring(full, select, tooling))
  const rootJoin = `${full} -- --ci-join "$RUNNER_TEMP/root-receipts" --producers-result "$PRODUCERS_RESULT" --coverage-result "$COVERAGE_RESULT" --parts-result "$PARTS_RESULT"`
  const shard = `${tooling} -- --ci-tooling-shard '\${{ matrix.shard.index }}/\${{ matrix.shard.count }}' --receipt "$RUNNER_TEMP/tooling-receipts/tooling-\${{ matrix.shard.index }}.json"`
  const joinTooling = `${tooling} -- --ci-tooling-join "$RUNNER_TEMP/tooling-receipts" --producers-result "$PRODUCERS_RESULT"`
  const sharded = wiring(rootJoin, select, `|\n          ${shard}`, joinTooling)
  changeFile('ci canonical shard and join', 0, ci, sharded)
  for (const omitted of [
    ' --coverage-result "$COVERAGE_RESULT"',
    ' --parts-result "$PARTS_RESULT"',
  ]) {
    changeFile(
      `root join missing a coverage producer result: ${omitted.trim()}`,
      1,
      ci,
      sharded.replace(omitted, ''),
    )
  }
  for (const replacement of [
    `${tooling} -- --plan`,
    `${tooling} -- --ci-tooling-shard 1/3`,
    `echo "${shard}"`,
  ]) {
    changeFile(
      `missing or non-executing tooling shard: ${replacement}`,
      1,
      ci,
      sharded.replace(shard, () => replacement),
    )
  }
  for (const replacement of [
    `${tooling} -- --plan`,
    `# ${joinTooling}`,
    `${tooling} -- --ci-tooling-join receipts`,
  ]) {
    changeFile(
      `missing or non-executing tooling join: ${replacement}`,
      1,
      ci,
      sharded.replace(joinTooling, () => replacement),
    )
  }
  changeFile(
    'tooling inventory copied to docs',
    1,
    'AGENTS.md',
    'validate:tooling = tooling-one · tooling-two · tooling-three\n',
  )
  changeFile(
    'wrapped tooling inventory',
    1,
    'docs/kit/testing.md',
    'validate:tooling = tooling-one · tooling-two ·\n  tooling-three\n',
  )
  fixture('recursive tooling recipe', 1, (tree) =>
    changeRecipe(tree, 'validate:tooling', 'validate:tooling'),
  )
  changeFile(
    'missing lane script registration',
    1,
    'lefthook.yml',
    lefthook.replace('validate.sh', 'trufflehog.sh'),
  )
  changeFile(
    'bad wrapper cannot retain the old inline invocations',
    1,
    laneWrapper,
    `${select} --pre-push "$1"\n${tooling}\n${full}\n`,
    'must exec the pinned Bun pre-push lane script',
  )
  changeFile(
    'inline pre-push commands are not scripts',
    1,
    'lefthook.yml',
    `pre-push:\n  commands:\n    validate-full:\n      run: ${full}\n    validate-tooling:\n      run: |\n        ${select} --pre-push "{1}"\n        ${tooling}\n`,
  )
  changeFile(
    'echo runner does not execute the lane script',
    1,
    'lefthook.yml',
    lefthook.replace('bash', 'echo'),
  )
  changeFile('missing tooling ci invocation', 1, ci, wiring(full, select, `echo "${tooling}"`))
  changeFile('missing ci selector', 1, ci, wiring(full, tooling))
  fixture('missing docs/kit/testing.md', 1, (tree) => rmSync(join(tree, 'docs/kit/testing.md')))
  fixture('missing package.json', 1, (tree) => rmSync(join(tree, 'package.json')))
}

function pushProbe() {
  const {
    pushUrl,
    probe,
    meet,
    fixtureBin,
    env,
    git,
    tree,
    head,
    push,
    fullBlock,
    toolingBlock,
    summary,
    assertOutput,
  } = createPrePushProbe(root, tmp)

  assertOutput(
    push('probe', true, { FIXTURE_SCAN_HOLD: '0.3' }),
    `pre-push: processor count 8: both lanes at once\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  assertOutput(push('full-fails', false, { FIXTURE_FULL: '7' }), `${toolingBlock}${summary(7, 0)}`)
  assertOutput(
    push('tooling-fails', false, { FIXTURE_TOOLING: '7' }),
    `${fullBlock}${toolingBlock}${summary(0, 7)}`,
  )
  assertOutput(push('full-one', false, { FIXTURE_FULL: '1' }), summary(1, 0))
  assertOutput(push('tooling-one', false, { FIXTURE_TOOLING: '1' }), summary(0, 1))
  assertOutput(
    push('enabled', true, { LEFTHOOK: '1' }),
    `${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  const tagInput = `refs/heads/main ${head} refs/tags/proof ${'0'.repeat(40)}\n`
  rmSync(meet, { recursive: true, force: true })
  mkdirSync(meet)
  const tag = run('git', ['push', pushUrl, 'main:refs/tags/proof'], {
    cwd: probe,
    env: { ...env, FIXTURE_INPUT: tagInput },
    mergeOutput: true,
  })
  assert.equal(tag.code, 0, tag.stdout)
  assertOutput(tag.stdout, `${fullBlock}${toolingBlock}${summary(0, 0)}`)
  assertOutput(
    push('few', true, { FIXTURE_PROCESSORS: '7' }),
    `pre-push: processor count 7: one lane after the other\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  assertOutput(
    push('few-full-fails', false, { FIXTURE_PROCESSORS: '7', FIXTURE_FULL: '7' }),
    `${toolingBlock}${summary(7, 0)}`,
  )
  assertOutput(
    push('few-tooling-fails', false, { FIXTURE_PROCESSORS: '7', FIXTURE_TOOLING: '7' }),
    `${toolingBlock}${summary(0, 7)}`,
  )
  for (const reply of ['fail', 'many']) {
    assertOutput(
      push(`uncounted-${reply}`, true, { FIXTURE_PROCESSORS: reply }),
      `pre-push: processor count not read: one lane after the other\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
    )
  }
  const taskset = Bun.which('taskset')
  const cpu = taskset && run(taskset, ['-pc', String(process.pid)]).stdout.match(/:\s*(\d+)/)?.[1]
  if (taskset && cpu && run(taskset, ['-c', cpu, 'true']).code === 0) {
    assertOutput(
      push('counted', true, { FIXTURE_PROCESSORS: '1', FIXTURE_REAL_BUN: '1' }, [
        taskset,
        '-c',
        cpu,
      ]),
      'pre-push: processor count 1: one lane after the other\n',
    )
  } else {
    console.log('  SKIP: no affinity mask can be set here, so the count under one is not exercised')
  }
  const skipped = push('skipped', true, { FIXTURE_SELECT: '3' })
  assert.equal(readFileSync(join(meet, 'invocations'), 'utf8'), 'full\n', skipped)
  assert.ok(existsSync(join(meet, 'full')) && !existsSync(join(meet, 'tooling')), skipped)
  const skippedFailure = push('skipped-failure', false, { FIXTURE_SELECT: '3', FIXTURE_FULL: '7' })
  assert.ok(existsSync(join(meet, 'full.ended')), skippedFailure)
  assert.ok(!existsSync(join(meet, 'tooling')), skippedFailure)
  const ambiguous = push('ambiguous', true, { FIXTURE_SELECT: '3', FIXTURE_DECISION: 'skip' })
  assert.ok(existsSync(join(meet, 'full.ended')), ambiguous)
  assert.ok(existsSync(join(meet, 'tooling.ended')), ambiguous)
  const unselected = push('unselected', false, { FIXTURE_SELECT: '2' })
  assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))), unselected)
  // Exercise multi-record Git input through the installed hook.
  const deletion = (ref: string) => `(delete) ${'0'.repeat(40)} refs/heads/${ref} ${head}\n`
  const update = `refs/heads/main ${head} refs/heads/mixed ${'0'.repeat(40)}\n`
  const invoke = (input: string, overrides: Record<string, string> = {}) => {
    rmSync(meet, { recursive: true, force: true })
    mkdirSync(meet)
    return run(join(probe, '.git/hooks/pre-push'), [pushUrl, pushUrl], {
      cwd: probe,
      env: { ...env, FIXTURE_INPUT: input, ...overrides },
      stdin: input,
      mergeOutput: true,
    })
  }
  const deletes = invoke(deletion('one') + deletion('two'))
  assert.equal(deletes.code, 0, deletes.stdout)
  assertOutput(deletes.stdout, 'every update deletes a remote ref: no lane runs')
  assert.ok(!existsSync(join(meet, 'selected')))
  const mixed = invoke(deletion('one') + update)
  assert.equal(mixed.code, 0, mixed.stdout)
  assert.ok(existsSync(join(meet, 'full.ended')))
  assert.ok(existsSync(join(meet, 'tooling.ended')))
  const invalidRef = invoke(deletion('invalid..ref'))
  assert.equal(invalidRef.code, 0, invalidRef.stdout)
  assert.ok(existsSync(join(meet, 'full.ended')))
  assert.ok(existsSync(join(meet, 'tooling.ended')))
  const invalidOid = invoke(deletion('bad-oid').replace(`${head}\n`, 'abc\n'))
  assert.equal(invalidOid.code, 0, invalidOid.stdout)
  assert.ok(existsSync(join(meet, 'full.ended')))
  assert.ok(existsSync(join(meet, 'tooling.ended')))
  const other = git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'other',
  )
  const mismatched = invoke(`refs/heads/other ${other} refs/heads/other ${'0'.repeat(40)}\n`)
  assert.notEqual(mismatched.code, 0, mismatched.stdout)
  assertOutput(mismatched.stdout, 'is not the checked-out commit')
  assert.ok(!existsSync(join(meet, 'selected')))
  // A new earlier PATH entry must not displace the resolved tool.
  const early = join(tmp, 'early')
  const resolved = invoke(update, {
    FIXTURE_PLANT_BUN: '1',
    PATH: [early, fixtureBin, join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter),
  })
  rmSync(early, { recursive: true, force: true })
  assert.equal(resolved.code, 0, resolved.stdout)
  assert.ok(existsSync(join(meet, 'full.ended')))
  assert.ok(existsSync(join(meet, 'tooling.ended')))
  const tempAlias = join(tmp, 'temp-\uFFFD')
  mkdirSync(tempAlias)
  const directWithTemp = (setup: string, processors: string) => {
    rmSync(meet, { recursive: true, force: true })
    mkdirSync(meet)
    writeFileSync(join(meet, 'scanned'), '')
    return run(
      'bash',
      [
        '-c',
        `unset TMPDIR TMP TEMP; ${setup}; shift; exec "$@"`,
        'fixture',
        tmp,
        bun,
        ...cli,
        laneScript,
        pushUrl,
      ],
      {
        cwd: probe,
        env: { ...env, FIXTURE_REF: 'temp-output', FIXTURE_PROCESSORS: processors },
        stdin: `refs/heads/main ${head} refs/heads/temp-output ${'0'.repeat(40)}\n`,
      },
    )
  }
  const fallback = directWithTemp('export TMP="$1/missing-tmp" TEMP="$1/missing-temp"', '8')
  assert.equal(fallback.code, 0, fallback.stdout + fallback.stderr)
  assert.ok(existsSync(join(meet, 'full.ended')) && existsSync(join(meet, 'tooling.ended')))

  const rejected = directWithTemp(`export TMPDIR="$1/temp-"$'\\xff'`, '8')
  assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr)
  assertOutput(rejected.stdout, 'non-UTF-8 path in TMPDIR')
  assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))))
  const linkedTemp = directWithTemp(
    `raw="$1/linked-target-"$'\\xff'; mkdir "$raw"; ln -s "$raw" "$1/linked-temp"; export TMPDIR="$1/linked-temp"`,
    '8',
  )
  assert.equal(linkedTemp.code, 1, linkedTemp.stdout + linkedTemp.stderr)
  assertOutput(linkedTemp.stdout, `non-UTF-8 path in ${join(tmp, 'linked-temp')}`)
  assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))))
  const sequential = directWithTemp(`export TMPDIR="$1/temp-"$'\\xff'`, '7')
  assert.equal(sequential.code, 0, sequential.stdout + sequential.stderr)
  const parallel = directWithTemp(`export TMPDIR="$1/temp-�" TMP="$1/temp-"$'\\xff'`, '8')
  assert.equal(parallel.code, 0, parallel.stdout + parallel.stderr)
  assert.deepEqual(readdirSync(tempAlias), [], 'temporary lane output is cleaned up')
  put(
    probe,
    'config/product/inheritance.json',
    JSON.stringify({ version: 1, upstreamCommit: head }),
  )
  git('remote', 'add', 'upstream', pushUrl)
  const blocked = run('git', ['push', 'upstream', 'main:blocked'], {
    cwd: probe,
    env,
    mergeOutput: true,
  })
  assert.notEqual(blocked.code, 0, blocked.stdout)
  assertOutput(blocked.stdout, `remote=upstream url=${pushUrl}`)
}

try {
  matrix()
  suite.test('pre-push scans, selects, runs in order, and still denies upstream', pushProbe)
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
