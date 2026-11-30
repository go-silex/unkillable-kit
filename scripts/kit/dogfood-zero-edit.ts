#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import {
  Fixture,
  file,
  mirrorIdentity,
  productIdentity,
  requireCase,
  root,
  write,
  writeInheritance,
} from './lib/dogfood-fixture'
import {
  baseLineage,
  exceptionExpiry,
  inventoryCases,
  nonAsciiCases,
  stackCases,
} from './lib/dogfood-policy-cases'
import { publicationContinuity } from './lib/dogfood-publication-cases'
import { command, ExitStatus, lifecycleMain, pathText } from './lib/extract-process'
import { logicalCwd } from './lib/physical-path'
import { tempDir } from './lib/self-test'

function resolveProductPath(candidate: string): string {
  return isAbsolute(candidate) ? resolve(candidate) : resolve(logicalCwd(), candidate)
}

const inheritance = 'config/product/inheritance.json'

async function chain(f: Fixture, source: string, work: string, label: string) {
  const kit = join(work, 'kit')
  const mirror = join(work, 'mirror')
  const product = join(work, 'product')
  console.log(
    `== dogfood chain (${label}): source=${await f.git(source, 'rev-parse', '--short', 'HEAD')} ==`,
  )
  const wantHead = await f.git(source, 'rev-parse', 'HEAD')
  mkdirSync(kit, { recursive: true })
  await f.git(kit, 'init', '-q')
  await f.git(kit, 'remote', 'add', 'kit-seed', `file://${source}`)
  await f.git(kit, 'fetch', '-q', 'kit-seed', 'HEAD')
  await f.git(kit, 'checkout', '-q', '-B', 'main', 'FETCH_HEAD')
  const kitTip = await f.git(kit, 'rev-parse', 'HEAD')
  requireCase(kitTip === wantHead, `kit seed HEAD mismatch (want ${wantHead}, got ${kitTip})`)

  await f.git('.', 'clone', `file://${kit}`, mirror)
  await f.git(mirror, 'remote', 'set-url', 'origin', `https://github.com/${mirrorIdentity}.git`)
  write(mirror, 'config/product/mirror-stamp.json', '{"version":1,"chain":"mirror"}\n')
  appendFileSync(join(mirror, 'README.md'), '\n<!-- dogfood mirror inherit -->\n')
  await f.git(mirror, 'add', 'config/product/mirror-stamp.json', 'README.md')
  await f.git(mirror, 'commit', '-q', '-m', 'chore: mirror stamp for dogfood chain')
  const mirrorTip = await f.git(mirror, 'rev-parse', 'HEAD')

  await f.git('.', 'clone', `file://${mirror}`, product)
  await f.git(product, 'remote', 'rename', 'origin', 'kit-origin')
  await f.git(product, 'remote', 'add', 'origin', `https://github.com/${productIdentity}.git`)
  await f.git(product, 'remote', 'add', 'upstream', `file://${mirror}`)
  await f.git(product, 'remote', 'set-url', '--push', 'upstream', 'no_push')
  writeInheritance(product, mirrorTip)
  await f.git(product, 'add', inheritance)
  await f.git(product, 'commit', '-q', '-m', 'chore: pin inheritance to mirror tip')
  const productTip = await f.git(product, 'rev-parse', 'HEAD')
  requireCase(
    new Set([kitTip, mirrorTip, productTip]).size === 3,
    `expected three distinct commit SHAs (kit=${kitTip.slice(0, 12)} mirror=${mirrorTip.slice(0, 12)} product=${productTip.slice(0, 12)})`,
  )
  await f.git(product, 'update-ref', 'refs/remotes/upstream/main', kitTip)
  const staleRef = await f.git(product, 'rev-parse', 'refs/remotes/upstream/main')
  requireCase(
    staleRef !== mirrorTip,
    'stale upstream/main ref must differ from inheritance upstreamCommit',
  )
  await f.assertNoPush(product)
  requireCase(!file(join(mirror, inheritance)), 'mirror must not carry product inheritance marker')
  await f.gates(mirror, mirrorIdentity)
  await f.gates(product, productIdentity)
  const staleHits = await f.git(
    product,
    'diff',
    '--name-only',
    staleRef,
    'HEAD',
    '--',
    'README.md',
    'package.json',
  )
  requireCase(
    staleHits,
    'expected stale upstream/main to differ from inheritance base on protected paths (Roxabi/roxabi-boilerplate-cf#103 fixture)',
  )
  console.log(
    `dogfood Roxabi/roxabi-boilerplate-cf#103 (${label}): stale upstream/main would flag: ${staleHits.replaceAll('\n', ' ')} `,
  )

  requireCase(
    await f.git(product, 'ls-files', '--', 'docs/agents/issue-tracker.md'),
    'product fixture must track the inherited docs/agents/issue-tracker.md',
  )
  appendFileSync(join(product, 'package.json'), '/* dogfood dual-edit probe */\n')
  const dual = await f.zero(product, productIdentity)
  requireCase(dual.code !== 0, 'expected zero-edit to fail after package.json dual-edit', dual.out)
  requireCase(
    dual.out.includes(`mode=product identity=${productIdentity}`),
    'negative zero-edit must run in product mode with fixture identity (got contamination from outer GITHUB_REPOSITORY?)',
    dual.out,
  )
  requireCase(
    !dual.out.includes('inheritance marker present on kit-allowlisted origin'),
    'negative test failed for identity contamination, not dual-edit',
    dual.out,
  )
  requireCase(
    dual.out.includes('FORBIDDEN package.json'),
    'negative test must fail specifically on FORBIDDEN package.json',
    dual.out,
  )

  appendFileSync(
    join(product, 'docs/agents/issue-tracker.md'),
    '<!-- dogfood dual-edit probe -->\n',
  )
  const docs = await f.zero(product, productIdentity)
  requireCase(
    docs.code !== 0 && docs.out.includes('FORBIDDEN docs/agents/issue-tracker.md'),
    'a product edit of docs/agents/issue-tracker.md must be FORBIDDEN',
    docs.out,
  )
  write(product, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n  - '!apps/dogfood-hidden'\n")
  const pnpm = await f.zero(product, productIdentity)
  requireCase(
    pnpm.code !== 0 && pnpm.out.includes('FORBIDDEN pnpm-workspace.yaml'),
    'a product root pnpm-workspace.yaml must be FORBIDDEN',
    pnpm.out,
  )
  const deny = await command(
    'bun',
    [
      '--no-env-file',
      `--config=${root}/config/kit/bunfig.gates.toml`,
      '--no-install',
      join(root, 'scripts/kit/deny-upstream-push.ts'),
      'upstream',
      `file://${mirror}`,
    ],
    { cwd: product, env: f.env },
  )
  requireCase(
    deny.code === 1,
    `deny-upstream must block product push to remote name upstream (exit 1, got ${deny.code})`,
  )
}

async function selfSim(f: Fixture, tmp: string) {
  let source = root
  const inherited = join(root, inheritance)
  const head = file(inherited)
    ? String(JSON.parse(readFileSync(inherited, 'utf8')).upstreamCommit || '').trim()
    : await f.git(root, 'rev-parse', 'HEAD')
  const { bytes } = await f.gitResult(root, ['branch', '--show-current'])
  let branch = bytes.toString().replace(/\n+$/, '')
  if (file(inherited)) {
    requireCase(
      /^[0-9a-fA-F]{40}$/.test(head) &&
        (await f.gitResult(root, ['rev-parse', '--verify', `${head}^{commit}`], true)).code === 0,
      'product inheritance marker does not reference a local commit',
    )
    source = join(tmp, 'parent-src')
    await f.git('.', 'clone', '--no-checkout', `file://${root}`, source)
    await f.git(source, 'checkout', '-q', '--detach', head)
    branch = 'inherited-parent'
  }
  console.log(
    `== dogfood: self-sim in ${tmp} (source_head=${head.slice(0, 12)} branch=${branch || 'detached'}) ==`,
  )
  await inventoryCases(f, tmp)
  await stackCases(f, tmp)
  await baseLineage(f, join(tmp, 'base-lineage'))
  await nonAsciiCases(f, join(tmp, 'nonascii-paths'))
  await exceptionExpiry(f, join(tmp, 'exception-expiry'))
  await publicationContinuity(f, join(tmp, 'publication'))
  await chain(f, source, join(tmp, 'primary'), 'primary')

  console.log('== dogfood: detached-HEAD source probe ==')
  const detached = join(tmp, 'detached-src')
  await f.git('.', 'clone', '--no-checkout', `file://${source}`, detached)
  await f.git(detached, 'checkout', '-q', '--detach', head)
  requireCase(
    !(await f.git(detached, 'branch', '--show-current')),
    'detached-src fixture is not detached',
  )
  await chain(f, detached, join(tmp, 'detached'), 'detached')
  console.log(
    'dogfood self-sim: OK (HEAD seed + kit→mirror→product + Roxabi/roxabi-boilerplate-cf#103 + dual-edit fail + protected non-ASCII Git path listings + product pnpm-workspace.yaml FORBIDDEN + no_push + deny-upstream + detached source + workflow inventory + docs inventory + stack ownership + stack contract + marker lineage (launders refused, re-inherit + mirror chain accepted) + exception expiry cap + publication continuity (independent public root, direct + mediated transition, ordinary upgrade, product root notice preserved, unmerged pin refused))',
  )
}

function usage(suffix: string): never {
  console.error(`Usage: ${process.argv[1]} ${suffix}`)
  throw new ExitStatus(2)
}

const args = process.argv.slice(2)
const input = args[0]
const tmp = input === '--self-sim' ? tempDir('kit-dogfood-') : undefined
await lifecycleMain(
  async () => {
    if (tmp !== undefined) {
      // Older Kit versions' fixture helper changes process.env on import; keep it off the live path.
      const { hermeticGitEnv } = await import('./lib/hermetic-git')
      await selfSim(new Fixture(hermeticGitEnv()), tmp)
      return
    }
    const generated = input === '--generated-product'
    if (generated && args.length !== 2) usage('--generated-product /path/to/product-repo')
    const candidate = generated ? args[1] : input
    // Bun exposes argv as Unicode. Refuse an invalid byte sequence before it can alias a path.
    if (candidate !== undefined && process.platform === 'linux') {
      const raw = readFileSync('/proc/self/cmdline').toString('latin1').split('\0').slice(0, -1)
      const value = raw.at((generated ? 1 : 0) - args.length)
      if (value !== undefined) pathText(Buffer.from(value, 'latin1'))
    }
    if (generated)
      requireCase(
        file(join(candidate ?? '', inheritance)),
        'generated Product lacks inheritance marker',
      )
    if (
      !(candidate && statSync(join(candidate, '.git'), { throwIfNoEntry: false })?.isDirectory())
    ) {
      usage('/path/to/product-repo | --generated-product /path/to/product-repo | --self-sim')
    }
    const product = resolveProductPath(candidate)
    const env = { ...process.env }
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[key]
    const f = new Fixture(env, product)
    console.log(`== dogfood product: ${product} ==`)
    requireCase(
      (await f.gitResult(product, ['remote', 'get-url', 'upstream'], true)).code === 0,
      "missing remote 'upstream' (add kit as upstream)",
    )
    await f.assertNoPush(product)
    await f.gates(product)
    console.log('dogfood product: OK')
  },
  () => {
    if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true })
  },
)
