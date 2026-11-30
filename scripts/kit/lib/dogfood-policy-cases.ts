import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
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
import { OMISSION_FILE } from './kit-apps'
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
          `protected_prefixes apps entry must be exactly apps/<name>/: ${narrowed}`,
        ),
      `protected_prefixes entry ${narrowed} must be a config error`,
      invalid.out,
    )
  }
  console.log(
    'dogfood docs inventory: narrowed / bare / dot-prefixed apps protected_prefixes entry → config error',
  )
  copy(docs, zonesFile)
  mutateZones(docs, (policy) => policy.omittable_apps.push('acme-web'))
  const badEligibility = await f.zero(docs, kitIdentity)
  requireCase(
    badEligibility.code === 1 && badEligibility.out.includes('omittable_apps: "acme-web"'),
    'Kit zones check must reject eligibility for an App outside the roster',
    badEligibility.out,
  )
}

export async function omissionCases(f: Fixture, tree: string) {
  const omitted = 'apps/starter-web'
  const inherited = `${omitted}/inherited.ts`
  const carried = 'apps/example-api/carried.ts'
  await f.seedKit(tree)
  // Set, not appended: the seeded zones may already list Apps (the live allowlist).
  mutateZones(tree, (policy) => {
    policy.omittable_apps = ['starter-web']
  })
  write(tree, inherited, 'export const original = true\n')
  write(tree, carried, 'export const original = true\n')
  await f.commit(tree, 'chore: inherited omission eligibility and App sources')
  const base = await f.git(tree, 'rev-parse', 'HEAD')
  write(tree, OMISSION_FILE, '{"version":1,"apps":["starter-web"]}\n')
  const kit = await f.zero(tree, kitIdentity)
  requireCase(
    kit.code === 1 && kit.out.includes('a Kit tree cannot declare omitted Kit Apps'),
    'Kit must refuse an omission declaration',
    kit.out,
  )
  writeInheritance(tree, base)
  await f.commit(tree, 'chore: introduce Product marker')
  await f.git(tree, 'rm', '-r', '-q', '--', omitted)
  await f.assertZero(
    'staged removal still present in HEAD',
    tree,
    1,
    'declared omitted but present',
  )
  await f.commit(tree, 'chore: omit starter-web')
  await f.assertZero('declared removal accepted', tree, 0, 'allowed omitted Kit Apps: starter-web')

  write(tree, `${omitted}/untracked.ts`, 'export {}\n')
  await f.assertZero('omitted untracked file refused', tree, 1, 'declared omitted but present')
  await f.git(tree, 'add', '--', `${omitted}/untracked.ts`)
  rmSync(join(tree, `${omitted}/untracked.ts`))
  await f.assertZero('omitted index addition refused', tree, 1, 'declared omitted but present')
  await f.git(tree, 'restore', '--staged', '--', `${omitted}/untracked.ts`)
  write(tree, inherited, 'export const original = false\n')
  await f.commit(tree, 'chore: restore an edited file inside the omitted App')
  await f.assertZero('omitted inherited edit refused', tree, 1, 'declared omitted but present')
  await f.git(tree, 'rm', '-q', '--', inherited)
  await f.commit(tree, 'chore: remove the restored file')

  rmSync(join(tree, carried))
  await f.assertZero('carried deletion is still forbidden', tree, 1, `FORBIDDEN ${carried}`)
  await f.git(tree, 'restore', '--', carried)
  const originalZones = readFileSync(join(tree, zonesFile))
  mutateZones(tree, (policy) => {
    policy.omittable_apps = ['starter-web', 'mcp-example']
  })
  writeExceptions(tree, [zonesFile, dayIn(30)])
  await f.assertZero(
    'exception cannot expand eligibility',
    tree,
    1,
    'must match the inherited allowlist',
  )
  const override = join(tree, 'override-zones.json')
  const env = {
    GITHUB_REPOSITORY: productIdentity,
    ZERO_EDIT_ROOT: tree,
    ZERO_EDIT_ZONES_FILE: override,
  }
  write(tree, 'override-zones.json', originalZones)
  const canonicalChanged = await f.bun('check-zero-edit-zones.ts', env)
  requireCase(
    canonicalChanged.code === 1 &&
      canonicalChanged.out.includes('must match the inherited allowlist'),
    'an unchanged override cannot hide widened canonical eligibility',
    canonicalChanged.out,
  )
  write(tree, 'override-zones.json', readFileSync(join(tree, zonesFile)))
  write(tree, zonesFile, originalZones)
  const overrideChanged = await f.bun('check-zero-edit-zones.ts', env)
  requireCase(
    overrideChanged.code === 1 &&
      overrideChanged.out.includes('must match the inherited allowlist'),
    'an override cannot widen otherwise unchanged eligibility',
    overrideChanged.out,
  )
  write(tree, zonesFile, readFileSync(override))
  await f.git(tree, 'add', '--', zonesFile)
  write(tree, zonesFile, originalZones)
  await f.assertZero(
    'restoring worktree zones cannot hide widened staged eligibility',
    tree,
    1,
    'must match the inherited allowlist',
  )
  await f.git(tree, 'restore', '--staged', '--', zonesFile)
  // The zones exception above stays active: it never removes a carried App from the roster.
  mutateZones(tree, (policy) => {
    policy.protected_prefixes = policy.protected_prefixes.filter(
      (prefix) => prefix !== 'apps/example-api/',
    )
  })
  await f.assertZero(
    'exception cannot remove a carried Kit App from the roster',
    tree,
    1,
    'Product Kit Apps must match the inherited roster',
  )
  write(tree, zonesFile, originalZones)
  rmSync(join(tree, 'override-zones.json'))
  await f.git(tree, 'rm', '-q', '--cached', '--', OMISSION_FILE)
  await f.git(tree, 'commit', '-q', '-m', 'chore: keep the declaration out of HEAD')
  await f.assertZero(
    'an uncommitted declaration cannot authorize a committed deletion',
    tree,
    1,
    'HEAD, the index and the worktree must hold one declaration',
  )
  await f.git(tree, 'add', '--', OMISSION_FILE)
  await f.git(tree, 'commit', '-q', '-m', 'chore: commit the declaration again')
  await f.git(tree, 'update-index', '--assume-unchanged', '--', OMISSION_FILE)
  write(tree, OMISSION_FILE, '{ "version": 1, "apps": ["starter-web"] }\n')
  await f.assertZero(
    'an assume-unchanged declaration edit is still uncommitted',
    tree,
    1,
    'HEAD, the index and the worktree must hold one declaration',
  )
  // A local clean filter maps any worktree content back to the HEAD blob id: HEAD holds no
  // omission, while the worktree declares the committed deletion.
  await f.git(tree, 'update-index', '--no-assume-unchanged', '--', OMISSION_FILE)
  write(tree, OMISSION_FILE, '{"version":1,"apps":[]}\n')
  await f.commit(tree, 'chore: empty the committed declaration')
  await f.git(tree, 'config', 'filter.pin.clean', `git cat-file blob HEAD:${OMISSION_FILE}`)
  write(tree, '.git/info/attributes', `${OMISSION_FILE} filter=pin\n`)
  write(tree, OMISSION_FILE, '{"version":1,"apps":["starter-web"]}\n')
  await f.assertZero(
    'a clean filter cannot hide an uncommitted declaration',
    tree,
    1,
    'HEAD, the index and the worktree must hold one declaration',
  )
  // The committed bytes must pass the loader's strict parser: a filter that maps a valid worktree
  // file to a committed duplicate-key declaration naming the same Apps hides nothing.
  write(tree, '.git/info/attributes', '')
  write(tree, OMISSION_FILE, '{"version":2,"version":1,"apps":["starter-web"]}\n')
  await f.commit(tree, 'chore: commit a duplicate-key declaration')
  await f.git(
    tree,
    'config',
    'filter.pin.clean',
    `sed 's/{"version":1,/{"version":2,"version":1,/'`,
  )
  write(tree, '.git/info/attributes', `${OMISSION_FILE} filter=pin\n`)
  write(tree, OMISSION_FILE, '{"version":1,"apps":["starter-web"]}\n')
  await f.assertZero(
    'a clean filter cannot hide a committed declaration the loader refuses',
    tree,
    1,
    'HEAD, the index and the worktree must hold one declaration',
  )
  // HEAD's exact bytes go to the parser: a committed BOM is invalid JSON even when a filter maps
  // the BOM-free worktree file back to the HEAD blob.
  write(tree, '.git/info/attributes', '')
  write(tree, OMISSION_FILE, '\uFEFF{"version":1,"apps":["starter-web"]}\n')
  await f.commit(tree, 'chore: commit a declaration with a byte order mark')
  await f.git(tree, 'config', 'filter.pin.clean', `git cat-file blob HEAD:${OMISSION_FILE}`)
  write(tree, '.git/info/attributes', `${OMISSION_FILE} filter=pin\n`)
  write(tree, OMISSION_FILE, '{"version":1,"apps":["starter-web"]}\n')
  await f.assertZero(
    'a clean filter cannot hide a byte order mark in the committed declaration',
    tree,
    1,
    'HEAD, the index and the worktree must hold one declaration',
  )
  // A committed symbolic link whose target is the declaration text has the blob of the regular
  // worktree file; only its mode tells them apart.
  write(tree, '.git/info/attributes', '')
  const declaration = '{"version":1,"apps":["starter-web"]}'
  rmSync(join(tree, OMISSION_FILE))
  symlinkSync(declaration, join(tree, OMISSION_FILE))
  await f.commit(tree, 'chore: commit the declaration as a symbolic link')
  rmSync(join(tree, OMISSION_FILE))
  write(tree, OMISSION_FILE, declaration)
  await f.assertZero(
    'a committed symbolic link cannot stand in for the declaration',
    tree,
    1,
    'HEAD, the index and the worktree must hold one declaration',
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
  write(mirror, 'docs/product/acme-feedback-org.md', '# feedback org\n')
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

async function zeroEditRootPaths(
  f: Fixture,
  work: string,
  zero: (action: string, overrides?: NodeJS.ProcessEnv) => { code: number; stdout: string },
) {
  const anchor = join(work, 'logical')
  const intended = join(anchor, 'project')
  const alternate = join(work, 'physical/project')
  for (const tree of [intended, alternate]) {
    mkdirSync(tree, { recursive: true })
    await f.git(tree, 'init', '-q')
    await f.git(tree, 'remote', 'add', 'origin', `https://github.com/${kitIdentity}.git`)
    copy(tree, zonesFile)
    f.seedKitAppManifests(tree)
  }
  mkdirSync(join(work, 'physical/nested'))
  symlinkSync(join(work, 'physical/nested'), join(anchor, 'link'))
  symlinkSync('project', join(anchor, 'local-link'))
  write(alternate, 'config/stray.json', '{}')
  await f.git(alternate, 'add', '--', 'config/stray.json')
  write(intended, 'sentinel', '')
  write(alternate, 'sentinel', '')
  const paths = {
    ZERO_EDIT_ZONES_FILE: '',
    ZERO_EDIT_HARNESS_SENTINEL: 'sentinel',
    ZERO_EDIT_ROOT: `${anchor}/local-link/../project`,
    ZERO_TEST_ANCHOR: anchor,
  }
  const absolute = zero(':', paths)
  requireCase(
    absolute.code === 0 && absolute.stdout.includes('OK (kit mode'),
    'an absolute logical root must pass when Bash cd and Git reach the same tree',
    absolute.stdout,
  )
  const split = zero(':', { ...paths, ZERO_EDIT_ROOT: `${anchor}/link/../project` })
  requireCase(
    split.code === 1 && split.stdout.includes('ambiguous ZERO_EDIT_ROOT'),
    'a clean logical root must not hide a dirty physical Git tree',
    split.stdout,
  )
  for (const [action, relative] of [
    ['cd "$ZERO_TEST_ANCHOR"', 'project'],
    ['cd "$ZERO_TEST_ANCHOR/link"', '../project'],
  ]) {
    const result = zero(action, { ...paths, ZERO_EDIT_ROOT: relative })
    requireCase(
      result.code === 1 && result.stdout.includes('relative ZERO_EDIT_ROOT'),
      'relative root overrides remain unsupported after entering the logical directory',
      result.stdout,
    )
  }
  rmSync(join(intended, zonesFile))
  copy(join(intended, 'project'), zonesFile)
  const missingAbsolute = zero(':', paths)
  requireCase(
    missingAbsolute.code === 1 && missingAbsolute.stdout.includes(`missing ${zonesFile}`),
    'a convergent absolute logical root must still check zones in the entered directory',
    missingAbsolute.stdout,
  )
  const missingOverlap = zero('cd "$ZERO_TEST_ANCHOR"', { ...paths, ZERO_EDIT_ROOT: 'project' })
  requireCase(
    missingOverlap.code === 1 && missingOverlap.stdout.includes(`missing ${zonesFile}`),
    'a relative root must not be interpreted again in the entered directory',
    missingOverlap.stdout,
  )
  const missing = zero('cd "$ZERO_TEST_ANCHOR/link"', { ...paths, ZERO_EDIT_ROOT: '../project' })
  requireCase(
    missing.code === 1 && missing.stdout.includes(`missing ${zonesFile}`),
    'the relative root probe must see missing zones in the logical tree, not the physical alternate',
    missing.stdout,
  )
  copy(intended, zonesFile)
  console.log(
    'dogfood zero-edit root: ambiguous absolute and unsupported relative overrides → refused',
  )

  mkdirSync(join(intended, 'scripts'))
  symlinkSync(join(root, 'scripts/kit'), join(intended, 'scripts/kit'))
  const aliasedScript = {
    ...paths,
    ZERO_EDIT_ROOT: '',
    ZERO_TEST_SCRIPT: join(intended, 'scripts/kit/check-zero-edit-zones.ts'),
  }
  const invokeAlias = 'set -- "$1" "$2" "$3" "$4" "$ZERO_TEST_SCRIPT"'
  const mismatchedDefault = zero(invokeAlias, aliasedScript)
  requireCase(
    mismatchedDefault.code === 1 &&
      mismatchedDefault.stdout.includes('default root differs from the script entry root'),
    'an aliased script must not silently select a different default root',
    mismatchedDefault.stdout,
  )
  const explicit = zero(invokeAlias, { ...aliasedScript, ZERO_EDIT_ROOT: intended })
  requireCase(
    explicit.code === 0 && explicit.stdout.includes('OK (kit mode'),
    'an explicit root is independent of the script alias',
    explicit.stdout,
  )

  mkdirSync(join(intended, 'policy/nested'), { recursive: true })
  symlinkSync('policy/nested', join(intended, 'route'))
  write(intended, 'policy/zones.json', readFileSync(join(intended, zonesFile)))
  write(intended, 'zones.json', 'not-json')
  write(intended, 'policy/sentinel', '')
  rmSync(join(intended, 'sentinel'))
  const policyPaths = {
    ...paths,
    ZERO_EDIT_ROOT: intended,
    ZERO_EDIT_ZONES_FILE: 'route/../zones.json',
    ZERO_EDIT_HARNESS_SENTINEL: 'route/../sentinel',
  }
  const mismatchedZones = zero(':', policyPaths)
  requireCase(
    mismatchedZones.code === 1 && mismatchedZones.stdout.includes('ambiguous ZERO_EDIT_ZONES_FILE'),
    'clean literal zones must not replace a different, malformed lexical file',
    mismatchedZones.stdout,
  )
  rmSync(join(intended, 'zones.json'))
  const missingZones = zero(':', policyPaths)
  requireCase(
    missingZones.code === 1 && missingZones.stdout.includes('ambiguous ZERO_EDIT_ZONES_FILE'),
    'a missing lexical zones file must not be replaced by the literal file',
    missingZones.stdout,
  )
  symlinkSync('policy/zones.json', join(intended, 'zones.json'))
  const viaSymlink = zero(':', policyPaths)
  requireCase(
    viaSymlink.code === 0 && viaSymlink.stdout.includes('OK (kit mode'),
    'equivalent zones targets and a kernel-resolved sentinel must pass',
    viaSymlink.stdout,
  )
  console.log('dogfood zero-edit root: zones targets must agree; the sentinel stays literal')
}

async function zeroEditByteInputs(f: Fixture, work: string) {
  const tree = join(work, 'root-\uFFFD')
  mkdirSync(tree, { recursive: true })
  await f.git(tree, 'init', '-q')
  await f.git(tree, 'remote', 'add', 'origin', 'https://example.invalid/local')
  copy(tree, zonesFile)
  f.seedKitAppManifests(tree)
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
  await zeroEditRootPaths(f, work, zero)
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
  write(product, '.github/dependabot.yml', renderProductDependabot(['/apps/acme'], []))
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
  const realGit = run('sh', ['-ec', 'command -v git'], { cwd: product, env: f.env })
  requireCase(realGit.code === 0, 'find Git for the shebang fixture', realGit.stderr)
  const shim = join(tree, 'shim')
  const marker = join(tree, 'git-ran')
  write(tree, 'shim/git', '#!/bin/sh\n: > "$ZERO_TEST_GIT_MARKER"\nexec "$ZERO_TEST_GIT" "$@"\n')
  chmodSync(join(shim, 'git'), 0o755)
  const childEnv = {
    ...rendererEnv,
    ZERO_TEST_GIT: realGit.stdout.trim(),
    ZERO_TEST_GIT_MARKER: marker,
    ZERO_TEST_GIT_SHIM: shim,
  }
  const control = zero('export PATH="$ZERO_TEST_GIT_SHIM:$PATH"', childEnv)
  requireCase(
    control.code === 0 && existsSync(marker),
    'an ordinary PATH must let the Git shebang run, including during renderer validation',
    control.stdout,
  )
  rmSync(marker)
  const selected = zero(
    `mkdir -p "git-$bad"
cp "$ZERO_TEST_GIT_SHIM/git" "git-$bad/git"
export PATH="$PWD/git-$bad:$ZERO_TEST_GIT_SHIM:$PATH"`,
    childEnv,
  )
  requireCase(
    selected.code === 1 &&
      selected.stdout.includes('cannot launch git from a non-UTF-8 PATH element (1)') &&
      !existsSync(marker),
    'a selected raw Git must be refused with the precise lookup diagnostic before it runs',
    selected.stdout,
  )
  // Bash can pass raw PATH through unchanged; Bun must refuse it before the safe replacement's
  // shebang or another child lookup sees a lossy PATH, even when direct Git lookup skipped a miss.
  const rawPath = 'export PATH="$PWD/missing-$bad:$ZERO_TEST_GIT_SHIM:$PATH"'
  for (const args of [[], ['--product-dependabot-preflight']]) {
    const result = zero(rawPath, childEnv, args)
    requireCase(
      result.code === 1 && result.stdout.includes('non-UTF-8 path in PATH') && !existsSync(marker),
      'a raw miss must not leak inherited PATH to the selected Git child or renderer',
      result.stdout,
    )
  }
  console.log('dogfood zero-edit byte inputs: a raw PATH miss cannot reach child Git or renderer')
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
  const exceptions = 'config/product/zero-edit-exceptions.json'
  const damageReason = (policy: Buffer) => {
    const reasonByte = policy.indexOf('dogfood fixture reason')
    requireCase(reasonByte !== -1, 'find the historical exception reason')
    const malformed = Buffer.from(policy)
    malformed[reasonByte] = 0xff
    write(tree, exceptions, malformed)
  }
  const repaired = readFileSync(join(tree, exceptions))
  damageReason(repaired)
  await f.assertZero('invalid UTF-8 in the current policy → refused', tree, 1, 'non-UTF-8')
  await f.commit(tree, 'chore: record invalid historical exception bytes')
  write(tree, exceptions, repaired)
  await f.commit(tree, 'chore: repair exception file without extending its expiry')
  await f.assertZero(
    'repaired exception history keeps its grandfathered grant → accepted',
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

  writeExceptions(tree, ['package.json', d30], ['README.md', '2099-12-31'])
  const fakeGrant = readFileSync(join(tree, exceptions))
  damageReason(fakeGrant)
  await f.commit(
    tree,
    'chore: record unreadable exception before the cap',
    '2026-01-01T12:00:00+00:00',
  )
  write(tree, exceptions, fakeGrant)
  await f.commit(tree, 'chore: record the first valid extension after the cap')
  await f.assertZero(
    'an unreadable historical extension cannot provide a grandfathered grant → refused',
    tree,
    1,
    'OVER CAP README.md',
  )
}
