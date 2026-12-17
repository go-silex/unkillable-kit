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
import { fakeBun, fakeTaskset } from './lib/bar-ssot-push-fixture'
import { hermeticGitEnv } from './lib/hermetic-git'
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
const spawnLane =
  "Bun.spawn(argv, { stdin: 'ignore', stdout: fd, stderr: fd, env: laneEnv(affinity) }).exited"
const laneArgv = "[...(affinity?.prefix ?? []), bun, 'run', lane, ...local]"
const hookDiagnostic = 'the pre-push lane script must invoke both lanes and the tooling selector'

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
  const zones = '{"version":1,"protected_prefixes":["apps/example-api/"],"omittable_apps":[]}\n'
  put(tree, 'config/kit/zero-edit-zones.json', zones)
  put(tree, 'config/product/inheritance.json', JSON.stringify({ upstreamCommit: 'a'.repeat(40) }))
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
  const toolingTasks = 'tooling-one tooling-two tooling-three tooling-four'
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
    // Only Linux exposes the original environment bytes to disambiguate a literal U+FFFD.
    if (process.platform === 'linux') check(tree, 0)
    else check(tree, 1, 'non-UTF-8 path in BAR_SSOT_ROOT')
    const setup = `export BAR_SSOT_ROOT="$1/root-"$'\\xff'; shift; exec "$@"`
    const args = ['-c', setup, 'fixture', tmp, bun, ...cli, 'scripts/kit/check-bar-ssot.ts']
    const result = run('bash', args, { cwd: root })
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /non-UTF-8 path in BAR_SSOT_ROOT/)
  })
  if (process.platform === 'linux') {
    suite.test('refuses selected Bun from a raw PATH entry before reading plans', () => {
      const setup = `bad="$1/plan-bin-"$'\\xff'; mkdir "$bad"; ln -s "$2" "$bad/bun"; export PATH="$bad:$PATH"; shift; exec "$@"`
      const args = ['-ec', setup, 'fixture', tmp, bun, ...cli, 'scripts/kit/check-bar-ssot.ts']
      const result = run('bash', args, {
        cwd: root,
        env: { ...process.env, BAR_SSOT_ROOT: baseline },
      })
      assert.equal(result.code, 1, result.stdout + result.stderr)
      assert.match(result.stderr, /cannot launch bun from a non-UTF-8 PATH element/)
    })
  }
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
  const mutateHook = (name: string, before: string, after: string, code = 1) =>
    fixture(
      name,
      code,
      (tree) => {
        assert.ok(hookSource.includes(before), `missing mutation target: ${before}`)
        put(tree, laneScript, hookSource.replaceAll(before, after))
      },
      code === 1 ? hookDiagnostic : undefined,
    )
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
  if (process.platform === 'linux') {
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
  }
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
  mutateHook(
    'lefthook copies inner steps',
    "runLane(bun, 'validate:full')",
    'Bun.spawn(["bun", "run", "lint"])',
  )
  mutateHook(
    'lefthook plan is not full execution',
    "runLane(bun, 'validate:full')",
    "runLane(bun, 'validate:full', '--', '--plan')",
  )
  mutateHook(
    'shared launcher runs plan instead of lanes',
    laneArgv,
    laneArgv.replace("'run', lane", "'run', lane, '--', '--plan'"),
  )
  mutateHook('local coverage receives push updates', 'pushUpdates = updates', "pushUpdates = ''")
  mutateHook('local coverage receives the remote', "process.argv[2] ?? ''", "'origin'")
  mutateHook('local coverage flag cannot be dropped', "'--local-pre-push'", "'--plan'")
  mutateHook('shared launcher resolves without running lanes', spawnLane, 'Promise.resolve(0)')
  mutateHook(
    'shared launcher executes no-op argv',
    laneArgv,
    laneArgv.replace("'run', lane", "'-e', ''"),
  )
  mutateHook(
    'shared launcher suppresses the child exit status',
    spawnLane,
    `${spawnLane}.then(() => 0)`,
  )
  mutateHook('launcher must use resolved Bun', laneArgv, laneArgv.replace('bun,', "'bun',"))
  mutateHook('gate must resolve Bun from checkout', "resolveTool('bun', cwd)", "'bun'")
  mutateHook('processor count must use resolved Bun', "[bun, '-e',", "['bun', '-e',")
  mutateHook(
    'lane verdict suppresses both failures',
    'return fullStatus || toolingStatus',
    'return 0',
  )
  mutateHook(
    'hook does not publish the lane verdict',
    'process.exitCode = await main()',
    'await main()',
  )
  mutateHook(
    'deletion skip reads only the first record',
    "stdin.slice(0, -1).split('\\n')",
    "stdin.slice(0, -1).split('\\n', 1)",
  )
  mutateHook(
    'lane invocation can span multiple lines',
    "runLane(bun, 'validate:full')",
    'runLane(\n  bun,\n  "validate:full",\n)',
    0,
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
    `${tooling} -- --ci-tooling-shard 1/4`,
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
    'validate:tooling = tooling-one · tooling-two · tooling-three · tooling-four\n',
  )
  changeFile(
    'wrapped tooling inventory',
    1,
    'docs/kit/testing.md',
    'validate:tooling = tooling-one · tooling-two ·\n  tooling-three · tooling-four\n',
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
  mutateHook(
    'missing hook tooling lane',
    "toolingStatus = await runLane(bun, 'validate:tooling')",
    '',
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
  mutateHook(
    'missing hook selector',
    "[bun, ...gateCli, 'scripts/kit/select-tooling.ts', '--pre-push', remote]",
    "[bun, '-e', '']",
  )
  mutateHook('selector must use resolved Bun', '[bun, ...gateCli,', "['bun', ...gateCli,")
  changeFile('missing ci selector', 1, ci, wiring(full, tooling))
  fixture('missing docs/kit/testing.md', 1, (tree) => rmSync(join(tree, 'docs/kit/testing.md')))
  fixture('missing package.json', 1, (tree) => rmSync(join(tree, 'package.json')))
}

function onRealMask(count: number, verify: (taskset: string, mask: string) => void) {
  const taskset = Bun.which('taskset')
  const cpus =
    taskset && run(taskset, ['-pc', String(process.pid)]).stdout.match(/:\s*(\d+)(?:-(\d+))?/)
  if (taskset && cpus) {
    const first = Number(cpus[1])
    const last = first + count - 1
    const mask = `${first}-${last}`
    if (Number(cpus[2] ?? cpus[1]) >= last && run(taskset, ['-c', mask, 'true']).code === 0) {
      verify(taskset, mask)
      return
    }
  }
  console.log(`  SKIP: cannot set a contiguous ${count}-CPU affinity mask here`)
}

function pushProbe() {
  const pushUrl = join(tmp, "remote's.git")
  const probe = join(tmp, 'push-probe')
  const meet = join(tmp, 'meet')
  const fixtureBin = join(tmp, 'bin')
  const env = hermeticGitEnv({
    ...process.env,
    PATH: [fixtureBin, join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter),
    PUSH_URL: 'origin',
    MEET: meet,
    REAL_BUN: bun,
  })
  const git = (...args: string[]) => {
    const result = run('git', args, { cwd: probe, env, mergeOutput: true })
    assert.equal(result.code, 0, result.stdout)
    return result.stdout.trimEnd()
  }
  mkdirSync(probe)
  git('init', '-q', '--template=', '--initial-branch=main', '--bare', pushUrl)
  git('init', '-q', '--template=', '--initial-branch=main')
  const tree = git('mktree')
  const head = git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'init',
  )
  git('update-ref', 'refs/heads/main', head)
  git('push', '-q', pushUrl, 'main')
  git('remote', 'add', 'origin', pushUrl)
  for (const path of [
    'lefthook.yml',
    laneWrapper,
    '.lefthook/pre-push/deny-upstream.sh',
    laneScript,
    'scripts/kit/deny-upstream-push.ts',
    'scripts/kit/lib/physical-path.ts',
    'config/kit/bunfig.gates.toml',
  ]) {
    const target = join(probe, path)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(join(root, path), target)
  }
  put(
    probe,
    '.lefthook/pre-push/trufflehog.sh',
    `#!/usr/bin/env bash
sleep "\${FIXTURE_SCAN_HOLD:-0}"
: >"\${MEET}/scanned"
`,
    0o755,
  )
  put(tmp, 'fake-bun.ts', fakeBun)
  put(
    tmp,
    'bin/bun',
    `#!/usr/bin/env bash\nexec "$REAL_BUN" "\${MEET%/*}/fake-bun.ts" "$@"\n`,
    0o755,
  )
  put(tmp, 'bin/taskset', fakeTaskset, 0o755)
  const installed = run('lefthook', ['install'], { cwd: probe, env, mergeOutput: true })
  assert.equal(installed.code, 0, installed.stdout)

  const push = (ref: string, accepted: boolean, overrides = {}, prefix: string[] = []) => {
    rmSync(meet, { recursive: true, force: true })
    mkdirSync(meet)
    const args = [...prefix, 'git', 'push', 'origin', `main:${ref}`]
    const result = run(args[0], args.slice(1), {
      cwd: probe,
      env: { ...env, FIXTURE_REF: ref, ...overrides },
      mergeOutput: true,
    })
    assert.equal(result.code === 0, accepted, result.stdout)
    // Lefthook indents script output. Check contiguous lane logs, not the runner's layout.
    return result.stdout.replace(/^ +/gm, '')
  }
  const fullBlock = 'fixture full lane starts\nfixture full lane warns\nfixture full lane ran\n'
  const toolingBlock =
    'fixture tooling lane starts\nfixture tooling lane warns\nfixture tooling lane ran\n'
  const summary = (fullCode: number, toolingCode: number) =>
    `pre-push: validate:full exit ${fullCode}, validate:tooling exit ${toolingCode}`
  const assertOutput = (out: string, text: string) => assert.ok(out.includes(text), out)

  assertOutput(
    push('probe', true, { FIXTURE_SCAN_HOLD: '0.3', VITEST_MAX_WORKERS: '6' }),
    `pre-push: processor count 8: both lanes at once\npre-push: CPU split: validate:full 4, validate:tooling 4\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  assert.equal(readFileSync(join(meet, 'full.workers'), 'utf8'), '3')
  assert.equal(readFileSync(join(meet, 'tooling.workers'), 'utf8'), '3')
  assertOutput(
    push('split', true, {
      FIXTURE_PROCESSORS: '12',
      FIXTURE_AFFINITY: '2-7,12-17',
      VITEST_MAX_WORKERS: '6',
    }),
    `pre-push: processor count 12: both lanes at once\npre-push: CPU split: validate:full 8, validate:tooling 4\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  assert.equal(readFileSync(join(meet, 'full.cpus'), 'utf8'), '2,3,4,5,6,7,12,13')
  assert.equal(readFileSync(join(meet, 'tooling.cpus'), 'utf8'), '14,15,16,17')
  assert.equal(readFileSync(join(meet, 'full.workers'), 'utf8'), '6')
  assert.equal(readFileSync(join(meet, 'tooling.workers'), 'utf8'), '3')
  assertOutput(
    push('affinity-mismatch', true, { FIXTURE_PROCESSORS: '12' }),
    `pre-push: cannot split CPU affinity with taskset\npre-push: processor count 12: one lane after the other\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  assert.ok(!(existsSync(join(meet, 'full.cpus')) || existsSync(join(meet, 'tooling.cpus'))))
  assertOutput(push('full-fails', false, { FIXTURE_FULL: '7' }), `${toolingBlock}${summary(7, 0)}`)
  assertOutput(
    push('tooling-fails', false, { FIXTURE_TOOLING: '7' }),
    `${fullBlock}${toolingBlock}${summary(0, 7)}`,
  )
  assertOutput(
    push('few', true, { FIXTURE_PROCESSORS: '6', VITEST_MAX_WORKERS: '6' }),
    `pre-push: processor count 6: one lane after the other\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
  )
  assert.equal(readFileSync(join(meet, 'full.workers'), 'utf8'), '6')
  assert.equal(readFileSync(join(meet, 'tooling.workers'), 'utf8'), '6')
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
  onRealMask(1, (taskset, mask) => {
    assertOutput(
      push('counted', true, { FIXTURE_PROCESSORS: '1', FIXTURE_REAL_BUN: '1' }, [
        taskset,
        '-c',
        mask,
      ]),
      'pre-push: processor count 1: one lane after the other\n',
    )
  })
  onRealMask(12, (taskset, mask) => {
    assertOutput(
      push('pinned-split', true, { FIXTURE_REAL_BUN: '1', FIXTURE_REAL_TASKSET: taskset }, [
        taskset,
        '-c',
        mask,
      ]),
      `pre-push: processor count 12: both lanes at once\npre-push: CPU split: validate:full 8, validate:tooling 4\n${fullBlock}${toolingBlock}${summary(0, 0)}`,
    )
  })
  assertOutput(push('actions', true, { GITHUB_ACTIONS: 'true' }), fullBlock)
  assertOutput(push('local-forward', true, { GITHUB_ACTIONS: '' }), fullBlock)
  const skipped = push('skipped', true, { FIXTURE_SELECT: '3' })
  assert.ok(existsSync(join(meet, 'full')) && !existsSync(join(meet, 'tooling')), skipped)
  assert.ok(!existsSync(join(meet, 'full.cpus')), skipped)
  const unselected = push('unselected', false, { FIXTURE_SELECT: '2' })
  assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))), unselected)
  const tempAlias = join(tmp, process.platform === 'linux' ? 'temp-\uFFFD' : 'temp-valid')
  mkdirSync(tempAlias)
  const directWithTemp = (setup: string, processors: string, remote = pushUrl) => {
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
        remote,
      ],
      {
        cwd: probe,
        env: {
          ...env,
          PUSH_URL: remote,
          FIXTURE_REF: 'temp-output',
          FIXTURE_PROCESSORS: processors,
        },
        stdin: `refs/heads/main ${head} refs/heads/temp-output ${'0'.repeat(40)}\n`,
      },
    )
  }
  const fallback = directWithTemp('export TMP="$1/missing-tmp" TEMP="$1/missing-temp"', '8')
  assert.equal(fallback.code, 0, fallback.stdout + fallback.stderr)
  assert.ok(existsSync(join(meet, 'full.ended')) && existsSync(join(meet, 'tooling.ended')))
  const dashRemote = directWithTemp('export GITHUB_ACTIONS=', '8', '--mirror')
  assert.equal(dashRemote.code, 0, dashRemote.stdout + dashRemote.stderr)
  assert.ok(existsSync(join(meet, 'full.ended')) && existsSync(join(meet, 'tooling.ended')))

  const rejected = directWithTemp(`export TMPDIR="$1/temp-"$'\\xff'`, '8')
  assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr)
  assertOutput(rejected.stdout, 'non-UTF-8 path in TMPDIR')
  assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))))
  if (process.platform === 'linux') {
    const linkedTemp = directWithTemp(
      `raw="$1/linked-target-"$'\\xff'; mkdir "$raw"; ln -s "$raw" "$1/linked-temp"; export TMPDIR="$1/linked-temp"`,
      '8',
    )
    assert.equal(linkedTemp.code, 1, linkedTemp.stdout + linkedTemp.stderr)
    assertOutput(linkedTemp.stdout, `non-UTF-8 path in ${join(tmp, 'linked-temp')}`)
    assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))))
  }
  const sequential = directWithTemp(`export TMPDIR="$1/temp-"$'\\xff'`, '7')
  assert.equal(sequential.code, 0, sequential.stdout + sequential.stderr)
  const parallel = directWithTemp(
    `export TMPDIR="$1/${process.platform === 'linux' ? 'temp-�' : 'temp-valid'}" TMP="$1/temp-"$'\\xff'`,
    '8',
  )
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
