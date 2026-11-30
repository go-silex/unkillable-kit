import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  dayIn,
  Fixture,
  file,
  kitIdentity,
  mirrorIdentity,
  productIdentity,
  requireCase,
  stack,
  worktree,
  write,
  writeExceptions,
  writeInheritance,
  zonesFile,
} from './dogfood-fixture'
import { command } from './extract-process'

const marker = 'config/product/inheritance.json'
const publicIdentity = 'go-silex/unkillable-kit'
const origin = (identity: string) => `https://github.com/${identity}.git`
const publicFiles = [
  'package.json',
  'packages/continuity/note.txt',
  'config/kit/kit-schema-modules.json',
]
const sqlInit = 'apps/acme-api/migrations/0001_kit_init.sql'
const sqlDomain = 'apps/acme-api/migrations/0009_acme_domain.sql'
const manifest = 'apps/acme-api/kit-schema-manifest.json'

function check(condition: unknown, label: string): asserts condition {
  requireCase(condition, `publication continuity: ${label}`)
}

class Publication {
  constructor(readonly f: Fixture) {}

  async classify(tree: string, mode: string, id: string) {
    const expected = `mode=${mode} identity=${id}`
    const result = await this.f.bun('resolve-tree-identity.ts', { ROOT: tree }, 'capture')
    check(
      result.code === 0 && result.out === expected,
      `${tree} classify want ${expected}, got ${result.out}`,
    )
  }

  async zero(tree: string, want: number, ...needles: string[]) {
    const { code, out } = await this.f.zero(tree, undefined, true, true)
    check((code === 0) === (want === 0), `zero-edit ${tree} want rc=${want} got ${code}: ${out}`)
    for (const needle of needles)
      check(out.includes(needle), `zero-edit ${tree} missing '${needle}': ${out}`)
  }

  async stack(tree: string) {
    const { code, out } = await this.f.bun('check-stack-contract.ts', { STACK_CONTRACT_ROOT: tree })
    check(
      code === 0 && out.includes('check-stack-contract: OK (product)'),
      `stack-contract ${tree}: ${out}`,
    )
  }

  async merge(tree: string, ...args: string[]) {
    const { code, bytes } = await command(
      'git',
      [
        '-C',
        tree,
        '-c',
        'user.email=dogfood@example.com',
        '-c',
        'user.name=dogfood',
        'merge',
        ...args,
      ],
      { env: this.f.env, output: 'merge' },
    )
    const out = bytes.toString()
    check(
      code <= 1 && !out.includes('refusing to merge unrelated histories'),
      `merge (${args.join(' ')}) rc=${code}: ${out.trimEnd()}`,
    )
  }

  async init(tree: string, identity: string, pkg: string, readme: string, catalog: string) {
    mkdirSync(tree, { recursive: true })
    await this.f.git(tree, 'init', '-q', '-b', 'main')
    await this.f.git(tree, 'config', 'core.autocrlf', 'false')
    await this.f.git(tree, 'remote', 'add', 'origin', origin(identity))
    this.f.seedPolicy(tree)
    write(tree, 'package.json', `${pkg}\n`)
    write(tree, 'README.md', `${readme}\n`)
    for (const path of publicFiles.slice(1)) write(tree, path, `${catalog}\n`)
  }

  async resolveKit(tree: string, sha: string, exception: string) {
    const f = this.f
    const zones = JSON.parse(await f.git(tree, 'show', `${sha}:${zonesFile}`)) as {
      protected_prefixes: string[]
      protected_files: string[]
    }
    const exact = new Set(zones.protected_files)
    const ours = new Set(await f.paths(tree, 'ls-tree', '-r', '-z', '--name-only', 'HEAD'))
    const theirs = new Set(await f.paths(tree, 'ls-tree', '-r', '-z', '--name-only', sha))
    for (const path of new Set([...ours, ...theirs])) {
      if (
        path === exception ||
        !(
          exact.has(path) ||
          zones.protected_prefixes.some(
            (pref) => path === pref.replace(/\/$/, '') || path.startsWith(pref),
          )
        )
      )
        continue
      if (theirs.has(path)) await f.git(tree, 'checkout', '-q', sha, '--', path)
      else if (ours.has(path)) await f.git(tree, 'rm', '-q', '-f', '--', path)
    }
    await f.git(tree, 'checkout', '-q', 'HEAD', '--', exception)
    await f.git(tree, 'add', '--', exception)
    // Do this before --ours, including when the merge was clean.
    if ((await f.gitResult(tree, ['cat-file', '-e', 'HEAD:LICENSE'])).code === 0)
      await f.git(tree, 'checkout', '-q', 'HEAD', '--', 'LICENSE')
    else await f.git(tree, 'rm', '-q', '-f', '--ignore-unmatch', '--', 'LICENSE')
    check(
      (await f.gitResult(tree, ['diff', '--quiet', 'HEAD', '--', 'LICENSE'])).code === 0,
      'root notice was not restored to pre-merge HEAD',
    )
    for (const path of await f.paths(tree, 'diff', '-z', '--name-only', '--diff-filter=U')) {
      await f.git(tree, 'checkout', '-q', '--ours', '--', path)
      await f.git(tree, 'add', '--', path)
    }
    check(
      !(await f.git(tree, 'diff', '--name-only', '--diff-filter=U')),
      `unresolved conflicts in ${tree}`,
    )
  }

  async assertPublicKit(tree: string, publicTree: string, pin: string, label: string) {
    for (const path of publicFiles) {
      const inherited = await this.f.gitBytes(publicTree, 'show', `${pin}:${path}`)
      check(
        readFileSync(join(tree, path)).equals(inherited),
        `${label} ${path} is not public ${pin.slice(0, 12)}`,
      )
    }
  }

  markerIntro(tree: string) {
    return this.f.git(
      tree,
      'log',
      '--first-parent',
      '--no-renames',
      '--diff-filter=A',
      '--format=%H',
      '--',
      marker,
    )
  }

  async finishMerge(tree: string, sha: string, message: string, parent: string) {
    writeInheritance(tree, sha)
    await this.f.git(tree, 'add', '--', marker)
    await this.f.git(tree, 'commit', '-q', '-m', message)
    check(
      (await this.f.git(tree, 'rev-parse', 'HEAD^1')) === parent,
      `${message} first parent is not ${parent.slice(0, 12)}`,
    )
    check(
      (await this.f.git(tree, 'rev-parse', 'HEAD^2')) === sha,
      `${message} second parent is not ${sha.slice(0, 12)}`,
    )
  }

  async transition(
    tree: string,
    label: string,
    identity: string,
    publicTree: string,
    p0: string,
    p1: string,
  ) {
    const f = this.f
    const old = await f.git(tree, 'rev-parse', 'HEAD')
    const intro = await this.markerIntro(tree)
    check(/^[0-9a-f]{40}$/.test(intro), `${label} expected one marker introduction, got ${intro}`)
    await this.classify(tree, 'product', identity)
    await this.zero(tree, 0, `mode=product identity=${identity}`, 'OK  README.md')
    if ((await f.gitResult(tree, ['remote', 'get-url', 'upstream'], true)).code === 0)
      await f.git(tree, 'remote', 'set-url', 'upstream', origin(publicIdentity))
    else await f.git(tree, 'remote', 'add', 'upstream', origin(publicIdentity))
    await f.git(tree, 'remote', 'set-url', '--push', 'upstream', 'no_push')
    const upstream = (await f.git(tree, 'remote', 'get-url', 'upstream'))
      .replace(/\.git$/, '')
      .replace(/^https:\/\/github\.com\//, '')
    const zones = JSON.parse(readFileSync(join(tree, zonesFile), 'utf8'))
    check(
      upstream === publicIdentity && zones.kit_origin_allowlist?.includes(upstream),
      `${label} upstream identity not allowlisted`,
    )
    await f.git(
      tree,
      'fetch',
      '-q',
      `file://${publicTree}`,
      '+refs/heads/*:refs/remotes/upstream/*',
    )
    check(
      (await f.gitResult(tree, ['merge-base', '--is-ancestor', p0, 'HEAD'], true)).code !== 0,
      `${label} histories already related to public P0`,
    )
    await this.merge(tree, '--allow-unrelated-histories', '--no-ff', '--no-commit', p0)
    await this.resolveKit(tree, p0, 'README.md')
    await this.finishMerge(tree, p0, `chore: transition ${label} to independent public parent`, old)
    check((await f.git(tree, 'rev-parse', 'HEAD^1')) === old, `${label} dropped old consumer tip`)
    await this.classify(tree, 'product', identity)
    await this.zero(
      tree,
      0,
      `mode=product identity=${identity}`,
      `OK (product mode, base=${p0}`,
      'diverged_covered=1',
      'OK  README.md',
    )
    await this.stack(tree)
    assertPreserved(tree, `${label} P0`)
    await this.assertPublicKit(tree, publicTree, p0, `${label} P0`)
    check((await this.markerIntro(tree)) === intro, `${label} marker introduction rewritten`)
    check(
      !(await f.git(tree, 'diff', '--name-status', '--diff-filter=A', old, 'HEAD', '--', marker)),
      `${label} merge re-added the marker`,
    )
    check(
      !(await f.git(
        tree,
        'log',
        '--first-parent',
        '--no-renames',
        '--diff-filter=D',
        '--format=%H',
        '--',
        marker,
      )),
      `${label} marker deleted`,
    )
    console.log(`dogfood publication continuity: ${label} unrelated transition → gates`)
    writeInheritance(tree, p1)
    await this.zero(tree, 1, 'is not an ancestor of HEAD')
    await f.git(tree, 'checkout', '-q', '--', marker)
    check(
      !(await f.git(tree, 'status', '--porcelain')),
      `${label} negative pin left the tree dirty`,
    )
    console.log(`dogfood publication continuity: ${label} fetched-unmerged pin → refused`)
    const transition = await f.git(tree, 'rev-parse', 'HEAD')
    await this.merge(tree, '--no-ff', '--no-commit', p1)
    await this.resolveKit(tree, p1, 'README.md')
    await this.finishMerge(tree, p1, `chore: inherit ${label} public upgrade`, transition)
    await this.classify(tree, 'product', identity)
    await this.zero(
      tree,
      0,
      `mode=product identity=${identity}`,
      `OK (product mode, base=${p1}`,
      'diverged_covered=1',
      'OK  README.md',
    )
    await this.stack(tree)
    assertPreserved(tree, `${label} P1`)
    await this.assertPublicKit(tree, publicTree, p1, `${label} P1`)
    check((await this.markerIntro(tree)) === intro, `${label} upgrade rewrote marker introduction`)
    check(
      !(await f.git(
        tree,
        'diff',
        '--name-status',
        '--diff-filter=A',
        transition,
        'HEAD',
        '--',
        marker,
      )),
      `${label} upgrade re-added the marker`,
    )
    check(
      (await f.gitResult(tree, ['merge-base', '--is-ancestor', old, 'HEAD'])).code === 0,
      `${label} old tip is not an ancestor after upgrade`,
    )
    check(
      (await f.gitResult(tree, ['merge-base', '--is-ancestor', p0, 'HEAD'])).code === 0,
      `${label} public P0 is not an ancestor after upgrade`,
    )
    check(
      (await f.git(tree, 'remote', 'get-url', 'origin')) === origin(identity),
      `${label} origin changed`,
    )
    await f.assertNoPush(tree)
    console.log(`dogfood publication continuity: ${label} ordinary upgrade → gates`)
  }
}

const snapshots = [
  ['README.md', 'README.md', 'README patch'],
  ['.dev/stack.yml', 'stack.yml', 'stack overrides'],
  ['config/product/zero-edit-exceptions.json', 'exceptions.json', 'exception'],
  ['apps/acme-web/index.ts', 'app.ts', 'product app'],
  ['config/product/acme.json', 'acme.json', 'product file'],
  [sqlInit, '0001_kit_init.sql', 'applied kit SQL bytes'],
  [sqlDomain, '0009_acme_domain.sql', 'domain SQL bytes'],
  [manifest, 'manifest.json', 'schema manifest'],
]

function snapshot(tree: string) {
  mkdirSync(`${tree}.snap`)
  for (const [source, dest] of snapshots)
    copyFileSync(join(tree, source), join(`${tree}.snap`, dest))
  if (existsSync(join(tree, 'LICENSE')))
    copyFileSync(join(tree, 'LICENSE'), join(`${tree}.snap`, 'LICENSE'))
}

function assertPreserved(tree: string, label: string) {
  const snap = `${tree}.snap`
  for (const [source, dest, what] of snapshots) {
    check(
      existsSync(join(tree, source)) &&
        readFileSync(join(tree, source)).equals(readFileSync(join(snap, dest))),
      `${label} ${what} lost`,
    )
  }
  const notice = join(tree, 'LICENSE')
  if (existsSync(join(snap, 'LICENSE'))) {
    check(
      existsSync(notice) && readFileSync(notice).equals(readFileSync(join(snap, 'LICENSE'))),
      `${label} root notice lost`,
    )
  } else check(!existsSync(notice), `${label} root notice added`)
  check(file(join(tree, sqlInit)), `${label} kit SQL filename renamed`)
  check(file(join(tree, sqlDomain)), `${label} domain SQL filename renamed`)
  const sha = createHash('sha256')
    .update(readFileSync(join(snap, '0001_kit_init.sql')))
    .digest('hex')
  const { modules } = JSON.parse(readFileSync(join(tree, manifest), 'utf8'))
  check(
    modules?.init?.productFile === 'migrations/0001_kit_init.sql' && modules.init.kitSha256 === sha,
    `${label} manifest identity drifted`,
  )
  check(!existsSync(join(tree, '.nvmrc')), `${label} retired .nvmrc kept`)
  check(!existsSync(join(tree, 'packages/retired/retired.txt')), `${label} retired kit path kept`)
}

async function plantProduct(
  f: Fixture,
  tree: string,
  pin: string,
  label: string,
  stackFile: string,
  expiry: string,
  notice?: Buffer | false,
) {
  let text = readFileSync(stackFile, 'utf8')
  for (const [from, to] of [
    ['name: cf-chemin-a', 'name: acme'],
    ['component: unkillable-kit', 'component: acme'],
    ['path: apps/example-api', 'path: apps/acme-api'],
    ['path: apps/example-web', 'path: apps/acme-web'],
    ['copy: []', 'copy:\n    - apps/acme-api/.dev.vars'],
  ]) {
    check(text.includes(from), `public stack missing replacement source ${from}`)
    text = text.replace(from, to)
  }
  write(tree, '.dev/stack.yml', text)
  write(tree, 'README.md', '# acme exception patch\n')
  if (notice === false) rmSync(join(tree, 'LICENSE'), { force: true })
  else write(tree, 'LICENSE', notice ?? 'Acme root notice\nOwned by the product repository.\n')
  write(tree, 'apps/acme-web/index.ts', 'export const product = "acme"\n')
  write(tree, 'config/product/acme.json', '{"product":"acme"}\n')
  write(tree, sqlInit, '-- applied kit init\nCREATE TABLE kit_init (id TEXT PRIMARY KEY);\n')
  write(tree, sqlDomain, '-- product domain\nCREATE TABLE acme_domain (id TEXT PRIMARY KEY);\n')
  const sha = createHash('sha256')
    .update(readFileSync(join(tree, sqlInit)))
    .digest('hex')
  write(
    tree,
    manifest,
    `${JSON.stringify({ version: 1, sets: ['core'], modules: { init: { kitSha256: sha, productFile: 'migrations/0001_kit_init.sql' } } }, null, 2)}\n`,
  )
  writeExceptions(tree, ['README.md', expiry])
  writeInheritance(tree, pin)
  await f.commit(tree, `chore: ${label} product payload`)
}

export async function publicationContinuity(base: Fixture, work: string) {
  const env = { ...base.env }
  for (const key of [
    'GITHUB_REPOSITORY',
    'ZERO_EDIT_MODE',
    'ZERO_EDIT_HARNESS_SENTINEL',
    'EXTRACT_MODE',
    'EXTRACT_HARNESS_SENTINEL',
    'ZERO_EDIT_BASE_REF',
  ])
    delete env[key]
  const f = new Fixture(env)
  const publication = new Publication(f)
  const expiry = dayIn(60)
  const publicTree = join(work, 'public')
  await publication.init(
    publicTree,
    publicIdentity,
    '{ "name": "kit" }',
    '# public kit',
    '{"id":"init","kitSha256":"public-catalog"}',
  )
  write(
    publicTree,
    '.dev/stack.yml',
    `${stack}backend:\n  path: apps/example-api\nfrontend:\n  path: apps/example-web\n${worktree}`,
  )
  write(publicTree, 'LICENSE', 'Public root notice\nrevision 0\n')
  await f.commit(publicTree, 'chore: independent public root')
  const p0 = await f.git(publicTree, 'rev-parse', 'HEAD')
  await f.git(publicTree, 'branch', 'publish-p0')
  write(publicTree, 'package.json', '{ "name": "kit", "rev": 2 }\n')
  write(publicTree, 'LICENSE', 'Public root notice\nrevision 1\n')
  await f.commit(publicTree, 'chore: public protected-file upgrade')
  const p1 = await f.git(publicTree, 'rev-parse', 'HEAD')
  const names = (await f.paths(publicTree, 'diff', '-z', '--name-only', p0, p1)).sort().join(' ')
  check(
    names === 'LICENSE package.json',
    `P1 must change the root notice and package.json only, got ${names}`,
  )
  check(!existsSync(join(publicTree, marker)), 'public root carries a product marker')
  await publication.classify(publicTree, 'kit', publicIdentity)
  await publication.zero(publicTree, 0, `mode=kit identity=${publicIdentity}`, 'OK (kit mode')

  const privateTree = join(work, 'private')
  await publication.init(
    privateTree,
    kitIdentity,
    '{ "name": "private-kit" }',
    '# private kit',
    '{"id":"init","kitSha256":"private-catalog"}',
  )
  write(privateTree, '.dev/stack.yml', 'name: private-kit\n')
  write(privateTree, '.nvmrc', '1\n')
  write(privateTree, 'packages/retired/retired.txt', 'retired\n')
  await f.commit(privateTree, 'chore: legacy private root')
  const privateTip = await f.git(privateTree, 'rev-parse', 'HEAD')
  await publication.classify(privateTree, 'kit', kitIdentity)
  check(!existsSync(join(privateTree, marker)), 'private root carries a product marker')
  const mirror = join(work, 'mirror')
  await f.git('.', 'clone', '-q', '-c', 'core.autocrlf=false', `file://${privateTree}`, mirror)
  await f.git(mirror, 'remote', 'set-url', 'origin', origin(mirrorIdentity))
  write(mirror, 'config/product/mirror-stamp.json', '{"chain":"mirror"}\n')
  await f.commit(mirror, 'chore: marker-free mirror stamp')
  const mirrorTip = await f.git(mirror, 'rev-parse', 'HEAD')
  check(!existsSync(join(mirror, marker)), 'mirror carries a product marker')
  await publication.classify(mirror, 'kit', mirrorIdentity)
  await publication.zero(mirror, 0, `mode=kit identity=${mirrorIdentity}`, 'OK (kit mode')

  const notice0 = await f.gitBytes(publicTree, 'show', `${p0}:LICENSE`)
  const notice1 = await f.gitBytes(publicTree, 'show', `${p1}:LICENSE`)
  check(!notice0.equals(notice1), 'public root notice did not change')
  const journeys = [
    { label: 'direct', id: productIdentity, source: privateTree, pin: privateTip },
    {
      label: 'mediated',
      id: 'example/acme-mediated',
      source: mirror,
      pin: mirrorTip,
      notice: notice0,
    },
    {
      label: 'absent',
      id: 'example/acme-absent',
      source: privateTree,
      pin: privateTip,
      notice: false as const,
    },
  ]
  for (const journey of journeys) {
    const tree = join(work, journey.label)
    await f.git('.', 'clone', '-q', '-c', 'core.autocrlf=false', `file://${journey.source}`, tree)
    await f.git(tree, 'remote', 'set-url', 'origin', origin(journey.id))
    await plantProduct(
      f,
      tree,
      journey.pin,
      journey.label,
      join(publicTree, '.dev/stack.yml'),
      expiry,
      journey.notice,
    )
    snapshot(tree)
    if (journey.notice === false) {
      check(!existsSync(join(tree, 'LICENSE')), 'absence journey planted a root notice')
      check(!existsSync(join(`${tree}.snap`, 'LICENSE')), 'absence snapshot recorded a root notice')
    } else {
      const current = readFileSync(join(tree, 'LICENSE'))
      check(
        current.equals(notice0) === (journey.label === 'mediated'),
        journey.label === 'mediated'
          ? 'mediated notice must match public P0'
          : 'direct notice matches public P0',
      )
      check(!current.equals(notice1), `${journey.label} notice matches public P1`)
    }
  }
  check(
    (await f.gitResult(join(work, 'direct'), ['cat-file', '-e', `${mirrorTip}^{commit}`], true))
      .code !== 0,
    'direct consumer must not contain the mirror tip',
  )
  check(
    (await f.gitResult(join(work, 'mediated'), ['merge-base', '--is-ancestor', mirrorTip, 'HEAD']))
      .code === 0,
    'mediated consumer must descend from the mirror',
  )
  for (const { label, id } of journeys)
    await publication.transition(join(work, label), label, id, publicTree, p0, p1)
  check(
    (await f.git(publicTree, 'rev-parse', 'HEAD')) === p1,
    'public root moved during consumer transition',
  )
  check(
    (await f.git(mirror, 'rev-parse', 'HEAD')) === mirrorTip,
    'mirror was used as a history bridge',
  )
  check(!existsSync(join(publicTree, marker)), 'public root gained a product marker')
  check(!existsSync(join(mirror, marker)), 'mirror gained a product marker')
  const consumerTips = [privateTip, mirrorTip]
  for (const { label } of journeys)
    consumerTips.push(await f.git(join(work, label), 'rev-parse', 'HEAD'))
  for (const sha of consumerTips) {
    check(
      (await f.gitResult(publicTree, ['cat-file', '-e', `${sha}^{commit}`], true)).code !== 0,
      `public root contains legacy commit ${sha.slice(0, 12)}`,
    )
  }
  console.log('dogfood publication continuity: public root stayed independent and marker-free')
}
