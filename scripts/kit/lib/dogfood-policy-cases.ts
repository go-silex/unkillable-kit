import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  copy,
  dayIn,
  type Fixture,
  kitIdentity,
  mirrorIdentity,
  mutateZones,
  productIdentity,
  requireCase,
  root,
  stack,
  worktree,
  write,
  writeExceptions,
  writeInheritance,
  zonesFile,
} from './dogfood-fixture'
import { renderProductDependabot } from './product-dependabot'
import { run } from './self-test'

export async function inventoryCases(f: Fixture, work: string) {
  const workflow = join(work, 'wf-inventory')
  mkdirSync(workflow, { recursive: true })
  await f.git(workflow, 'init', '-q')
  f.seedPolicy(workflow)
  await f.git(workflow, 'add', '--', zonesFile, 'scripts/kit/check-zero-edit-zones.ts')
  const prefix = '.github/workflows/'
  for (const [name, text] of [
    ['product-thing.yml', 'product-thing'],
    ['product-thing.yaml', 'product-thing-yaml'],
  ])
    write(workflow, prefix + name, `name: ${text}\n`)
  await f.git(
    workflow,
    'add',
    '-N',
    '--',
    `${prefix}product-thing.yml`,
    `${prefix}product-thing.yaml`,
  )
  const pass = await f.zero(workflow, kitIdentity)
  requireCase(
    pass.code === 0,
    'product- prefix workflow must pass inventory without being in protected_files',
    pass.out,
  )
  requireCase(
    pass.out.includes('mode=kit'),
    'workflow prefix fixture must run in kit mode',
    pass.out,
  )
  console.log('dogfood workflow inventory: product-thing.yml unlisted prefix → pass')
  write(workflow, `${prefix}rogue.yml`, 'name: rogue\n')
  write(workflow, `${prefix}rogue.yaml`, 'name: rogue-yaml\n')
  await f.git(workflow, 'add', '-N', '--', `${prefix}rogue.yml`, `${prefix}rogue.yaml`)
  const fail = await f.zero(workflow, kitIdentity)
  requireCase(
    fail.code !== 0,
    'expected workflow inventory gate to fail on unlisted rogue.yml',
    fail.out,
  )
  requireCase(
    fail.out.includes(
      'check-zero-edit-zones: unclassified workflows under .github/workflows (name product-*.yml / product-*.yaml or add to protected_files):',
    ),
    'expected workflow inventory header',
    fail.out,
  )
  requireCase(
    fail.out.includes(`UNCLASSIFIED WORKFLOW ${prefix}rogue.yml`),
    `expected UNCLASSIFIED WORKFLOW ${prefix}rogue.yml`,
    fail.out,
  )
  requireCase(
    fail.out.includes(`UNCLASSIFIED WORKFLOW ${prefix}rogue.yaml`),
    `expected UNCLASSIFIED WORKFLOW ${prefix}rogue.yaml (.yaml is not exempt)`,
    fail.out,
  )
  requireCase(
    !fail.out.includes(`UNCLASSIFIED WORKFLOW ${prefix}product-thing.`),
    'product- prefix must not be unclassified',
    fail.out,
  )
  requireCase(
    fail.out.includes('workflow inventory gate failed (ADR-0009 D3, D6)'),
    'expected workflow inventory die message',
    fail.out,
  )
  console.log('dogfood workflow inventory: rogue.yml + rogue.yaml unlisted → fail')

  const docs = join(work, 'docs-inventory')
  mkdirSync(docs)
  await f.git(docs, 'init', '-q')
  f.seedPolicy(docs)
  const tracked = 'docs/agents/issue-tracker.md'
  const protectedOnly = 'docs/extra/listed.md'
  mutateZones(docs, (policy) => policy.protected_files.push(protectedOnly))
  await f.git(docs, 'add', '--', zonesFile, 'scripts/kit/check-zero-edit-zones.ts')
  write(docs, tracked, '# Issue tracker\n')
  await f.git(docs, 'add', '-N', '--', tracked)
  const passed = await f.zero(docs, kitIdentity)
  requireCase(
    passed.code === 0 && passed.out.includes('mode=kit'),
    `tool-mandated ${tracked} must pass the inventory gate (kit mode)`,
    passed.out,
  )
  console.log(`dogfood docs inventory: tool-mandated ${tracked} → pass`)
  const strays = [
    'docs/other/x.md',
    'docs/agents/other.md',
    `${tracked}.orig`,
    'docs/other/issue-tracker.md',
    'docs/other/README.md',
    protectedOnly,
  ]
  for (const path of strays) {
    write(docs, path, '# stray\n')
    await f.git(docs, 'add', '-N', '--', path)
  }
  const failed = await f.zero(docs, kitIdentity)
  requireCase(failed.code !== 0, 'stray docs paths must fail the inventory gate', failed.out)
  const lines = failed.out.split('\n')
  for (const path of strays) {
    requireCase(
      lines.some((line) => line.endsWith(`UNCLASSIFIED ${path}`)),
      `expected UNCLASSIFIED ${path} (sibling, same basename, prefix-extended, or protected-only)`,
      failed.out,
    )
  }
  requireCase(
    !lines.some((line) => line.endsWith(`UNCLASSIFIED ${tracked}`)),
    `tool-mandated ${tracked} must not be reported unclassified`,
    failed.out,
  )
  console.log(
    'dogfood docs inventory: sibling / same-basename / prefix-extended / protected-only docs paths → fail',
  )
  mutateZones(docs, (policy) => {
    policy.protected_files = policy.protected_files.filter((path) => path !== tracked)
  })
  const unprotected = await f.zero(docs, kitIdentity)
  requireCase(
    unprotected.code !== 0 &&
      unprotected.out.includes(`tool_mandated_paths entry not in protected_files: ${tracked}`),
    'an unprotected tool_mandated_paths entry must be a config error',
    unprotected.out,
  )
  console.log('dogfood docs inventory: unprotected tool-mandated path → config error')
  for (const narrowed of ['apps/example-api/src/', 'apps/', './apps/example-api/']) {
    copy(docs, zonesFile)
    mutateZones(docs, (policy) => {
      policy.protected_prefixes = policy.protected_prefixes.map((entry) =>
        entry === 'apps/example-api/' ? narrowed : entry,
      )
    })
    const invalid = await f.zero(docs, kitIdentity)
    requireCase(
      invalid.code !== 0 &&
        invalid.out.includes(
          `protected_prefixes apps entry must be exactly apps/<name>/ (the kit-app list, Roxabi/roxabi-boilerplate-cf#318): ${narrowed}`,
        ),
      `protected_prefixes entry ${narrowed} must be a config error`,
      invalid.out,
    )
  }
  console.log(
    'dogfood docs inventory: narrowed / bare / dot-prefixed apps protected_prefixes entry → config error',
  )
}

export async function stackCases(f: Fixture, work: string) {
  const tree = join(work, 'stack-ownership')
  mkdirSync(tree)
  await f.git(tree, 'init', '-q', '-b', 'main')
  f.seedPolicy(tree)
  write(tree, '.dev/stack.yml', 'schema_version: "1.0"\nname: kit\n')
  write(tree, 'package.json', '{ "name": "kit" }\n')
  await f.commit(tree, 'chore: kit tip')
  writeInheritance(tree, await f.git(tree, 'rev-parse', 'HEAD'))
  await f.commit(tree, 'chore: pin inheritance')
  appendFileSync(join(tree, 'package.json'), '\n')
  const neg = await f.zero(tree, productIdentity)
  requireCase(
    neg.code !== 0 && neg.out.includes('FORBIDDEN package.json'),
    'package.json dual-edit must stay FORBIDDEN while stack.yml ownership moves',
    neg.out,
  )
  await f.git(tree, 'checkout', '-q', '--', 'package.json')
  appendFileSync(join(tree, '.dev/stack.yml'), 'name: acme\n')
  requireCase(
    !existsSync(join(tree, 'config/product/zero-edit-exceptions.json')),
    'stack ownership fixture must not plant an exception',
  )
  const pass = await f.zero(tree, productIdentity)
  requireCase(
    pass.code === 0 &&
      !pass.out.includes('FORBIDDEN .dev/stack.yml') &&
      pass.out.includes('mode=product'),
    'a product edit of .dev/stack.yml must pass zero-edit with no exception',
    pass.out,
  )
  console.log('dogfood stack ownership: product edit of .dev/stack.yml → pass (no exception)')

  const contract = join(work, 'stack-contract')
  mkdirSync(contract)
  await f.git(contract, 'init', '-q', '-b', 'main')
  write(contract, '.dev/stack.yml', stack + worktree)
  await f.commit(contract, 'chore: kit tip')
  writeInheritance(contract, await f.git(contract, 'rev-parse', 'HEAD'))
  await f.commit(contract, 'chore: pin inheritance')
  write(
    contract,
    '.dev/stack.yml',
    (stack + worktree)
      .replace('name: cf-chemin-a', 'name: acme')
      .replace('component: unkillable-kit', 'component: acme'),
  )
  const filled = await f.bun('check-stack-contract.ts', { STACK_CONTRACT_ROOT: contract })
  requireCase(
    filled.code === 0 && filled.out.includes('check-stack-contract: OK (product)'),
    'a filled product .dev/stack.yml must pass stack-contract',
    filled.out,
  )
  appendFileSync(
    join(contract, '.dev/stack.yml'),
    'review:\n  roster:\n    agents:\n      R-tester: never\n',
  )
  const never = await f.bun('check-stack-contract.ts', { STACK_CONTRACT_ROOT: contract })
  requireCase(
    never.code !== 0 &&
      never.out.includes('review.roster never override not in upstream: R-tester'),
    'a new review.roster never override must fail stack-contract',
    never.out,
  )
  console.log('dogfood stack contract: filled product → pass; new never → fail')
}

export async function baseLineage(f: Fixture, work: string) {
  const kit = join(work, 'kit')
  const mirror = join(work, 'mirror')
  const product = join(work, 'product')
  await f.seedKit(kit)
  await f.git('.', 'clone', '-q', `file://${kit}`, mirror)
  write(mirror, 'packages/feedback/package.json', '{ "name": "@kit/feedback" }\n')
  write(mirror, 'docs/product/spark-feedback-org.md', '# feedback org\n')
  await f.commit(mirror, 'feat: mirror adds feedback')
  const mirrorTip = await f.git(mirror, 'rev-parse', 'HEAD')
  await f.git('.', 'clone', '-q', `file://${mirror}`, product)
  writeInheritance(product, mirrorTip)
  await f.commit(product, 'chore: pin inheritance to mirror tip')
  write(product, 'apps/acme-web/index.ts', 'export {}\n')
  write(product, 'config/product/acme.json', '{}\n')
  await f.commit(product, 'feat: product app')
  await f.assertZero(
    'mirror chain: product pinned to the mirror tip → accepted',
    product,
    0,
    `OK (product mode, base=${mirrorTip}`,
  )
  const malformedZones = JSON.parse(readFileSync(join(product, zonesFile), 'utf8'))
  malformedZones.protected_prefixes.push(42)
  const malformedFile = 'malformed-zones.json'
  write(work, malformedFile, JSON.stringify(malformedZones))
  const malformed = await f.bun('check-zero-edit-zones.ts', {
    ZERO_EDIT_ROOT: product,
    ZERO_EDIT_ZONES_FILE: join(work, malformedFile),
    GITHUB_REPOSITORY: productIdentity,
  })
  requireCase(
    malformed.code === 1 &&
      malformed.out.includes('zones protected_prefixes entries must be strings'),
    'numeric protected prefix must not be ignored in Product mode',
    malformed.out,
  )
  console.log('dogfood lineage/expiry: Product zones: numeric protected prefix → config error')
  const checkedMirror = await f.zero(mirror, mirrorIdentity)
  requireCase(
    checkedMirror.code === 0 && checkedMirror.out.includes('mode=kit'),
    'mirror chain: the mirror must stay kit mode',
    checkedMirror.out,
  )
  write(mirror, 'package.json', '{ "name": "kit", "mirror": 2 }\n')
  await f.commit(mirror, 'chore: mirror advances')
  const tip2 = await f.git(mirror, 'rev-parse', 'HEAD')
  await f.git(product, 'fetch', '-q', 'origin')
  await f.git(product, 'merge', '-q', '--no-edit', tip2)
  writeInheritance(product, tip2)
  await f.commit(product, 'chore: re-inherit mirror tip')
  await f.assertZero(
    'legit re-inherit: marker moved to a newer mirror tip → accepted',
    product,
    0,
    `OK (product mode, base=${tip2}`,
  )

  for (const deletion of [true, false]) {
    const tree = join(work, deletion ? 'launder-readd' : 'launder-product-base')
    await f.git('.', 'clone', '-q', `file://${product}`, tree)
    if (deletion) await f.git(tree, 'rm', '-q', 'config/product/inheritance.json')
    write(tree, 'package.json', '{ "name": "kit", "tampered": true }\n')
    await f.commit(tree, deletion ? 'chore: tamper (drops marker)' : 'chore: tamper')
    const changed = await f.git(tree, 'rev-parse', 'HEAD')
    writeInheritance(tree, changed)
    await f.commit(
      tree,
      deletion
        ? 'chore: re-add marker at the tampering commit'
        : 'chore: re-pin to a product commit',
    )
    requireCase(
      !(await f.git(tree, 'diff', '--name-only', changed, 'HEAD', '--', 'package.json')),
      `launder (${deletion ? 'a' : 'b'}) fixture must leave no protected diff against the pinned base`,
    )
    await f.assertZero(
      deletion
        ? 'launder (a): marker deleted then re-added at the editing commit → refused'
        : 'launder (b): marker pinned to a product commit → refused',
      tree,
      1,
      'descends from',
    )
  }
  const shallow = join(work, 'shallow')
  await f.git('.', 'clone', '-q', '--depth', '3', `file://${product}`, shallow)
  await f.assertZero('shallow clone: lineage unverifiable → refused', shallow, 1, 'shallow clone')
}

export async function nonAsciiCases(f: Fixture, work: string) {
  if (process.platform === 'linux') await zeroEditByteInputs(f, work)
  const cases = [
    ['clean', '', 'clean product mode with core.quotePath=true → accepted'],
    ['product-owned', 'apps/acme-web/équipe.ts', 'product-owned non-ASCII path → accepted'],
    [
      'committed-addition',
      'packages/équipe/committed-addition.ts',
      'committed protected non-ASCII addition → FORBIDDEN',
    ],
    [
      'committed-edit',
      'packages/équipe/committed-edit.ts',
      'committed protected non-ASCII edit → FORBIDDEN',
    ],
    [
      'unstaged-edit',
      'packages/équipe/unstaged-edit.ts',
      'unstaged tracked protected non-ASCII edit → FORBIDDEN',
    ],
    [
      'staged-addition',
      'packages/équipe/staged-addition.ts',
      'index-only staged protected non-ASCII addition → FORBIDDEN',
    ],
    [
      'untracked-addition',
      'packages/équipe/untracked-addition.ts',
      'untracked protected non-ASCII addition → FORBIDDEN',
    ],
  ]
  for (const [name, path, label] of cases)
    await nonAsciiCase(f, join(work, name), name, path, label)
}

async function zeroEditByteInputs(f: Fixture, work: string) {
  const tree = join(work, 'root-\uFFFD')
  mkdirSync(tree, { recursive: true })
  await f.git(tree, 'init', '-q')
  await f.git(tree, 'remote', 'add', 'origin', 'https://example.invalid/local')
  copy(tree, zonesFile)
  const config = readFileSync(join(tree, zonesFile))
  const override = join(tree, 'override-\uFFFD.json')
  const sentinel = join(tree, 'sentinel-\uFFFD')
  const gitConfig = join(tree, 'git-\uFFFD.conf')
  write(tree, 'override-\uFFFD.json', config)
  write(tree, 'sentinel-\uFFFD', '')
  write(
    tree,
    'git-\uFFFD.conf',
    `[remote "origin"]\n\turl = https://github.com/${kitIdentity}.git\n`,
  )
  const setup = run(
    'sh',
    [
      '-ec',
      `bad=$(printf '\\377')
mkdir -p "../root-$bad/config/kit"
printf '%s' not-json > "override-$bad.json"
printf '%s' not-json > "../root-$bad/${zonesFile}"`,
    ],
    { cwd: tree, env: f.env },
  )
  requireCase(setup.code === 0, 'create raw zero-edit input paths', setup.stderr)

  const zero = (action: string, overrides: NodeJS.ProcessEnv = {}, args: string[] = []) =>
    run(
      'sh',
      [
        '-ec',
        `bad=$(printf '\\377'); ${action}; exec "$@"`,
        'zero-edit-byte-input',
        process.execPath,
        '--no-env-file',
        `--config=${root}/config/kit/bunfig.gates.toml`,
        '--no-install',
        join(root, 'scripts/kit/check-zero-edit-zones.ts'),
        ...args,
      ],
      {
        cwd: tree,
        env: {
          ...f.env,
          ZERO_EDIT_ROOT: tree,
          ZERO_EDIT_ZONES_FILE: override,
          ZERO_EDIT_HARNESS_SENTINEL: sentinel,
          ZERO_EDIT_MODE: 'kit',
          GIT_CONFIG_GLOBAL: gitConfig,
          GITHUB_REPOSITORY: kitIdentity,
          ...overrides,
        },
        mergeOutput: true,
      },
    )
  const literal = zero(':')
  requireCase(
    literal.code === 0 && literal.stdout.includes('OK (kit mode'),
    'literal U+FFFD working directory, root, zones, sentinel and Git config paths must pass',
    literal.stdout,
  )
  const gitOverlay = zero(':', { ZERO_EDIT_MODE: '', GITHUB_REPOSITORY: '' })
  requireCase(
    gitOverlay.code === 0 && gitOverlay.stdout.includes(`mode=kit identity=${kitIdentity}`),
    'Git must honor the selected GIT_CONFIG_GLOBAL when resolving the origin identity',
    gitOverlay.stdout,
  )
  for (const [input, action] of [
    [
      'ZERO_EDIT_ROOT',
      `export ZERO_EDIT_ROOT="\${PWD%/*}/root-$bad" ZERO_EDIT_ZONES_FILE=${zonesFile}`,
    ],
    ['ZERO_EDIT_ZONES_FILE', 'export ZERO_EDIT_ZONES_FILE="override-$bad.json"'],
    ['ZERO_EDIT_HARNESS_SENTINEL', 'export ZERO_EDIT_HARNESS_SENTINEL="sentinel-$bad"'],
    ['GIT_CONFIG_GLOBAL', 'export GIT_CONFIG_GLOBAL="$PWD/git-$bad.conf"'],
    ['cwd', 'cd "../root-$bad"'],
  ]) {
    const invalid = zero(action)
    requireCase(
      invalid.code === 1 &&
        invalid.stdout.includes('non-UTF-8') &&
        invalid.stdout.includes(input) &&
        !invalid.stdout.includes('mode=kit'),
      `malformed bytes in zero-edit ${input} must not select its U+FFFD neighbor`,
      invalid.stdout,
    )
    console.log(`dogfood zero-edit byte inputs: malformed ${input} → refused`)
  }
  const inactive = zero('export ZERO_EDIT_HARNESS_SENTINEL="sentinel-$bad"', { ZERO_EDIT_MODE: '' })
  requireCase(
    inactive.code === 0 && inactive.stdout.includes('OK (kit mode'),
    'the sentinel is not a path input without the explicit mode override',
    inactive.stdout,
  )

  const invalidZones = 'invalid-zones.json'
  const policy = JSON.parse(config.toString())
  policy.protected_files.push('packages/\uFFFD')
  const encoded = Buffer.from(JSON.stringify(policy))
  const replacement = Buffer.from('\uFFFD')
  const offset = encoded.lastIndexOf(replacement)
  write(
    tree,
    invalidZones,
    Buffer.concat([
      encoded.subarray(0, offset),
      Buffer.from([0xff]),
      encoded.subarray(offset + replacement.length),
    ]),
  )
  const invalid = zero(':', { ZERO_EDIT_ZONES_FILE: invalidZones })
  requireCase(
    invalid.code === 1 &&
      invalid.stdout.includes('non-UTF-8') &&
      !invalid.stdout.includes('mode=kit'),
    'a malformed protected path in zones JSON must not be replaced with U+FFFD',
    invalid.stdout,
  )
  console.log('dogfood zero-edit byte inputs: malformed zones JSON → refused')

  const rawOrigin = 'raw-origin.gitconfig'
  write(
    tree,
    rawOrigin,
    Buffer.concat([
      Buffer.from('[remote "origin"]\n\turl = https://example.org/'),
      Buffer.from([0xff]),
      Buffer.from('\n'),
    ]),
  )
  const gitEnv = { ZERO_EDIT_MODE: '', GIT_CONFIG_GLOBAL: join(tree, rawOrigin) }
  const origin = zero(':', { ...gitEnv, GITHUB_REPOSITORY: '' })
  requireCase(
    origin.code === 1 && origin.stdout.includes('non-UTF-8 data in origin URL'),
    'a malformed origin identity must not participate in policy classification',
    origin.stdout,
  )
  const repoOverride = zero(':', gitEnv)
  requireCase(
    repoOverride.code === 0 && repoOverride.stdout.includes(`mode=kit identity=${kitIdentity}`),
    'GITHUB_REPOSITORY must retain precedence over an unused origin identity',
    repoOverride.stdout,
  )
  console.log('dogfood zero-edit byte inputs: origin identity validated only when selected')

  const listed = 'config/shared/\uFFFD.json'
  policy.protected_files.push(listed)
  policy.tool_mandated_paths.push(listed)
  write(tree, 'override-\uFFFD.json', JSON.stringify(policy))
  write(tree, listed, '{}')
  await f.git(tree, 'add', '--', 'config/shared')
  const classified = zero(':')
  requireCase(classified.code === 0, 'the literal tool-mandated path must pass', classified.stdout)
  const rawIndex = run(
    'sh',
    [
      '-ec',
      `bad=$(printf '\\377')
printf '%s' '{}' > "config/shared/$bad.json"
git add -- config/shared`,
    ],
    { cwd: tree, env: f.env },
  )
  requireCase(rawIndex.code === 0, 'stage the raw-byte index filename', rawIndex.stderr)
  const unclassified = zero(':')
  requireCase(
    unclassified.code === 1 &&
      unclassified.stdout.includes(`UNCLASSIFIED ${listed}`) &&
      unclassified.stdout.includes('inventory gate failed'),
    'Git inventory must distinguish raw path bytes from the literal U+FFFD tool-mandated path',
    unclassified.stdout,
  )
  console.log('dogfood zero-edit byte inputs: Git -z path keys keep their original bytes')

  const product = join(work, 'renderer-path')
  await f.seedKit(product)
  writeInheritance(product, await f.git(product, 'rev-parse', 'HEAD'))
  await f.commit(product, 'chore: pin inheritance')
  write(product, 'apps/acme/package.json', '{"name":"acme"}')
  write(product, '.github/dependabot.yml', renderProductDependabot(['/apps/acme']))
  await f.git(product, 'add', '--', 'apps/acme/package.json', '.github/dependabot.yml')
  const rendererEnv = {
    ZERO_EDIT_ROOT: product,
    ZERO_EDIT_ZONES_FILE: '',
    ZERO_EDIT_MODE: '',
    GITHUB_REPOSITORY: productIdentity,
  }
  const valid = zero(':', rendererEnv)
  requireCase(
    valid.code === 0 && valid.stdout.includes('OK (product mode'),
    'valid renderer PATH must permit the canonical Product configuration',
    valid.stdout,
  )
  const rawPath = 'export PATH="$PWD/missing-$bad:$PATH"'
  const preflight = zero(rawPath, rendererEnv, ['--product-dependabot-preflight'])
  requireCase(
    preflight.code === 0 && preflight.stdout.includes('PREFLIGHT ONLY'),
    'direct Git may skip missing raw PATH entries when the renderer is not used',
    preflight.stdout,
  )
  const renderer = zero(rawPath, rendererEnv)
  requireCase(
    renderer.code === 1 && renderer.stdout.includes('non-UTF-8 path in PATH'),
    'the inherited renderer must not receive a lossy PATH for its Git lookup',
    renderer.stdout,
  )
  console.log('dogfood zero-edit byte inputs: raw PATH misses allowed only outside renderer lookup')
}

async function nonAsciiCase(f: Fixture, tree: string, name: string, path: string, label: string) {
  await f.seedKit(tree)
  await f.git(tree, 'config', 'core.quotePath', 'true')
  if (name.endsWith('-edit')) {
    write(tree, path, 'export const inherited = true\n')
    await f.commit(tree, 'chore: seed inherited non-ASCII path')
  }
  writeInheritance(tree, await f.git(tree, 'rev-parse', 'HEAD'))
  await f.commit(tree, 'chore: pin inheritance')
  if (path) {
    write(
      tree,
      path,
      name.endsWith('-edit') ? 'export const inherited = false\n' : 'export const added = true\n',
    )
    if (name.startsWith('committed-') || name === 'product-owned')
      await f.commit(tree, `feat: ${label}`)
    if (name === 'staged-addition') {
      await f.git(tree, 'add', '--', path)
      rmSync(join(tree, path))
    }
  }
  const allowed = name === 'clean' || name === 'product-owned'
  await f.assertZero(
    label,
    tree,
    allowed ? 0 : 1,
    allowed ? 'OK (product mode' : `FORBIDDEN ${path}`,
  )
}

export async function exceptionExpiry(f: Fixture, tree: string) {
  const [d30, d60, d120] = [dayIn(30), dayIn(60), dayIn(120)]
  await f.seedKit(tree)
  writeInheritance(tree, await f.git(tree, 'rev-parse', 'HEAD'))
  await f.commit(tree, 'chore: pin inheritance')
  write(tree, 'package.json', '{ "name": "acme" }\n')
  writeExceptions(tree, ['package.json', '2099-12-31'])
  await f.commit(tree, 'chore: legacy exception', '2026-01-01T12:00:00+00:00')
  await f.assertZero(
    'legacy exception (granted before the cap) beyond 90 days → accepted',
    tree,
    0,
    'OK  package.json',
  )
  write(tree, 'README.md', '# acme\n')
  const edits = [
    [
      '2099-12-31',
      d60,
      'chore: new exception within the cap',
      'new exception within 90 days → accepted',
      'OK  README.md',
    ],
    [
      '2099-12-31',
      d120,
      'chore: extend the new exception',
      'new exception beyond 90 days → refused (legacy one not flagged)',
      'OVER CAP README.md',
    ],
    [
      '2099-12-31',
      d60,
      'chore: shorten the new exception',
      'shortened exception → accepted',
      'OK  README.md',
    ],
    [
      '2098-12-31',
      d60,
      'chore: shorten the legacy exception',
      'legacy exception shortened (still beyond 90 days) → accepted',
      'OK  package.json',
    ],
    [
      '2100-12-31',
      d60,
      'chore: extend the legacy exception',
      'legacy exception extended after the effective date → refused',
      'OVER CAP package.json',
    ],
    [
      d30,
      d60,
      'chore: shorten within the cap',
      'extension cut back within 90 days → accepted',
      'OK  package.json',
    ],
    [d30, d120, '', 'uncommitted extension beyond 90 days → refused', 'OVER CAP README.md'],
  ]
  for (const [pkg, readme, message, label, needle] of edits) {
    writeExceptions(tree, ['package.json', pkg], ['README.md', readme])
    if (message) await f.commit(tree, message)
    await f.assertZero(label, tree, needle.startsWith('OK') ? 0 : 1, needle)
    if (message === 'chore: extend the new exception') {
      const flagged = await f.zero(tree, productIdentity)
      requireCase(
        !flagged.out.includes('OVER CAP package.json'),
        'the grandfathered legacy exception must not be flagged',
        flagged.out,
      )
    }
  }
}
