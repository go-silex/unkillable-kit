// Test checks for Product projection. Production calls stageProductProjection directly.
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { readUtf8 } from './create-product-process'
import { kitOnly, stageProductProjection } from './kit-only'
import { run } from './self-test'

export type ProductGit = (cwd: string, ...args: string[]) => Promise<string>

const zonesFile = 'config/kit/zero-edit-zones.json'
const maskedFile = 'scripts/kit/kept.ts'
const omittedFile = 'scripts/kit/e2e-ci.ts'
const policyZones = `{
  "kit_only": {
    "files": ["${omittedFile}"],
    "scripts": ["test:e2e-ci-runner"]
  }
}
`
const manifest = `${JSON.stringify(
  {
    name: 'synthetic',
    scripts: { 'test:e2e-ci-runner': 'echo kit', 'validate:full': 'echo full' },
  },
  null,
  2,
)}\n`

export async function assertProjectedProduct(
  tree: string,
  label: string,
  flags: string[],
  pin: string,
  git: ProductGit,
): Promise<void> {
  assert.ok(
    statSync(join(tree, 'apps/sample-api/package.json'), { throwIfNoEntry: false })?.isFile(),
    `${label} missing API`,
  )
  assert.ok(
    !existsSync(join(tree, 'apps/sample-api/src/test/d1-budgets')),
    `${label} copied Kit-only D1 route budgets`,
  )
  for (const kind of ['web', 'mcp']) {
    const app = join(tree, `apps/sample-${kind}`)
    if (flags.some((flag) => flag.startsWith(`--${kind}`)))
      assert.ok(
        statSync(join(app, 'package.json'), { throwIfNoEntry: false })?.isFile(),
        `${label} missing ${kind}`,
      )
    else assert.ok(!existsSync(app), `${label} unexpected ${kind}`)
  }
  assert.equal(
    existsSync(join(tree, 'apps/sample-web/src/identity/identity.ts')),
    flags.includes('--web-shell'),
    `${label} web starter`,
  )
  const policy = kitOnly(await git(tree, 'show', `${pin}:${zonesFile}`))
  assert.ok(policy, `${label} parent has no kit_only projection`)
  const parentScripts = JSON.parse(await git(tree, 'show', `${pin}:package.json`)).scripts
  for (const rev of ['HEAD^1', 'HEAD']) {
    const scripts = JSON.parse(await git(tree, 'show', `${rev}:package.json`)).scripts
    assert.equal(
      scripts['validate:full'],
      parentScripts['validate:full'],
      `${label} ${rev} install`,
    )
    for (const name of policy.scripts)
      assert.equal(scripts[name], undefined, `${label} ${rev} kept ${name}`)
  }
  assert.ok(readUtf8(join(tree, 'package.json')).endsWith('\n'), `${label} manifest newline`)
  for (const file of policy.files) {
    assert.equal(await git(tree, 'ls-tree', '-r', '--name-only', pin, '--', file), file, file)
    for (const rev of ['HEAD^1', 'HEAD'])
      assert.equal(
        await git(tree, 'ls-tree', '-r', '--name-only', rev, '--', file),
        '',
        `${label} ${rev} ${file}`,
      )
    assert.equal(await git(tree, 'ls-files', '--', file), '', `${label} index kept ${file}`)
    assert.equal(existsSync(join(tree, file)), false, `${label} worktree kept ${file}`)
  }
  // Named here, not read from kit_only: the retained App must not carry the Kit browser journeys.
  const web = join(tree, 'apps/example-web')
  const webScripts = JSON.parse(readUtf8(join(web, 'package.json'))).scripts
  assert.ok(webScripts.test, `${label} example-web lost its tests`)
  assert.equal(webScripts['test:e2e:design-system'], undefined, `${label} example-web kept e2e`)
  assert.equal(
    JSON.parse(readUtf8(join(tree, 'package.json'))).scripts['test:e2e:design-system'],
    undefined,
    `${label} root kept e2e`,
  )
  assert.equal(
    await git(tree, 'ls-files', '--', 'apps/example-web/scripts/e2e-*.ts'),
    '',
    `${label} example-web kept browser scripts`,
  )
  assert.ok(existsSync(join(tree, 'bun.lock')), `${label} missing lock`)
  assert.ok(existsSync(join(tree, 'node_modules')), `${label} install did not run`)
}

function syntheticParent(tmp: string, label: string, zones: string, env: NodeJS.ProcessEnv) {
  const tree = join(tmp, label)
  mkdirSync(join(tree, 'config/kit'), { recursive: true })
  mkdirSync(join(tree, 'scripts/kit'), { recursive: true })
  writeFileSync(join(tree, zonesFile), zones)
  writeFileSync(join(tree, 'package.json'), manifest)
  writeFileSync(join(tree, omittedFile), 'export {}\n')
  writeFileSync(join(tree, maskedFile), 'export {}\n')
  const git = (...args: string[]) => {
    const result = run('git', args, { cwd: tree, env })
    assert.equal(result.code, 0, result.stderr)
    return result.stdout.trim()
  }
  git('init', '-q')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'add', '--', '.')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-q',
    '-m',
    'synthetic parent',
  )
  return { tree, pin: git('rev-parse', 'HEAD'), git }
}

/** Small synthetic parents: a masked or historical checkout is not written. */
export function proveProjectionSafety(tmp: string, env: NodeJS.ProcessEnv): void {
  const masked = syntheticParent(tmp, 'masked', policyZones, env)
  const before = readFileSync(join(masked.tree, 'package.json'))
  const hidden = join(masked.tree, omittedFile)
  writeFileSync(hidden, 'masked\n')
  masked.git('update-index', '--assume-unchanged', '--', omittedFile)
  assert.throws(
    () => stageProductProjection(masked.tree, masked.pin, env),
    /expected regular, tracked Kit files/,
  )
  assert.equal(readFileSync(hidden).toString(), 'masked\n')
  assert.deepEqual(readFileSync(join(masked.tree, 'package.json')), before)
  assert.equal(existsSync(hidden), true)

  const linked = syntheticParent(tmp, 'linked', policyZones, env)
  const target = join(linked.tree, 'package.json')
  const bytes = readFileSync(target)
  renameSync(target, `${target}.real`)
  symlinkSync('package.json.real', target)
  assert.throws(
    () => stageProductProjection(linked.tree, linked.pin, env),
    /unsafe Product projection path: package.json/,
  )
  assert.deepEqual(readFileSync(`${target}.real`), bytes)
  assert.equal(existsSync(join(linked.tree, omittedFile)), true)

  const historical = syntheticParent(tmp, 'historical', '{ "version": 1 }\n', env)
  const untouched = readFileSync(join(historical.tree, 'package.json'))
  stageProductProjection(historical.tree, historical.pin, env)
  assert.deepEqual(readFileSync(join(historical.tree, 'package.json')), untouched)
  assert.equal(existsSync(join(historical.tree, omittedFile)), true)
  assert.equal(historical.git('status', '--porcelain'), '')
}
