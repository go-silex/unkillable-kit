import { dlopen, FFIType, ptr } from 'bun:ffi'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  closeSync,
  cpSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  resolveVisualIdentity,
  type VisualIdentityLayer,
  visualIdentityCss,
} from '../../../packages/ui/src/visual-identity/index.ts'
import { identityDestinations } from '../lib/create-product-destinations.ts'
import { writeIdentitySources } from '../lib/create-product-identity.ts'
import {
  copy,
  Fixture,
  root as kit,
  productIdentity,
  writeInheritance,
} from '../lib/dogfood-fixture.ts'
import { hermeticGitEnv } from '../lib/hermetic-git.ts'
import { parseKitRoster } from '../lib/kit-apps.ts'
import { declareOmission } from '../lib/omission-fixture.ts'
import { createSuite, run, tempDir } from '../lib/self-test.ts'
import { generatedHeader, projectProductIdentity } from '../product-identity.ts'
import { applyIdentityMigration, planIdentityRestore, restoreIdentity } from './apply.ts'
import { type LegacyName, writeLegacyApp } from './fixture.ts'
import type { Choice } from './model.ts'
import { type MigrationInput, type MigrationPlan, planIdentityMigration } from './plan.ts'
import { admitsReaders } from './replace.ts'

const suite = createSuite('identity migration')
const canWrite = process.platform === 'linux'
const { skip } = suite
/** Writing exists only on Linux; other platforms run the plans and the refusals. */
function testWrite(name: string, fn: () => void | Promise<void>) {
  return canWrite ? suite.test(name, fn as () => Promise<void>) : skip(name)
}
const temp = tempDir('kit-identity-migration-')
const web = 'apps/acme-web'
const consoleApp = 'apps/acme-console'

/** Every path, mode and byte below a directory, without following links. */
function tree(dir: string, path = ''): Record<string, string> {
  const entry = lstatSync(join(dir, path))
  const mode = (entry.mode & 0o7777).toString(8)
  if (entry.isSymbolicLink()) return { [path]: 'link' }
  if (!entry.isDirectory())
    return { [path]: `${mode} ${readFileSync(join(dir, path)).toString('base64')}` }
  return Object.assign(
    { [path]: mode },
    ...readdirSync(join(dir, path)).map((name) => tree(dir, path ? `${path}/${name}` : name)),
  )
}

let count = 0
function checkout(app: LegacyName, extra: Record<string, string> = {}): string {
  const root = join(temp, `case-${count++}`)
  mkdirSync(root)
  copy(root, 'config/kit/zero-edit-zones.json')
  Object.keys(extra).length ? writeLegacyApp(root, app, extra) : writeLegacyApp(root, app)
  return root
}

const target: VisualIdentityLayer = {
  displayName: 'Northstar',
  tokens: { radii: { base: 0.5 } },
  modes: {
    light: { colors: { primary: '#1d4ed8', 'primary-foreground': '#ffffff' } },
    dark: { colors: { primary: '#93c5fd', 'primary-foreground': '#0b1f4d' } },
  },
}
const webChoices: Record<string, Choice> = {
  'index.html#title': 'keep',
  'index.html#application-name': 'adopt',
  'src/style.css#body color': 'adopt',
  'src/style.css#body background': 'adopt',
  'src/style.css#body font-family': 'local',
  'src/style.css#custom': 'local',
}
const webTarget: VisualIdentityLayer = {
  modes: {
    light: { colors: { foreground: '#0f172a', background: '#fffaf0' } },
    dark: { colors: { foreground: '#f1f5f9', background: '#0f172a' } },
  },
}
const consoleChoices: Record<string, Choice> = {
  'src/identity/identity.ts#name': 'adopt',
  'src/identity/tokens.css#:root --primary': 'adopt',
  'src/identity/tokens.css#.dark --primary': 'adopt',
  'src/identity/tokens.css#.dark --primary-foreground': 'adopt',
  'src/identity/tokens.css#:root --primary-foreground': 'adopt',
  'src/identity/tokens.css#:root --radius': 'keep',
  'src/admin.css#.admin --primary': 'local',
}
const inputs = (checkoutDir: string): Record<LegacyName, MigrationInput> => ({
  [web]: {
    checkout: checkoutDir,
    app: web,
    target: { document: webTarget },
    decisions: webChoices,
  },
  [consoleApp]: {
    checkout: checkoutDir,
    app: consoleApp,
    target: { document: target },
    decisions: consoleChoices,
  },
})
const apps = [web, consoleApp] as const

const generatedPath = 'src/visual-identity'

/** Restore, prove that the generated files are untouched, then delete them as their owner would. */
function restoreAndClean(root: string, app: string) {
  const generated = join(root, app, generatedPath)
  const before = tree(generated)
  restoreIdentity({ checkout: root, app, plan: planIdentityRestore(root, app).id })
  assert.deepEqual(tree(generated), before)
  rmSync(generated, { recursive: true })
}

/** Build with the App's own Vite and return its scripts and styles. */
async function build(root: string, app: string) {
  const dir = join(root, app)
  const vitePath = createRequire(join(dir, 'package.json')).resolve('vite')
  const vite = await import(pathToFileURL(vitePath).href)
  const { output } = await vite.build({ root: dir, logLevel: 'error', build: { write: false } })
  const code = output.find((item: { type: string }) => item.type === 'chunk').code as string
  const css = output
    .filter(({ fileName }: { fileName: string }) => fileName.endsWith('.css'))
    .map(({ source }: { source: string }) => source)
    .join('\n') as string
  return { code, css }
}

suite.test('M1 a plan writes nothing and shows both states of each value', () => {
  for (const app of apps) {
    const root = checkout(app)
    const before = tree(root)
    const { conflicts, edits, generated } = planIdentityMigration(inputs(root)[app])
    assert.deepEqual(conflicts, [])
    const sources = edits.map((edit) => edit.before).join('\n')
    const results = edits.map(({ after }) => after).join('\n')
    if (app === web) {
      assert.match(sources, /color: #17212b/)
      assert.match(results, /color: var\(--foreground\)/)
      assert.match(generated['identity.css']!, /--foreground: #0f172a/)
    } else {
      assert.match(sources, /--primary: #136f63/)
      assert.doesNotMatch(results, /--primary: #136f63/)
      assert.match(generated['identity.css']!, /--primary: #1d4ed8/)
    }
    assert.deepEqual(tree(root), before)
  }
})

suite.test('C1 every inferred, custom or competing value waits for the owner', () => {
  const plan = planIdentityMigration({ checkout: checkout(web), app: web })
  assert.deepEqual(
    plan.items.filter(({ choice }) => !choice).map(({ id }) => id),
    Object.keys(webChoices),
  )
  assert.equal(plan.items.find(({ id }) => id === 'index.html#icon')?.choice, 'keep')
  assert.equal(plan.items.find(({ id }) => id === 'index.html#title')?.value, 'Acme & Co')

  const own = planIdentityMigration({
    checkout: checkout(consoleApp),
    app: consoleApp,
    decisions: { 'src/admin.css#.admin --primary': 'local' },
  })
  assert.deepEqual(own.conflicts, [])
  assert.equal(own.identity?.modes.dark.colors.primary, '#7dd3c0')
  assert.equal(own.identity?.provenance['tokens.radii.base'], 'overrides')
  assert.deepEqual(
    own.edits.map(({ path }) => path),
    ['src/index.css'],
    'without a target only the import is added',
  )
})

suite.test('a mapping never claims a value that the cascade does not show', () => {
  const layered = checkout(web, {
    'src/style.css': '@layer base {\n  :root {\n    --primary: #136f63;\n  }\n}\n',
  })
  const names: Record<string, Choice> = {
    'index.html#title': 'keep',
    'index.html#application-name': 'local',
  }
  const id = 'src/style.css#@layer base :root --primary'
  const input = { checkout: layered, app: web, target: { document: target } }
  const local = planIdentityMigration({ ...input, decisions: { ...names, [id]: 'local' } })
  assert.deepEqual(local.conflicts, [])
  assert.doesNotMatch(local.generated['identity.css']!, /--primary:/)
  const adopted = planIdentityMigration({ ...input, decisions: { ...names, [id]: 'adopt' } })
  assert.match(adopted.generated['identity.css']!, /--primary: #1d4ed8/)

  // Without a `.dark` value, `:root` also supplies dark mode.
  const single = planIdentityMigration({
    checkout: checkout(web, { 'src/style.css': ':root {\n  --ring: #136f63;\n}\n' }),
    app: web,
    decisions: names,
  })
  assert.equal(single.identity?.modes.dark.colors.ring, '#136f63')

  const important = planIdentityMigration({
    checkout: checkout(web, {
      'index.html': '<title>Acme</title><style>p { color: red }</style><script src="/src/main.ts">',
      'src/style.css': 'body { color: #17212b !important }\n',
    }),
    app: web,
    decisions: { 'index.html#style': 'local', 'src/style.css#body color': 'adopt' },
  })
  assert.deepEqual(important.conflicts, [])
  assert.match(important.edits[0]!.after, /body \{ color: var\(--foreground\) !important; \}/)

  // The kept `:root` would win over the identity's `.dark`, with unreadable text here.
  const uncovered = inputs(checkout(consoleApp))[consoleApp]
  const root = 'src/identity/tokens.css#:root --primary-foreground'
  const dark = 'src/identity/tokens.css#.dark --primary-foreground'
  const mixed = { ...consoleChoices, [root]: 'keep' as const }
  assert.match(
    planIdentityMigration({ ...uncovered, decisions: mixed }).conflicts.join('\n'),
    /:root --primary-foreground: it would replace the adopted dark value/,
  )
  for (const decisions of [consoleChoices, { ...mixed, [dark]: 'keep' as const }])
    assert.doesNotMatch(
      planIdentityMigration({ ...uncovered, decisions }).conflicts.join('\n'),
      /it would replace/,
    )

  const early = planIdentityMigration({
    checkout: checkout(consoleApp, {
      'src/index.css': '@import "./identity/tokens.css";\n@import "@kit/ui/base.css";\n',
    }),
    app: consoleApp,
  })
  const token = early.items.find(({ id: item }) => item.endsWith(':root --primary'))
  assert.deepEqual([token?.choice, token?.choices], [undefined, ['adopt', 'local']])

  const alpha = planIdentityMigration({
    checkout: checkout(web, { 'src/style.css': ':root { --ring: rgb(1 2 3 / 40%); }\n' }),
    app: web,
  })
  assert.match(alpha.conflicts.join('\n'), /--ring: decide adopt or local \(no exact typed form\)/)

  // Nobody set the light value, so the App keeps its own fallback there.
  const night = planIdentityMigration({
    checkout: checkout(web, { 'src/style.css': '.dark {\n  --ring: #136f63;\n}\n' }),
    app: web,
    decisions: names,
  })
  assert.deepEqual(night.conflicts, [])
  assert.match(night.generated['identity.css']!, /^[^:]*\.dark \{\s+--ring: #136f63;\s+\}\s*$/m)
  assert.doesNotMatch(night.generated['identity.css']!, /:root/)

  const print = planIdentityMigration({
    checkout: checkout(web, {
      'index.html':
        '<title>Acme</title><link rel="stylesheet" href="/src/style.css"><link rel=stylesheet media=print href=/src/print.css>',
      'src/print.css': ':root {\n  --ring: #136f63;\n}\n',
    }),
    app: web,
  })
  assert.match(print.conflicts.join('\n'), /src\/print\.css#:root --ring: decide local/)
  assert.doesNotMatch(print.generated['identity.css']!, /--ring/)

  const font = planIdentityMigration({
    checkout: checkout(web, { 'src/style.css': ':root { --identity-font-sans: Arial; }\n' }),
    app: web,
  })
  assert.match(font.conflicts.join('\n'), /src\/style\.css#custom: decide local/)
})

suite.test('names come only from page metadata and from a shell that shows them', () => {
  const sample = `<script>window.example = '</scripture><meta name="application-name" content="Example">'</script>`
  const page = planIdentityMigration({
    checkout: checkout(web, {
      'index.html': `<title>Acme</title>${sample}<meta name="application-name" content="Acme"><script src="/src/main.ts"></script>`,
    }),
    app: web,
    target: { document: target },
    decisions: { ...webChoices, 'index.html#title': 'adopt' },
  })
  assert.equal(page.items.filter(({ id }) => id.includes('application-name')).length, 1)
  const html = page.edits.find(({ path }) => path === 'index.html')!.after
  assert.ok(html.includes(sample))

  // Replacing a value without quotes by a name with a space would break the tag.
  const bare = planIdentityMigration({
    checkout: checkout(web, {
      'index.html': '<title>Acme</title><meta name=application-name content=Acme>',
    }),
    app: web,
    target: { document: target },
  })
  assert.match(bare.conflicts.join('\n'), /#application-name: decide local/)

  // A name inside another value, and tags that a browser may read in another way.
  const redirect = `<meta data-example="see name=application-name here" http-equiv="refresh" content="0;url=/start">`
  const nested = `<div data-page='<meta name="application-name" content="Inner">'></div>`
  const stray = `<meta name="application-name" content="Stray"">`
  const unclosed = `<meta name="application-name" content="Open>`
  const markup = `<title>Acme</title>${redirect}${nested}${stray}<p>text</p>${unclosed}`
  const root = checkout(web, { 'index.html': markup })
  const request = { checkout: root, app: web, target: { document: target } }
  const found = planIdentityMigration(request)
  const onPage = found.items.filter(({ path }) => path === 'index.html')
  assert.deepEqual(
    onPage.map(({ id, choices, choice }) => [id, choices, choice]),
    [
      ['index.html#title', ['keep', 'adopt', 'local'], undefined],
      ['index.html#tag', ['local'], undefined],
      ['index.html#tag~2', ['local'], undefined],
    ],
  )
  assert.match(
    found.conflicts.join('\n'),
    /index\.html#tag: decide local \(this tag cannot be read/,
  )
  const settled = planIdentityMigration({
    ...request,
    decisions: {
      'index.html#title': 'adopt',
      'index.html#tag': 'local',
      'index.html#tag~2': 'local',
    },
  })
  assert.equal(
    settled.edits.find(({ path }) => path === 'index.html')!.after,
    markup.replace('Acme', 'Northstar'),
  )
  assert.match(html, /<title>Northstar<\/title>.*content="Northstar"><script src/)

  const shell = (name: string) => ({
    'src/identity/identity.ts': `const brand = 'Acme Console'\nexport const identity = ({ name: ${name}, logo: '/logo.svg' } as const) satisfies object\n`,
  })
  const wrapped = planIdentityMigration(
    inputs(checkout(consoleApp, shell("'Acme Console'")))[consoleApp],
  )
  assert.deepEqual(wrapped.conflicts, [])
  assert.ok(wrapped.edits.some(({ after }) => after.includes("name: 'Northstar'")))

  const computed = inputs(checkout(consoleApp, shell('brand')))[consoleApp]
  const { 'src/identity/identity.ts#name': _, ...others } = consoleChoices
  const undecided = planIdentityMigration({ ...computed, decisions: others })
  assert.match(undecided.conflicts.join('\n'), /identity\.ts#identity: decide local/)
})

await testWrite('C2 and C3 apply, repeat and restore exactly, with zero-edit green', async () => {
  const fixture = new Fixture(hermeticGitEnv({ ...process.env }), temp)
  const root = join(temp, 'product')
  await fixture.seedKit(root)
  const kitCommit = await fixture.git(root, 'rev-parse', 'HEAD')
  writeInheritance(root, kitCommit)
  for (const app of apps) writeLegacyApp(root, app)
  await fixture.commit(root, 'feat: legacy Apps')
  const zeroEdit = async () => {
    const { code, out } = await fixture.zero(root, productIdentity)
    assert.equal(code, 0, out)
  }
  await zeroEdit()
  for (const app of apps) {
    const input = inputs(root)[app]
    const built = await build(root, app)
    const original = tree(root)
    const { id } = planIdentityMigration(input)
    applyIdentityMigration({ ...input, plan: id })
    const migrated = tree(root)
    const touched = Object.keys(migrated).filter((path) => migrated[path] !== original[path])
    assert.ok(touched.every((path) => path.startsWith(`${app}/`)))
    await zeroEdit()

    const after = await build(root, app)
    if (app === web) {
      assert.equal(after.code, built.code)
      assert.match(readFileSync(join(root, app, 'index.html'), 'utf8'), /content="Acme &amp; Co"/)
      assert.match(after.css, /#c2410c/)
      assert.match(after.css, /font-family:Georgia,serif/)
    } else {
      assert.equal(after.code, built.code.replaceAll('Acme Console', 'Northstar'))
      const order = ['#1d4ed8', '--radius:.875rem', '#7c2d12'].map((value) =>
        after.css.lastIndexOf(value),
      )
      assert.deepEqual(
        order,
        [...order].sort((a, b) => a - b),
      )
      assert.ok(order[0]! > 0)
    }
    const layers = JSON.parse(
      readFileSync(join(root, app, 'src/visual-identity/identity.json'), 'utf8'),
    )
    assert.doesNotThrow(() => resolveVisualIdentity(layers))

    const again = planIdentityMigration(input)
    assert.equal(again.kind, 'unchanged')
    assert.equal(applyIdentityMigration({ ...input, plan: again.id }).kind, 'unchanged')
    assert.deepEqual(tree(root), migrated)
    assert.throws(() => planIdentityMigration({ ...input, decisions: {} }), /already migrated/)

    planIdentityRestore(root, app)
    assert.deepEqual(tree(root), migrated)
    restoreAndClean(root, app)
    assert.deepEqual(tree(root), original)
    assert.deepEqual(await build(root, app), built)
  }
  await zeroEdit()

  // The same path in a Product that keeps none of the Kit Apps.
  const roster = parseKitRoster(readFileSync(join(root, 'config/kit/zero-edit-zones.json'), 'utf8'))
  declareOmission(root, kitCommit, roster.apps)
  await fixture.commit(root, 'chore: omit every Kit App')
  assert.deepEqual(readdirSync(join(root, 'apps')).sort(), ['acme-console', 'acme-web'])
  await zeroEdit()
  const omitted = tree(root)
  for (const app of apps) {
    const input = inputs(root)[app]
    applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  }
  await zeroEdit()
  for (const app of apps) restoreAndClean(root, app)
  assert.deepEqual(tree(root), omitted)
  await zeroEdit()
})

const designPath = 'config/product/identity/DESIGN.md'
const design = (primary: string, note = '') => `---
name: Northstar
colors:
  light:
    primary: '${primary}'
    primary-foreground: '#ffffff'
    foreground: '#0f172a'
    background: '#fffaf0'
  dark:
    primary: '#93c5fd'
    primary-foreground: '#0b1f4d'
    foreground: '#f1f5f9'
    background: '#0f172a'
rounded:
  base: 0.5rem
---
${note}`

type SharedProduct = { root: string; source: string; both: Record<LegacyName, MigrationInput> }
/** Both Apps in one Product, each with its own choices about the DESIGN.md that `create-product` writes. */
function sharedProduct(): SharedProduct {
  const root = checkout(web)
  writeLegacyApp(root, consoleApp)
  const supplied = join(temp, 'supplied.md')
  writeFileSync(supplied, design('#1d4ed8'))
  writeIdentitySources(root, { name: 'acme' }, { design: supplied })
  const source = join(root, designPath)
  const both = inputs(root)
  for (const app of apps) both[app].target = { document: designPath }
  return { root, source, both }
}
const projection = (root: string, app: string, name: string) =>
  join(root, app, 'src/visual-identity', name)

testWrite('two Apps project one Product source, keep their own overrides and restore', () => {
  const { root, source, both } = sharedProduct()
  const original = tree(root)
  for (const app of apps) {
    const before = tree(root)
    const { id, conflicts } = planIdentityMigration(both[app])
    assert.deepEqual(conflicts, [])
    assert.deepEqual(tree(root), before)
    applyIdentityMigration({ ...both[app], plan: id })
    const after = tree(root)
    const touched = Object.keys(after).filter((path) => after[path] !== before[path])
    assert.ok(touched.length && touched.every((path) => path.startsWith(`${app}/`)))

    const layers = JSON.parse(readFileSync(projection(root, app, 'identity.json'), 'utf8'))
    const expected = visualIdentityCss(resolveVisualIdentity(layers)).split('\n')
    const declared = readFileSync(projection(root, app, 'identity.css'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('  --'))
    assert.ok(declared.includes('  --primary: #1d4ed8;'))
    // The only declaration of its own is the alias that Kit styles read.
    expected.push('  --font-sans: var(--identity-font-sans);')
    for (const line of declared) assert.ok(expected.includes(line), line)
    assert.equal(layers.document.displayName, 'Northstar')
    if (app === web) assert.equal(layers.overrides.displayName, 'Acme & Co')
    else assert.equal(layers.overrides.tokens.radii.base, 0.875)
  }
  // Prose carries no value, so it does not outdate the Apps. A new value does.
  writeFileSync(source, design('#1d4ed8', '\nVoice: calm.\n'))
  for (const app of apps) assert.equal(planIdentityMigration(both[app]).kind, 'unchanged')
  writeFileSync(source, design('#7c3aed'))
  const migrated = tree(root)
  for (const app of apps)
    assert.throws(() => planIdentityMigration(both[app]), /another target.*restore the App/)
  assert.deepEqual(tree(root), migrated)
  for (const app of apps) restoreAndClean(root, app)
  assert.equal(readFileSync(source, 'utf8'), design('#7c3aed'))
  writeFileSync(source, design('#1d4ed8'))
  assert.deepEqual(tree(root), original)
})

suite.test('the generated build stays unread, and an App that it feeds is refused', () => {
  const { root, both } = sharedProduct()
  const build = join(root, 'config/product/identity/build.ts')
  writeFileSync(build, `throw new Error('executed')\n`)
  const { notices, conflicts } = planIdentityMigration(both[web])
  assert.deepEqual(conflicts, [])
  assert.match(notices.join('\n'), /^config\/product\/identity\/build\.ts: not read; a Skin/m)

  for (const [app, extension] of [
    [web, 'css'],
    [consoleApp, 'ts'],
  ] as const) {
    // Naming the same source is not enough to be refused.
    assert.equal(planIdentityMigration(both[app]).kind, 'migrate')
    const file = `${app}/src/identity/visual-identity.generated.${extension}`
    const { files } = projectProductIdentity({
      directory: join(root, 'config/product/identity'),
      outputs: [{ file }],
    })
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), files.get(file)!)
    const before = tree(root)
    for (const target of [both[app].target, undefined])
      assert.throws(
        () => planIdentityMigration({ ...both[app], target }),
        new RegExp(`generated\\.${extension} already projects config/product/identity`),
      )
    assert.deepEqual(tree(root), before)
    rmSync(join(root, file))
  }
})

suite.test('a stylesheet in public/ is never edited, whoever wrote it', () => {
  const files = {
    'src/style.css': '@import "../public/legacy.css";\n',
    'public/legacy.css': ':root {\n  --ring: #136f63;\n}\n',
  }
  const root = checkout(web, files)
  const decisions = { 'index.html#title': 'keep', 'index.html#application-name': 'local' } as const
  const input = { checkout: root, app: web, decisions }
  const before = tree(root)
  const { id, conflicts } = planIdentityMigration(input)
  assert.match(conflicts.join('\n'), /^public\/legacy\.css: only index\.html and files in src/m)
  assert.throws(() => applyIdentityMigration({ ...input, plan: id }), /unresolved conflicts/)
  assert.deepEqual(tree(root), before)
  writeFileSync(join(root, web, 'public/legacy.css'), `/* ${generatedHeader} */\n:root {}\n`)
  assert.throws(() => planIdentityMigration(input), /already projects config\/product/)
})

suite.test('the output of create-product stays owned by the build without its header', () => {
  for (const starter of ['web', 'web-shell'] as const) {
    const { root, both } = sharedProduct()
    const { build, output = '' } = identityDestinations('acme', starter)
    assert.ok(output.startsWith(`${web}/`))
    const { files } = projectProductIdentity({
      directory: dirname(join(root, build)),
      outputs: [{ file: output }],
    })
    const bare = String(files.get(output)).replace(generatedHeader, '')
    mkdirSync(dirname(join(root, output)), { recursive: true })
    writeFileSync(join(root, output), bare)
    const before = tree(root)
    assert.throws(() => planIdentityMigration(both[web]), /already projects config\/product/)
    assert.deepEqual(tree(root), before)
    assert.equal(planIdentityMigration(both[consoleApp]).kind, 'migrate')
    // Without a build in the Product, a file of that name is the App's own.
    rmSync(join(root, build))
    assert.equal(planIdentityMigration(both[web]).kind, 'migrate')
  }
})

testWrite('the source is proven again at publication, and used only when named', () => {
  const { root, source, both } = sharedProduct()
  const input = both[web]
  const { id } = planIdentityMigration(input)
  const before = tree(root)
  const refuse = (change: Partial<MigrationInput>, message: RegExp) =>
    assert.throws(() => applyIdentityMigration({ ...input, ...change, plan: id }), message)

  writeFileSync(source, design('#7c3aed'))
  refuse({}, /plan again/)
  writeFileSync(source, design('#1d4ed8'))
  const moved = 'config/product/identity/OTHER.md'
  cpSync(source, join(root, moved))
  refuse({ target: { document: moved } }, /plan again/)
  rmSync(join(root, moved))
  const outside = join(temp, 'OUTSIDE.md')
  cpSync(source, outside)
  symlinkSync(outside, join(root, moved))
  for (const document of [outside, moved])
    refuse({ target: { document } }, /must be in this checkout/)
  rmSync(join(root, moved))
  assert.deepEqual(tree(root), before)

  // Saved after the first check of the same run, just before the generated files appear.
  let reads = 0
  const late = {
    ...input,
    plan: id,
    get target() {
      if (++reads === 2) writeFileSync(source, design('#7c3aed'))
      return { document: designPath }
    },
  }
  assert.throws(() => applyIdentityMigration(late), /plan again/)
  assert.equal(reads, 2)
  assert.equal(readFileSync(source, 'utf8'), design('#7c3aed'))

  const alone = { checkout: root, app: web }
  const unnamed = planIdentityMigration(alone)
  rmSync(source)
  assert.deepEqual(planIdentityMigration(alone), unnamed)
  assert.throws(() => planIdentityMigration(input), /ENOENT/)
  writeFileSync(source, design('#1d4ed8'))
  assert.deepEqual(tree(root), before)
})

testWrite('a repeat reports every changed projection and leaves it in place', () => {
  const { root, both } = sharedProduct()
  const input = both[web]
  applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  const { id } = planIdentityMigration(input)
  const refused = (name: string) => {
    const before = tree(root)
    const message = new RegExp(`visual-identity/${name} changed.*${designPath}`)
    assert.throws(() => planIdentityMigration(input), message)
    assert.throws(() => applyIdentityMigration({ ...input, plan: id }), message)
    assert.deepEqual(tree(root), before)
  }
  for (const name of ['identity.css', 'identity.json']) {
    const file = projection(root, web, name)
    const content = readFileSync(file)
    writeFileSync(file, `${content}\n`)
    refused(name)
    rmSync(file)
    refused(name)
    writeFileSync(file, content)
  }
  writeFileSync(projection(root, web, 'mine.css'), '')
  refused('mine.css')
  rmSync(projection(root, web, 'mine.css'))

  // The App's own files stay the Product's to edit.
  const style = join(root, web, 'src/style.css')
  writeFileSync(style, `${readFileSync(style, 'utf8')}/* later */\n`)
  const before = tree(root)
  const again = planIdentityMigration(input)
  assert.equal(again.kind, 'unchanged')
  assert.match(again.notices.join('\n'), /^src\/style\.css: edited in the App/m)
  assert.equal(applyIdentityMigration({ ...input, plan: again.id }).kind, 'unchanged')
  assert.deepEqual(tree(root), before)
})

suite.test('another platform plans but refuses to write before any change', () => {
  const { root, both } = sharedProduct()
  const input = both[consoleApp]
  if (canWrite) applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  const before = tree(root)
  const child = `
    import { applyIdentityMigration, planIdentityRestore, restoreIdentity } from ${JSON.stringify(join(import.meta.dir, 'apply.ts'))}
    import { planIdentityMigration } from ${JSON.stringify(join(import.meta.dir, 'plan.ts'))}
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const [input, app] = JSON.parse(process.env.INPUT)
    const { checkout } = input
    const { id } = planIdentityMigration(input)
    const writes = [() => applyIdentityMigration({ ...input, plan: id })]
    if (${canWrite}) {
      const { id: plan } = planIdentityRestore(checkout, app)
      writes.push(() => restoreIdentity({ checkout, app, plan }))
    }
    for (const write of writes) try { write(); console.log('written') } catch (error) { console.log(error.message) }`
  const env = { ...process.env, INPUT: JSON.stringify([both[web], consoleApp]) }
  const { stdout, stderr } = spawnSync(process.execPath, ['--no-env-file', '-e', child], {
    env,
    encoding: 'utf8',
  })
  assert.equal(stdout.match(/writing needs Linux/g)?.length, canWrite ? 2 : 1, stdout + stderr)
  assert.deepEqual(tree(root), before)
})

suite.test('a plan reads the App without running, copying or writing anything', () => {
  const marker = randomUUID()
  const ran = join(temp, 'app-code-ran')
  const code = `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(ran)}, '')
export default {}
`
  const root = checkout(web, {
    'vite.config.ts': code,
    'postcss.config.mjs': code,
    'src/plugin.js': code,
    'src/main.ts': "import './style.css'\nimport '@theme/extra.css'\nimport './old.scss'\n",
    'src/style.css': `@plugin "./plugin.js";
@config "./plugin.js";
@import "../../../shared-config/theme.css";
body { color: #17212b; background: url("/favicon.svg"); }
p { background: url("../../../.env"); }
`,
    'src/old.scss': '$brand: #0a0b0c;\n',
    'src/lazy.ts': "import './lazy.css'\n",
    'src/lazy.css': ':root { --ring: #136f63; }\n',
  })
  // One directory under two paths, and links that lead nowhere, out of the checkout or in circles.
  mkdirSync(join(root, 'config/product'), { recursive: true })
  writeFileSync(join(root, 'config/product/theme.css'), `.shared { --note: "${marker}" }\n`)
  symlinkSync('config/product', join(root, 'shared-config'))
  writeFileSync(join(root, '.env'), `LOCAL=${marker}`)
  symlinkSync('loop', join(root, 'loop'))
  writeFileSync(join(root, 'postcss.config.mjs'), code)
  symlinkSync('missing', join(root, 'dangling'))
  symlinkSync(temp, join(root, 'outside'))
  symlinkSync('..', join(root, 'config/cycle'))
  const before = tree(root)
  const { TMPDIR } = process.env
  const scratch = join(temp, 'plan-scratch')
  mkdirSync(scratch)
  process.env.TMPDIR = scratch
  const beforeScratch = tree(scratch)
  try {
    const plan = planIdentityMigration({
      checkout: root,
      app: web,
      target: { document: webTarget },
    })
    assert.ok(!JSON.stringify(plan).includes(marker), 'no file outside the App reaches the plan')
    const notices = plan.notices.join('\n')
    assert.match(notices, /shared-config\/theme\.css is loaded as is and was not inventoried/)
    assert.match(notices, /@theme\/extra\.css is loaded as is and was not inventoried/)
    assert.match(notices, /^src\/old\.scss: not plain CSS and was not inventoried$/m)
    // Nothing the command can follow loads this module, so its order is not known.
    assert.match(plan.conflicts.join('\n'), /src\/lazy\.css#:root --ring: decide local/)
  } finally {
    if (TMPDIR === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = TMPDIR
  }
  assert.ok(!existsSync(ran), 'no App code ran')
  assert.deepEqual(tree(scratch), beforeScratch)
  assert.deepEqual(tree(root), before)
})

suite.test('C2 refuses drift, conflicts and unknown decisions without writing', () => {
  const root = checkout(consoleApp)
  const input = inputs(root)[consoleApp]
  const { id } = planIdentityMigration(input)
  const refuse = (change: Partial<MigrationInput>, plan: string, message: RegExp) => {
    const before = tree(root)
    assert.throws(() => applyIdentityMigration({ ...input, ...change, plan }), message)
    assert.deepEqual(tree(root), before)
  }
  refuse({ target: {} }, id, /plan again/)
  refuse({ decisions: {} }, id, /plan again/)
  const undecided = { ...input, decisions: {} }
  refuse({ decisions: {} }, planIdentityMigration(undecided).id, /unresolved conflicts/)
  const wrong = { ...consoleChoices, 'src/gone.css#custom': 'local' as const }
  refuse({ decisions: wrong }, planIdentityMigration({ ...input, decisions: wrong }).id, /no such/)
  for (const path of ['src/identity/tokens.css', 'src/admin.ts', 'public/logo.svg']) {
    const file = join(root, consoleApp, path)
    const content = readFileSync(file)
    writeFileSync(file, `${content}\n`)
    refuse({}, id, /plan again/)
    writeFileSync(file, content)
  }
  chmodSync(join(root, consoleApp, 'src/index.css'), 0o600)
  refuse({}, id, /plan again/)
  chmodSync(join(root, consoleApp, 'src/index.css'), 0o644)

  const unreadable = planIdentityMigration({
    ...input,
    target: {
      document: {
        modes: { light: { colors: { primary: '#eeeeee', 'primary-foreground': '#111111' } } },
      },
    },
    decisions: { ...consoleChoices, 'src/identity/tokens.css#:root --primary-foreground': 'keep' },
  })
  assert.match(unreadable.conflicts.join('\n'), /does not resolve: .*4\.5:1/)

  writeFileSync(join(root, consoleApp, 'src/login.ts'), "export const title = 'Acme Console'\n")
  assert.match(planIdentityMigration(input).conflicts.join('\n'), /login\.ts: still spells/)
})

suite.test('only a Product App made of regular files is accepted', () => {
  const root = checkout(web)
  mkdirSync(join(root, 'apps/starter-web/src'), { recursive: true })
  for (const app of [
    'apps/starter-web',
    'apps/Starter-Web',
    'packages/ui',
    'apps/../apps/acme-web',
  ])
    assert.throws(() => planIdentityMigration({ checkout: root, app }), /Kit-owned|name one App/)
  symlinkSync(join(root, web), join(root, 'apps/linked-web'))
  assert.throws(
    () => planIdentityMigration({ checkout: root, app: 'apps/linked-web' }),
    /local directory/,
  )
  const outside = join(temp, 'outside.css')
  writeFileSync(outside, ':root {}\n')
  symlinkSync(outside, join(root, web, 'src/linked.css'))
  assert.throws(() => planIdentityMigration({ checkout: root, app: web }), /regular file/)
  const current = checkout(consoleApp, {
    'src/index.css': '@import "@kit/ui/base.css";\n/* WEB_IDENTITY_TOKENS */\n',
  })
  assert.throws(
    () => planIdentityMigration({ checkout: current, app: consoleApp }),
    /already projects/,
  )
})

testWrite('a failed or interrupted application loses nothing', () => {
  const root = checkout(consoleApp)
  const input = inputs(root)[consoleApp]
  const original = tree(root)
  const locked = join(root, consoleApp, 'src/identity')
  if (process.getuid?.() !== 0) {
    // Another file is already replaced when this directory refuses the rename.
    const extra = checkout(web, { 'src/theme/base.css': ':root {\n  --ring: #136f63;\n}\n' })
    const style = join(extra, web, 'src/style.css')
    writeFileSync(style, `@import "./theme/base.css";\n${readFileSync(style, 'utf8')}`)
    const partial = {
      ...inputs(extra)[web],
      decisions: { ...webChoices, 'src/theme/base.css#:root --ring': 'adopt' as const },
    }
    const { id, conflicts, edits } = planIdentityMigration(partial)
    assert.deepEqual(conflicts, [])
    assert.equal(edits.at(-1)?.path, 'src/theme/base.css')
    chmodSync(join(extra, web, 'src/theme'), 0o555)
    const before = tree(extra)
    assert.throws(() => applyIdentityMigration({ ...partial, plan: id }), /could not be replaced/)
    restoreAndClean(extra, web)
    assert.deepEqual(tree(extra), before)
    chmodSync(join(extra, web, 'src/theme'), 0o755)
  }

  applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  // As left by a process killed between two replacements.
  const index = join(root, consoleApp, 'src/index.css')
  const [, bytes] = original[`${consoleApp}/src/index.css`]!.split(' ')
  writeFileSync(index, Buffer.from(bytes!, 'base64'))
  assert.throws(() => planIdentityMigration(input), /not migrated; restore/)
  restoreAndClean(root, consoleApp)
  assert.deepEqual(tree(root), original)
  assert.ok(existsSync(locked))
})

/** Save at the last instant before a replacement: in place, by rename, or by a write still open. */
const saves: Record<string, (file: string, content: string) => () => void> = {
  'in place': (file, content) => {
    writeFileSync(file, content)
    return () => {}
  },
  'by rename': (file, content) => {
    writeFileSync(`${file}.swp`, content)
    renameSync(`${file}.swp`, file)
    return () => {}
  },
  'still being written': (file, content) => {
    const fd = openSync(file, 'r+')
    return () => {
      ftruncateSync(fd)
      writeSync(fd, content, 0)
      closeSync(fd)
    }
  },
}

function race(save: string, file: string, content: string, at: string, step = 'replace') {
  let finish = () => {}
  let done = false
  const beforeStep = (path: string, current: string) => {
    if (done || path !== at || current !== step) return
    done = true
    finish = saves[save]!(file, content)
  }
  return {
    beforeStep,
    finish: () => {
      assert.ok(done, `${save}: the save was injected`)
      finish()
    },
  }
}

const leftovers = (dir: string) =>
  readdirSync(dir).filter((name) => name.startsWith('.identity-migration-'))

for (const save of Object.keys(saves)) {
  testWrite(`a save ${save} between the last check and an application survives`, () => {
    const root = checkout(web)
    const input = inputs(root)[web]
    const original = tree(root)
    const { id, edits } = planIdentityMigration(input)
    // The last edit, so an earlier file is already migrated and has to be put back.
    const { path } = edits.at(-1)!
    assert.ok(edits.length > 1)
    const file = join(root, web, path)
    const { beforeStep, finish } = race(save, file, '/* mine */\n', path)
    assert.throws(
      () => applyIdentityMigration({ ...input, plan: id, beforeStep }),
      /changed; plan again\n.* src\/visual-identity remains/,
    )
    finish()
    assert.equal(readFileSync(file, 'utf8'), '/* mine */\n')
    assert.throws(() => planIdentityMigration(input), /not migrated; restore the App/)
    assert.deepEqual(planIdentityRestore(root, web).conflicts, [
      `${path}: edited since the migration`,
    ])
    writeFileSync(file, Buffer.from(original[`${web}/${path}`]!.split(' ')[1]!, 'base64'))
    restoreAndClean(root, web)
    assert.deepEqual(tree(root), original, 'nothing else changed')
  })

  testWrite(`a save ${save} between the last check and a restoration survives`, () => {
    const root = checkout(web)
    const input = inputs(root)[web]
    applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
    const path = 'src/style.css'
    const file = join(root, web, path)
    const migrated = readFileSync(file)
    const { id } = planIdentityRestore(root, web)
    const { beforeStep, finish } = race(save, file, '/* mine */\n', path)
    const restore = { checkout: root, app: web, plan: id, beforeStep }
    assert.throws(() => restoreIdentity(restore), /changed/)
    finish()
    assert.equal(readFileSync(file, 'utf8'), '/* mine */\n')
    assert.ok(existsSync(join(root, web, 'src/visual-identity/migration.json')))
    // Resuming still refuses while the newer edit is there, and completes without it.
    const { id: again, conflicts } = planIdentityRestore(root, web)
    assert.deepEqual(conflicts, [`${path}: edited since the migration`])
    assert.throws(() => restoreIdentity({ ...restore, plan: again }), /cannot restore/)
    assert.equal(readFileSync(file, 'utf8'), '/* mine */\n')
    writeFileSync(file, migrated)

    // The generated files have no replacement to race with: a save there simply stays.
    const css = join(root, web, generatedPath, 'identity.css')
    const late = race(save, css, '/* mine */\n', path)
    const { id: plan } = planIdentityRestore(root, web)
    restoreIdentity({ checkout: root, app: web, plan, beforeStep: late.beforeStep })
    late.finish()
    assert.equal(readFileSync(css, 'utf8'), '/* mine */\n')
    assert.deepEqual(leftovers(join(root, web)), [])
  })

  testWrite(`a save ${save} while a failed application is undone survives`, () => {
    const root = checkout(web)
    const input = inputs(root)[web]
    const { id, edits } = planIdentityMigration(input)
    const [first, last] = [edits[0]!.path, edits.at(-1)!.path]
    const file = join(root, web, first)
    let seen = 0
    let finish = () => {}
    const beforeStep = (path: string, step: string) => {
      if (path === last && step === 'replace') writeFileSync(join(root, web, last), '/* a */\n')
      // Its second replacement is the undo.
      if (path === first && step === 'replace' && ++seen === 2)
        finish = saves[save]!(file, '<!-- mine -->\n')
    }
    assert.throws(() => applyIdentityMigration({ ...input, plan: id, beforeStep }), /part-way/)
    finish()
    assert.equal(seen, 2)
    assert.equal(readFileSync(file, 'utf8'), '<!-- mine -->\n')
    assert.equal(readFileSync(join(root, web, last), 'utf8'), '/* a */\n')
    assert.equal(planIdentityRestore(root, web).conflicts.length, 2)
  })
}

testWrite('the file that stops an application keeps the generated files it uses', () => {
  const root = checkout(web)
  const input = inputs(root)[web]
  const plan = planIdentityMigration(input)
  // The file that stops an application may use the directory under a name only its build knows.
  const last = plan.edits.at(-1)!.path
  const imports = '@import "@visual/identity.css";\n'
  let stopped = false
  const beforeStep = (path: string, step: string) => {
    if (path !== last || step !== 'replace' || stopped) return
    stopped = true
    writeFileSync(join(root, web, last), imports)
  }
  assert.throws(
    () => applyIdentityMigration({ ...input, plan: plan.id, beforeStep }),
    /put back every file it had replaced.*delete it yourself once no file uses it/,
  )
  const kept = () => {
    assert.equal(readFileSync(join(root, web, last), 'utf8'), imports)
    assert.equal(
      readFileSync(projection(root, web, 'identity.css'), 'utf8'),
      plan.generated['identity.css'],
    )
    assert.ok(existsSync(projection(root, web, 'migration.json')))
    assert.deepEqual(leftovers(join(root, web)), [])
  }
  kept()
  for (const { path, before } of plan.edits.slice(0, -1))
    assert.equal(readFileSync(join(root, web, path), 'utf8'), before)
  const { id } = planIdentityRestore(root, web)
  assert.throws(() => restoreIdentity({ checkout: root, app: web, plan: id }), /cannot restore/)
  kept()
})

/** An App whose own build gives the generated directory a name that no inventory can know. */
function aliasedApp(extra: Record<string, string> = {}) {
  return checkout(web, {
    'vite.config.ts': `import { join } from 'node:path'

export default { resolve: { alias: { '@visual': join(import.meta.dirname, 'src/visual-identity') } } }
`,
    'src/panel.ts': 'export {}\n',
    'src/main.ts': "import './style.css'\nimport './panel'\n",
    ...extra,
  })
}
const aliasImport = "import '@visual/identity.css'\n"

await testWrite(
  'a restoration returns the original bytes and leaves the generated files to their owner',
  async () => {
    const root = aliasedApp()
    const input = inputs(root)[web]
    // Vite leaves an empty directory in node_modules, so it runs before the state to compare with.
    await build(root, web)
    const original = tree(root)
    applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
    const generated = tree(join(root, web, generatedPath))
    const restore = () =>
      restoreIdentity({ checkout: root, app: web, plan: planIdentityRestore(root, web).id })
    restore()
    assert.deepEqual(tree(join(root, web, generatedPath)), generated)
    const others = Object.entries(tree(root)).filter(
      ([path]) => !path.startsWith(`${web}/${generatedPath}`),
    )
    assert.deepEqual(Object.fromEntries(others), original)
    // Repeating it changes nothing, and a new migration waits for the owner's cleanup.
    const restored = tree(root)
    restore()
    assert.deepEqual(tree(root), restored)
    assert.throws(() => planIdentityMigration(input), /delete it yourself once no file uses it/)
    rmSync(join(root, web, generatedPath), { recursive: true })
    assert.deepEqual(tree(root), original)
    assert.equal(
      applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id }).kind,
      'migrate',
    )
    assert.match((await build(root, web)).css, /--foreground:#0f172a/)
  },
)

await testWrite('work saved or moved during a restoration stays and still builds', async () => {
  const main = "import './style.css'\nimport './theme/base.css'\nimport './panel'\n"
  const files = {
    'src/main.ts': main,
    'src/style.css': 'body { color: #17212b; }\n',
    'src/theme/base.css': ':root {\n  --ring: #136f63;\n}\n',
  }
  const decisions: Record<string, Choice> = {
    'index.html#title': 'keep',
    'index.html#application-name': 'local',
    'src/style.css#body color': 'adopt',
    'src/theme/base.css#:root --ring': 'adopt',
  }
  const src = (root: string, path: string) => join(root, web, 'src', path)
  // Each case runs after the last check, when `src/style.css` is already the original one.
  const late: Record<string, (root: string, migrated: Buffer) => string[]> = {
    'an editor saves the migrated stylesheet again': (root, migrated) => {
      writeFileSync(src(root, 'style.css'), migrated)
      return ['style.css']
    },
    'a module imports the generated styles through an alias': (root) => {
      writeFileSync(src(root, 'panel.ts'), aliasImport)
      return ['panel.ts']
    },
    'a module that imports them moves': (root) => {
      mkdirSync(src(root, 'views'))
      writeFileSync(src(root, 'panel.ts'), aliasImport)
      renameSync(src(root, 'panel.ts'), src(root, 'views/panel.ts'))
      writeFileSync(src(root, 'main.ts'), main.replace('./panel', './views/panel'))
      return ['views/panel.ts', 'main.ts']
    },
  }
  for (const [name, change] of Object.entries(late)) {
    const root = aliasedApp(files)
    const input = { ...inputs(root)[web], decisions }
    const plan = planIdentityMigration(input)
    assert.deepEqual(plan.conflicts, [])
    assert.deepEqual(
      plan.edits.map(({ path }) => path),
      ['src/style.css', 'src/theme/base.css'],
    )
    applyIdentityMigration({ ...input, plan: plan.id })
    const migrated = readFileSync(src(root, 'style.css'))
    let saved: Record<string, string> | undefined
    const beforeStep = (path: string) => {
      if (path !== 'src/theme/base.css') return
      assert.equal(readFileSync(src(root, 'style.css'), 'utf8'), plan.edits[0]!.before)
      const paths = change(root, migrated)
      saved = Object.fromEntries(paths.map((file) => [file, readFileSync(src(root, file), 'utf8')]))
    }
    const { id } = planIdentityRestore(root, web)
    restoreIdentity({ checkout: root, app: web, plan: id, beforeStep })
    assert.ok(saved, name)
    for (const [path, content] of Object.entries(saved))
      assert.equal(readFileSync(src(root, path), 'utf8'), content, name)
    assert.equal(readFileSync(src(root, 'theme/base.css'), 'utf8'), files['src/theme/base.css'])
    assert.match((await build(root, web)).css, /--foreground:#0f172a/, name)
  }

  // A migrated file moved before its turn stops the restoration, in its new place.
  const root = aliasedApp(files)
  const input = { ...inputs(root)[web], decisions }
  applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  const migrated = readFileSync(src(root, 'style.css'))
  const beforeStep = (path: string) => {
    if (path !== 'src/style.css') return
    renameSync(src(root, 'style.css'), src(root, 'page.css'))
    writeFileSync(src(root, 'main.ts'), main.replace('style.css', 'page.css'))
  }
  const { id } = planIdentityRestore(root, web)
  assert.throws(
    () => restoreIdentity({ checkout: root, app: web, plan: id, beforeStep }),
    /could not be replaced/,
  )
  assert.deepEqual(readFileSync(src(root, 'page.css')), migrated)
  assert.match((await build(root, web)).css, /--foreground:#0f172a/)
})

testWrite('two saves around one replacement both remain, and later runs wait for review', () => {
  const root = checkout(web)
  const input = inputs(root)[web]
  const { id } = planIdentityMigration(input)
  const file = join(root, web, 'src/style.css')
  const beforeStep = (path: string, step: string) => {
    if (path === 'src/style.css') writeFileSync(file, step === 'replace' ? 'first' : 'second')
  }
  assert.throws(() => applyIdentityMigration({ ...input, plan: id, beforeStep }), /changed twice/)
  assert.equal(readFileSync(file, 'utf8'), 'second')
  assert.ok(existsSync(join(root, web, 'src/visual-identity/migration.json')))
  const [scratch] = leftovers(join(root, web))
  const kept = join(root, web, scratch!, 'src__style.css')
  assert.equal(readFileSync(kept, 'utf8'), 'first')
  const before = tree(root)
  assert.throws(() => planIdentityMigration(input), /interrupted run/)
  assert.throws(() => planIdentityRestore(root, web), /interrupted run/)
  assert.deepEqual(tree(root), before)
})

testWrite('a run killed while it holds a concurrent edit leaves the edit and blocks', () => {
  const root = checkout(web)
  const input = inputs(root)[web]
  const original = tree(root)
  const { id } = planIdentityMigration(input)
  const file = join(root, web, 'src/style.css')
  const child = `
    import { writeFileSync } from 'node:fs'
    import { applyIdentityMigration } from ${JSON.stringify(join(import.meta.dir, 'apply.ts'))}
    applyIdentityMigration({ ...JSON.parse(process.env.INPUT), beforeStep(path, step) {
      if (path !== 'src/style.css') return
      if (step === 'replace') writeFileSync(${JSON.stringify(file)}, 'mine')
      else process.kill(process.pid, 'SIGKILL')
    } })`
  const env = { ...process.env, INPUT: JSON.stringify({ ...input, plan: id }) }
  const run = spawnSync(process.execPath, ['--no-env-file', '-e', child], { env })
  assert.equal(run.signal, 'SIGKILL', String(run.stderr))
  const [scratch] = leftovers(join(root, web))
  assert.equal(readFileSync(join(root, web, scratch!, 'src__style.css'), 'utf8'), 'mine')
  assert.throws(() => planIdentityRestore(root, web), /interrupted run/)
  renameSync(join(root, web, scratch!), join(root, 'reviewed'))
  restoreAndClean(root, web)
  assert.equal(readFileSync(join(root, 'reviewed/src__style.css'), 'utf8'), 'mine')
  rmSync(join(root, 'reviewed'), { recursive: true })
  assert.deepEqual(tree(root), original)
})

testWrite('a directory replaced by a link never redirects a write to another App', () => {
  const nested = 'src/theme/nested'
  const root = checkout(web, {
    'src/style.css': '@import "./theme/nested/base.css";\n',
    [`${nested}/base.css`]: ':root {\n  --ring: #136f63;\n}\n',
  })
  const sibling = join(root, 'apps/other-web')
  cpSync(join(root, web, 'src'), join(sibling, 'src'), { recursive: true })
  const original = tree(sibling)
  const input: MigrationInput = {
    checkout: root,
    app: web,
    decisions: { 'index.html#title': 'keep', 'index.html#application-name': 'local' },
  }
  const { id, conflicts } = planIdentityMigration(input)
  assert.deepEqual(conflicts, [])
  const theme = join(root, web, 'src/theme')
  const beforeStep = (path: string) => {
    if (path !== `${nested}/base.css` || existsSync(`${theme}-aside`)) return
    renameSync(theme, `${theme}-aside`)
    symlinkSync(join(sibling, 'src/theme'), theme)
  }
  assert.throws(() => applyIdentityMigration({ ...input, plan: id, beforeStep }), /replaced/)
  assert.deepEqual(tree(sibling), original)
})

testWrite('a file with an access control list keeps it, whenever the list was added', () => {
  const root = checkout(web)
  const input = inputs(root)[web]
  const { i32, u64 } = FFIType
  const { symbols } = dlopen('libc.so.6', {
    setxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, u64, i32], returns: i32 },
    removexattr: { args: [FFIType.ptr, FFIType.ptr], returns: i32 },
    getxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, u64], returns: i32 },
  })
  // Version 2, then tag, permissions and ID: owner, one named user, group, mask, others.
  const entries = [
    [1, 6, 0xffffffff],
    [2, 4, 65534],
    [4, 4, 0xffffffff],
    [16, 4, 0xffffffff],
    [32, 4, 0xffffffff],
  ]
  const list = Buffer.alloc(4 + entries.length * 8)
  list.writeUInt32LE(2, 0)
  for (const [index, [tag, permissions, id]] of entries.entries()) {
    list.writeUInt16LE(tag!, 4 + index * 8)
    list.writeUInt16LE(permissions!, 6 + index * 8)
    list.writeUInt32LE(id!, 8 + index * 8)
  }
  const change = (path: string, kind: string, value?: Buffer) => {
    const file = Buffer.from(`${path}\0`)
    const name = Buffer.from(`system.posix_acl_${kind}\0`)
    const result = value
      ? symbols.setxattr(ptr(file), ptr(name), ptr(value), value.length, 0)
      : symbols.removexattr(ptr(file), ptr(name))
    assert.equal(result, 0, `${kind} list on ${path}`)
  }
  const style = join(root, web, 'src/style.css')
  // The mode that this list leaves unchanged.
  chmodSync(style, 0o644)
  const beforeStep = (path: string, step: string) => {
    if (path === 'src/style.css' && step === 'replace') change(style, 'access', list)
  }
  const keeps = (write: () => void) => {
    const before = tree(root)
    assert.throws(write, /src\/style\.css changed; plan again/)
    const name = Buffer.from('system.posix_acl_access\0')
    assert.equal(symbols.getxattr(ptr(Buffer.from(`${style}\0`)), ptr(name), null, 0), list.length)
    assert.equal(tree(root)[`${web}/src/style.css`], before[`${web}/src/style.css`])
    change(style, 'access')
  }
  const refused = (write: () => void) => {
    for (const [path, kind] of [
      [style, 'access'],
      [join(root, web), 'default'],
    ] as const) {
      change(path, kind, list)
      const before = tree(root)
      assert.throws(write, /access control list/)
      assert.deepEqual(tree(root), before)
      change(path, kind)
    }
  }
  const original = tree(root)
  refused(() => applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id }))
  keeps(() =>
    applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id, beforeStep }),
  )
  restoreAndClean(root, web)
  assert.deepEqual(tree(root), original)
  applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  refused(() =>
    restoreIdentity({ checkout: root, app: web, plan: planIdentityRestore(root, web).id }),
  )
  keeps(() => {
    const { id: plan } = planIdentityRestore(root, web)
    restoreIdentity({ checkout: root, app: web, plan, beforeStep })
  })
  restoreAndClean(root, web)
  assert.deepEqual(tree(root), original)

  // A list can also hide the document from someone that its mode lets in.
  const product = sharedProduct()
  change(product.source, 'access', list)
  const before = tree(product.root)
  assert.throws(() => {
    const { id: plan } = planIdentityMigration(product.both[web])
    applyIdentityMigration({ ...product.both[web], plan })
  }, /DESIGN\.md may be readable by fewer accounts/)
  assert.deepEqual(tree(product.root), before)
})

suite.test('adopting a page color through a variable that stays local is a conflict', () => {
  const root = checkout(web, {
    'src/style.css': ':root { --foreground: #0000ff; }\nbody { color: #17212b; }\n',
  })
  const { conflicts } = planIdentityMigration({
    checkout: root,
    app: web,
    target: { document: webTarget },
    decisions: {
      'index.html#title': 'keep',
      'index.html#application-name': 'local',
      'src/style.css#:root --foreground': 'local',
      'src/style.css#body color': 'adopt',
    },
  })
  assert.deepEqual(conflicts, [
    '--foreground: adopt or leave every declaration of the token, not a mix; first remove by hand any that can only stay local',
  ])
})

suite.test(
  'an adopted font that a local identity variable leaves without a value conflicts',
  () => {
    const variable = '@layer branding { :root { --identity-font-sans: Georgia, serif; } }\n'
    const local = 'src/style.css#@layer branding :root --identity-font-sans'
    const id = 'src/style.css#:root --font-sans'
    for (const priority of ['', ' !important']) {
      const root = checkout(web, {
        'src/style.css': `${variable}:root { --font-sans: Verdana, sans-serif${priority}; }\n`,
      })
      const input: MigrationInput = {
        checkout: root,
        app: web,
        target: {
          document: { ...webTarget, tokens: { typography: { sans: ['Arial', 'sans-serif'] } } },
        },
      }
      const names: Record<string, Choice> = {
        'index.html#title': 'keep',
        'index.html#application-name': 'local',
        [local]: 'local',
      }
      const before = tree(root)
      const adopting = { ...input, decisions: { ...names, [id]: 'adopt' as const } }
      const { id: plan, conflicts } = planIdentityMigration(adopting)
      assert.equal(conflicts.length, 1, conflicts.join('\n'))
      assert.match(conflicts[0]!, /^--identity-font-sans: it stays local/)
      assert.throws(() => applyIdentityMigration({ ...adopting, plan }), /unresolved conflicts/)
      assert.deepEqual(tree(root), before)
      // The way out that the message gives.
      const leaving = { ...input, decisions: { ...names, [id]: 'local' as const } }
      assert.deepEqual(planIdentityMigration(leaving).conflicts, [])
    }
  },
)

suite.test('only a declaration for the whole page can be adopted', () => {
  const plan = (style: string, choices: Record<string, Choice>, document: VisualIdentityLayer) => {
    const root = checkout(web, { 'src/style.css': style })
    const input: MigrationInput = {
      checkout: root,
      app: web,
      target: { document },
      decisions: {
        'index.html#title': 'keep',
        'index.html#application-name': 'local',
        ...Object.fromEntries(
          Object.entries(choices).map(([id, choice]) => [`src/style.css#${id}`, choice]),
        ),
      },
    }
    const before = tree(root)
    const result = planIdentityMigration(input)
    if (result.conflicts.length)
      assert.throws(
        () => applyIdentityMigration({ ...input, plan: result.id }),
        /unresolved conflicts/,
      )
    assert.deepEqual(tree(root), before)
    return result
  }
  const arial = { ...webTarget, tokens: { typography: { sans: ['Arial', 'sans-serif'] } } }
  const night: VisualIdentityLayer = {
    displayName: 'Acme',
    modes: { dark: { colors: { background: '#202020' } } },
  }
  const css = ({ generated }: MigrationPlan) => generated['identity.css']!
  const lightBackground = /:root \{[^}]*--background:/
  const darkBackground = /\.dark \{[^}]*--background: #202020/

  // Every kind of scope, state or condition stays in the App, whatever else it declares.
  for (const [selector, token, document] of [
    ['.dark .login', '--background', night],
    ['.login:hover', '--background', night],
    ['html', '--background', night],
    ['@layer base .dark .login', '--background', night],
    ['@media (prefers-color-scheme: dark) :root', '--background', night],
    ['@layer base @media print :root', '--background', night],
    ['.panel', '--font-sans', arial],
    ['.dark', '--font-sans', arial],
    ['@layer base .panel', '--font-sans', arial],
  ] as const) {
    const value = token === '--background' ? '#242424' : 'Verdana, sans-serif'
    const parts = selector.split(/ (?=@)| (?=:root$)|(?<=^@layer base) /)
    const style = `${parts.join(' { ')} { ${token}: ${value}; }${' }'.repeat(parts.length - 1)}\n`
    const id = `${selector} ${token}`
    assert.deepEqual(plan(style, { [id]: 'adopt' }, document).conflicts, [
      `src/style.css#${id}: "adopt" is not one of local`,
    ])
    const local = plan(style, { [id]: 'local' }, document)
    assert.deepEqual(local.conflicts, [])
    assert.ok(local.edits.every(({ after }) => after.includes(`${token}: ${value}`)))
    if (token === '--background') assert.doesNotMatch(css(local), lightBackground)
  }

  // The sign-in page keeps its own light fallback.
  const login =
    '.dark .login { --background: #242424; }\n.login { color: #fff; background-color: var(--background, #1a1a1a); }\n'
  const signIn = plan(login, { '.dark .login --background': 'local', custom: 'local' }, night)
  assert.deepEqual(signIn.conflicts, [])
  assert.match(css(signIn), darkBackground)
  assert.doesNotMatch(css(signIn), lightBackground)

  // A panel cannot be adopted beside a font that another scope keeps either.
  const fonts = plan(
    '@layer base { .sidebar { --font-sans: Georgia, serif; } }\n.panel { --font-sans: Verdana; }\n',
    { '@layer base .sidebar --font-sans': 'local', '.panel --font-sans': 'adopt' },
    arial,
  )
  assert.deepEqual(fonts.conflicts, [
    'src/style.css#.panel --font-sans: "adopt" is not one of local',
  ])

  // The whole page still adopts, in a layer or with !important, and dark mode adds no light value.
  for (const [style, id] of [
    ['.dark { --background: #242424; }', '.dark --background'],
    ['@layer base { .dark { --background: #242424; } }', '@layer base .dark --background'],
    ['.dark { --background: #242424 !important; }', '.dark --background'],
  ] as const) {
    const result = plan(`${style}\n`, { [id]: 'adopt' }, night)
    assert.deepEqual(result.conflicts, [])
    assert.ok(result.edits.every(({ after }) => !after.includes('#242424')))
    assert.match(css(result), darkBackground)
    assert.doesNotMatch(css(result), lightBackground)
  }
  for (const [style, id] of [
    ['@layer base { :root { --font-sans: Verdana; } }', '@layer base :root --font-sans'],
    ['@theme { --font-sans: Verdana; }', '@theme --font-sans'],
    [':root { --font-sans: Verdana !important; }', ':root --font-sans'],
  ] as const) {
    const result = plan(`${style}\n`, { [id]: 'adopt' }, arial)
    assert.deepEqual(result.conflicts, [])
    assert.ok(result.edits.every(({ after }) => !after.includes('Verdana')))
    assert.match(css(result), /--identity-font-sans:\s+['"]?Arial/)
  }

  // The App sets the variable after the identity, so its own font would win.
  for (const selector of [':root', 'body']) {
    const { conflicts } = plan(
      `${selector} { --identity-font-sans: Georgia, serif; }\nbody { font-family: Verdana, sans-serif; }\n`,
      { custom: 'local', 'body font-family': 'adopt' },
      arial,
    )
    assert.equal(conflicts.length, 1, conflicts.join('\n'))
    assert.match(conflicts[0]!, /^--identity-font-sans: it stays local/)
  }
})

suite.test('an identity variable left local where the identity would win is not projected', () => {
  const variable = ':root { --identity-font-sans: Georgia, serif; }'
  const page = 'body { font-family: var(--identity-font-sans); }\n'
  const early = {
    'index.html': '<title>Acme</title><script type="module" src="/src/main.ts"></script>',
  }
  for (const [id, files] of [
    ['@layer branding :root', { 'src/style.css': `@layer branding { ${variable} }\n${page}` }],
    [
      ':root',
      {
        'src/early.css': variable,
        'src/style.css': `@import "./early.css";\n@import "@kit/ui/base.css";\n${page}`,
      },
    ],
  ] as const) {
    const path = id === ':root' ? 'src/early.css' : 'src/style.css'
    const { conflicts, generated } = planIdentityMigration({
      checkout: checkout(web, { ...early, ...files }),
      app: web,
      target: {
        document: { ...webTarget, tokens: { typography: { sans: ['Arial', 'sans-serif'] } } },
      },
      decisions: { 'index.html#title': 'keep', [`${path}#${id} --identity-font-sans`]: 'local' },
    })
    assert.deepEqual(conflicts, [])
    assert.doesNotMatch(generated['identity.css']!, /font-sans/)
    assert.match(generated['identity.css']!, /--foreground: #0f172a/)
  }
})

suite.test('imports from the App root are followed in load order', () => {
  const plan = planIdentityMigration({
    checkout: checkout(web, {
      'src/main.ts': "import '/src/theme.ts'\n",
      'src/theme.ts': "import '/src/style.css'\n",
      'src/style.css': '@import "/src/base.css";\n:root { --radius: 1rem; }\n',
      'src/base.css': ':root { --ring: #136f63; }\n',
    }),
    app: web,
    decisions: { 'index.html#title': 'keep', 'index.html#application-name': 'local' },
  })
  assert.deepEqual(plan.conflicts, [])
  assert.doesNotMatch(plan.notices.join('\n'), /not loaded|not inventoried/)
  assert.deepEqual(
    plan.items.filter(({ token }) => token).map(({ id, choice }) => [id, choice]),
    [
      ['src/base.css#:root --ring', 'keep'],
      ['src/style.css#:root --radius', 'keep'],
    ],
  )
  assert.ok(plan.edits.some(({ after }) => after.includes('visual-identity/identity.css')))
})

suite.test('a logo in src/ and a font shorthand wait for the owner', () => {
  const root = checkout(web, {
    'src/main.ts':
      "import './style.css'\nimport logo from './assets/logo.svg'\nconsole.log(logo)\n",
    'src/assets/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
    'src/style.css':
      'body { font: 16px Georgia, serif; }\np { font: inherit; }\na { font: 1rem var(--mine); }\n',
  })
  const { items, conflicts } = planIdentityMigration({ checkout: root, app: web })
  assert.match(conflicts.join('\n'), /^src\/assets\/logo\.svg#logo: decide local/m)
  assert.match(conflicts.join('\n'), /^src\/style\.css#custom: decide local/m)
  assert.equal(
    items.find(({ id }) => id === 'src/style.css#custom')?.source,
    '1 font: 16px Georgia, serif',
  )
})

const otherGroup = process.getgroups?.().find((group) => group !== process.getgid?.())
/** Run with a known access for new files, whatever the account that runs the tests has. */
function withUmask(mask: number, run: () => void) {
  const previous = process.umask(mask)
  try {
    run()
  } finally {
    process.umask(previous)
  }
}

suite.test('a source admits readers only with the owner and group of a new file', () => {
  const made = { uid: 1000, gid: 100, mode: 0o100640 }
  const file = (change: Partial<typeof made>) => admitsReaders({ ...made, ...change }, made, 'file')
  const directory = (change: Partial<typeof made>) =>
    admitsReaders({ ...made, ...change }, made, 'directory')
  assert.equal(file({}), true)
  assert.equal(file({ mode: 0o100644 }), true)
  assert.equal(file({ mode: 0o100600 }), false)
  // The owner bits, not the group bits, decide for the owner.
  assert.equal(file({ mode: 0o100040 }), false)
  assert.equal(file({ uid: 1001, mode: 0o100040 }), false)
  assert.equal(file({ uid: 1001, mode: 0o100644 }), false)
  assert.equal(file({ gid: 101, mode: 0o100644 }), false)
  assert.equal(directory({ mode: 0o40750 }), true)
  assert.equal(directory({ mode: 0o40700 }), false)
  assert.equal(directory({ gid: 101, mode: 0o40755 }), false)
})

testWrite('a private source replaced by a public one is not published', () => {
  withUmask(0o022, () => {
    const title = (root: string) => join(root, web, 'index.html')
    for (const [of, from, to] of [
      [({ source }: SharedProduct) => source, '#0f172a', '#135955'],
      [({ root }: SharedProduct) => title(root), '<title>', '<title>New '],
    ] as const) {
      const product = sharedProduct()
      const path = of(product)
      const secret = readFileSync(path, 'utf8')
      assert.ok(secret.includes(from))
      chmodSync(path, 0o600)
      const input = product.both[web]
      const { id: plan } = planIdentityMigration(input)
      const steps: string[] = []
      const beforeStep = (_: string, step: string) => {
        steps.push(step)
        const next = join(dirname(path), '.next')
        writeFileSync(next, secret.replace(from, to), { mode: 0o644 })
        renameSync(next, path)
      }
      assert.throws(
        () => applyIdentityMigration({ ...input, plan, beforeStep }),
        /(?:DESIGN\.md|index\.html) changed; plan again/,
      )
      assert.deepEqual(steps, ['publish'])
      assert.equal(existsSync(join(product.root, web, generatedPath)), false)
      assert.equal(readFileSync(path, 'utf8'), secret.replace(from, to))
    }
  })
})

testWrite('a reused source that fewer accounts can read is refused before any write', () => {
  const refused = ({ root, both }: SharedProduct, path: string, app: LegacyName = web) => {
    const before = tree(root)
    const { id: plan, conflicts } = planIdentityMigration(both[app])
    assert.deepEqual(conflicts, [])
    assert.throws(
      () => applyIdentityMigration({ ...both[app], plan }),
      (error: Error) => error.message.includes(`${path} may be readable by fewer accounts`),
    )
    assert.deepEqual(tree(root), before)
  }
  const accepted = ({ root, both }: SharedProduct) => {
    const before = tree(root)
    applyIdentityMigration({ ...both[web], plan: planIdentityMigration(both[web]).id })
    restoreAndClean(root, web)
    assert.deepEqual(tree(root), before)
  }
  withUmask(0o022, () => {
    const product = sharedProduct()
    for (const [path, open] of [
      [designPath, 0o644],
      [dirname(designPath), 0o755],
      // The title that this App keeps comes from here.
      [`${web}/index.html`, 0o644],
    ] as const) {
      const file = join(product.root, path)
      for (const mode of [open & 0o700, open & 0o750]) {
        chmodSync(file, mode)
        refused(product, path === dirname(designPath) ? designPath : path)
      }
      chmodSync(file, open)
    }
    // So does the radius that this one keeps, in a stylesheet.
    const tokens = `${consoleApp}/src/identity/tokens.css`
    chmodSync(join(product.root, tokens), 0o600)
    refused(product, tokens, consoleApp)
    // A private App hides the generated files as well.
    chmodSync(join(product.root, web), 0o700)
    accepted(product)
  })
  withUmask(0o027, () => {
    const product = sharedProduct()
    accepted(product)
    chmodSync(product.source, 0o600)
    refused(product, designPath)
    if (otherGroup === undefined) return
    chownSync(product.source, process.getuid!(), otherGroup)
    for (const mode of [0o640, 0o644]) {
      chmodSync(product.source, mode)
      refused(product, designPath)
    }
  })
  withUmask(0o077, () => accepted(sharedProduct()))
})

await testWrite(
  'a private file that gives no value does not restrict the generated styles',
  async () => {
    const root = checkout(web, { 'public/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n' })
    const base = inputs(root)[web]
    const input = {
      ...base,
      decisions: { ...webChoices, 'public/logo.svg#logo': 'local' as const },
    }
    const mode = (path: string) => lstatSync(join(root, web, path)).mode & 0o777
    chmodSync(join(root, web, 'public/logo.svg'), 0o600)
    // Every value of this one is adopted or stays local; it keeps its own access.
    chmodSync(join(root, web, 'src/style.css'), 0o600)
    withUmask(0o022, () => {
      applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
    })
    assert.equal(mode(generatedPath), 0o755)
    for (const name of ['identity.css', 'identity.json'])
      assert.equal(mode(`${generatedPath}/${name}`), 0o644, name)
    assert.equal(mode(`${generatedPath}/migration.json`), 0o600)
    assert.equal(mode('src/style.css'), 0o600)
    assert.equal(mode('public/logo.svg'), 0o600)
    const { css } = await build(root, web)
    assert.match(css, /--foreground:#0f172a/)
  },
)
;(otherGroup === undefined ? skip : testWrite)(
  'a file of another group is refused, or keeps its group when that changes meanwhile',
  () => {
    const root = checkout(web)
    const input = inputs(root)[web]
    const style = join(root, web, 'src/style.css')
    const group = (id: number) => chownSync(style, process.getuid!(), id)
    const own = lstatSync(style).gid
    const original = tree(root)
    const apply = (beforeStep?: (path: string, step: string) => void) =>
      applyIdentityMigration({
        ...input,
        plan: planIdentityMigration(input).id,
        ...(beforeStep ? { beforeStep } : {}),
      })
    const restore = (beforeStep?: (path: string, step: string) => void) =>
      restoreIdentity({
        checkout: root,
        app: web,
        plan: planIdentityRestore(root, web).id,
        ...(beforeStep ? { beforeStep } : {}),
      })
    const late = (path: string, step: string) => {
      if (path === 'src/style.css' && step === 'replace') group(otherGroup!)
    }
    for (const write of [apply, restore]) {
      const before = tree(root)
      group(otherGroup!)
      assert.throws(() => write(), /src\/style\.css belongs to another user or group/)
      assert.deepEqual(tree(root), before)
      assert.equal(lstatSync(style).gid, otherGroup)
      group(own)
      assert.throws(() => write(late), /src\/style\.css changed; plan again/)
      assert.equal(lstatSync(style).gid, otherGroup)
      assert.equal(tree(root)[`${web}/src/style.css`], before[`${web}/src/style.css`])
      group(own)
      if (write === apply) {
        restoreAndClean(root, web)
        apply()
      }
    }
    restoreAndClean(root, web)
    assert.deepEqual(tree(root), original)
  },
)

await testWrite('a restoration killed part-way still builds and can be resumed', async () => {
  const root = aliasedApp()
  const input = inputs(root)[web]
  await build(root, web)
  const original = tree(root)
  applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  const { id: plan } = planIdentityRestore(root, web)
  const child = `
    import { restoreIdentity } from ${JSON.stringify(join(import.meta.dir, 'apply.ts'))}
    restoreIdentity({ ...JSON.parse(process.env.INPUT), beforeStep(path) {
      if (path === 'src/style.css') process.kill(process.pid, 'SIGKILL')
    } })`
  const env = { ...process.env, INPUT: JSON.stringify({ checkout: root, app: web, plan }) }
  const killed = spawnSync(process.execPath, ['--no-env-file', '-e', child], { env })
  assert.equal(killed.signal, 'SIGKILL', String(killed.stderr))
  assert.match((await build(root, web)).css, /--foreground:#0f172a/)
  const [scratch] = leftovers(join(root, web))
  assert.throws(() => planIdentityRestore(root, web), /interrupted run/)
  assert.throws(() => planIdentityMigration(input), /interrupted run/)
  rmSync(join(root, web, scratch!), { recursive: true })
  restoreAndClean(root, web)
  assert.deepEqual(tree(root), original)
})

testWrite('restoration refuses to discard later work or follow an altered record', () => {
  const root = checkout(web)
  const input = inputs(root)[web]
  applyIdentityMigration({ ...input, plan: planIdentityMigration(input).id })
  const { id } = planIdentityRestore(root, web)
  for (const path of ['src/style.css', 'src/visual-identity/identity.css']) {
    const file = join(root, web, path)
    const content = readFileSync(file)
    writeFileSync(file, `${content}/* later */\n`)
    const before = tree(root)
    assert.throws(() => restoreIdentity({ checkout: root, app: web, plan: id }), /changed/)
    const { id: current, conflicts } = planIdentityRestore(root, web)
    assert.deepEqual(conflicts, [`${path}: edited since the migration`])
    assert.throws(() => restoreIdentity({ checkout: root, app: web, plan: current }), /cannot/)
    assert.deepEqual(tree(root), before)
    writeFileSync(file, content)
  }
  const added = join(root, web, 'src/visual-identity/mine.css')
  writeFileSync(added, '')
  assert.match(planIdentityRestore(root, web).conflicts.join(), /mine\.css/)
  rmSync(added)
  const recordFile = join(root, web, 'src/visual-identity/migration.json')
  const record = readFileSync(recordFile, 'utf8')
  const parsed = JSON.parse(record)
  for (const altered of [
    record.replace('"path": "index.html"', '"path": "src/../../../escape"'),
    record.replace(/"original": "...../, '"original": "AAAAA'),
    // The rest of the record is still valid, and would restore only a part of the App.
    `${JSON.stringify({ ...parsed, edits: parsed.edits.slice(1) }, null, 2)}\n`,
    JSON.stringify(parsed),
    '{}',
  ]) {
    writeFileSync(recordFile, altered)
    const before = tree(root)
    assert.throws(() => planIdentityRestore(root, web), /invalid|readable/)
    assert.throws(() => restoreIdentity({ checkout: root, app: web, plan: id }), /invalid|readable/)
    assert.deepEqual(tree(root), before)
  }
})

testWrite('the command prints a plan by default and writes only with its ID', () => {
  const root = checkout(consoleApp)
  cpSync(join(kit, 'scripts/kit'), join(root, 'scripts/kit'), { recursive: true })
  for (const name of ['packages', 'node_modules']) symlinkSync(join(kit, name), join(root, name))
  const document = join(root, designPath)
  mkdirSync(join(root, 'config/product/identity'), { recursive: true })
  writeFileSync(document, '---\nname: Northstar\nshadows: {}\n---\n')
  const decisions = join(temp, 'decisions.json')
  writeFileSync(
    decisions,
    JSON.stringify({
      'src/identity/identity.ts#name': 'adopt',
      'src/admin.css#.admin --primary': 'local',
    }),
  )
  const cli = (...args: string[]) =>
    run(process.execPath, [join(root, 'scripts/kit/identity-migration/cli.ts'), ...args], {
      cwd: temp,
    })
  const migrate = ['migrate', consoleApp, '--document', document, '--decisions', decisions]
  const before = tree(join(root, consoleApp))
  const planned = cli(...migrate)
  assert.equal(planned.code, 0, planned.stderr)
  assert.match(planned.stdout, /- {3}name: 'Acme Console',\n {2}\+ {3}name: 'Northstar',/)
  assert.deepEqual(tree(join(root, consoleApp)), before)
  const id = /^plan (\w+)$/m.exec(planned.stdout)![1]!
  assert.equal(cli(...migrate, '--plan', 'f'.repeat(64)).code, 1)
  assert.deepEqual(tree(join(root, consoleApp)), before)
  assert.match(planned.stdout, /^notice config\/product\/identity\/DESIGN\.md: .*shadows/m)
  const source = readFileSync(document)
  writeFileSync(document, '---\nname: Southstar\n---\n')
  assert.match(cli(...migrate, '--plan', id).stderr, /plan again/)
  writeFileSync(document, source)
  assert.deepEqual(tree(join(root, consoleApp)), before)
  assert.match(cli(...migrate, '--plan', id).stdout, /migrated\n$/)
  assert.match(cli(...migrate).stdout, /^unchanged; already migrated\n/)
  const css = projection(root, consoleApp, 'identity.css')
  const generated = readFileSync(css)
  writeFileSync(css, `${generated}/* mine */\n`)
  const repeat = cli(...migrate)
  assert.equal(repeat.code, 1)
  assert.doesNotMatch(repeat.stdout, /unchanged/)
  assert.match(repeat.stderr, /identity\.css changed/)
  assert.equal(readFileSync(css, 'utf8'), `${generated}/* mine */\n`)
  writeFileSync(css, generated)
  const cleanup = /src\/visual-identity; delete it yourself once no file uses it/
  assert.match(planned.stdout, cleanup)
  const proposal = cli('restore', consoleApp).stdout
  assert.match(proposal, cleanup)
  const restore = /^plan (\w+)$/m.exec(proposal)![1]!
  assert.match(cli('restore', consoleApp, '--plan', restore).stdout, /restored\n$/)
  assert.match(cli(...migrate).stderr, /delete it yourself once no file uses it/)
  rmSync(join(root, consoleApp, generatedPath), { recursive: true })
  assert.deepEqual(tree(join(root, consoleApp)), before)
  assert.equal(cli(...migrate).code, 0)
})

rmSync(temp, { recursive: true, force: true })
await suite.finish()
