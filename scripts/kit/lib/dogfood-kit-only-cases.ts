import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  dayIn,
  type Fixture,
  kitIdentity,
  productIdentity,
  requireCase,
  write,
  writeExceptions,
  writeInheritance,
  zonesFile,
} from './dogfood-fixture'
import { productManifest } from './kit-only.ts'

const kept = 'scripts/kit/keep-me.ts'
const internal = 'keep:me'
const required = 'stay:me'
const policy = { files: [kept], scripts: [internal] }

async function refuse(f: Fixture, tree: string, label: string, needle: string) {
  const run = await f.zero(tree, label.startsWith('kit ') ? kitIdentity : productIdentity)
  requireCase(run.code !== 0 && run.out.includes(needle), label, run.out)
}

export async function kitOnlyCases(f: Fixture, work: string) {
  const old = join(work, 'old')
  await f.seedKit(old)
  const bare = await f.zero(old, kitIdentity)
  requireCase(bare.code === 0, 'kit without kit_only must stay unchanged', bare.out)
  writeInheritance(old, await f.git(old, 'rev-parse', 'HEAD'))
  await f.commit(old, 'chore: pin inheritance')
  const unchanged = await f.zero(old, productIdentity)
  requireCase(unchanged.code === 0, 'old pin with no kit_only must stay unchanged', unchanged.out)

  const tree = join(work, 'policy')
  await f.seedKit(tree)
  const zones = JSON.parse(readFileSync(join(tree, zonesFile), 'utf8'))
  zones.kit_only = policy
  const manifest = { name: 'kit', scripts: { [internal]: 'true', [required]: 'true' } }
  write(tree, zonesFile, `${JSON.stringify(zones, null, 2)}\n`)
  write(tree, kept, 'export {}\n')
  write(tree, 'package.json', `${JSON.stringify(manifest, null, 2)}\n`)
  await f.commit(tree, 'chore: kit-only policy')
  const complete = await f.zero(tree, kitIdentity)
  requireCase(complete.code === 0, 'kit must accept a complete kit_only set', complete.out)
  rmSync(join(tree, kept))
  await refuse(
    f,
    tree,
    'kit must refuse a missing kit_only file',
    `kit_only file missing from disk: ${kept}`,
  )
  await f.git(tree, 'checkout', '-q', '--', kept)
  write(
    tree,
    'package.json',
    `${JSON.stringify(
      { name: 'kit', scripts: { 'Keep:me': 'true', [required]: 'true' } },
      null,
      2,
    )}\n`,
  )
  await refuse(
    f,
    tree,
    'kit must refuse a different-case kit_only script',
    `kit_only script missing from disk: ${internal}`,
  )
  await f.git(tree, 'checkout', '-q', '--', 'package.json')
  const broken = { ...zones, kit_only: { files: ['README.md'], scripts: [internal] } }
  write(tree, zonesFile, `${JSON.stringify(broken, null, 2)}\n`)
  await refuse(f, tree, 'kit must refuse malformed kit_only', 'invalid kit_only in worktree')
  await f.git(tree, 'checkout', '-q', '--', zonesFile)

  const base = await f.git(tree, 'rev-parse', 'HEAD')
  const projected = productManifest(readFileSync(join(tree, 'package.json'), 'utf8'), policy)
  rmSync(join(tree, kept))
  write(tree, 'package.json', projected)
  writeInheritance(tree, base)
  await f.commit(tree, 'chore: pin inheritance')
  const product = await f.zero(tree, productIdentity)
  requireCase(
    product.code === 0,
    'canonical projection must pass without an exception',
    product.out,
  )

  write(tree, kept, 'export {}\n')
  await refuse(
    f,
    tree,
    'a kit_only file on disk must fail',
    `kit_only file reappeared in disk: ${kept}`,
  )
  await f.git(tree, 'add', '--', kept)
  await refuse(
    f,
    tree,
    'a kit_only file in the index must fail',
    `kit_only file reappeared in index, disk: ${kept}`,
  )
  await f.commit(tree, 'chore: reintroduce kit_only file')
  await refuse(
    f,
    tree,
    'a kit_only file in HEAD must fail',
    `kit_only file reappeared in HEAD, index, disk: ${kept}`,
  )

  const retained = JSON.parse(projected) as { scripts: Record<string, string> }
  retained.scripts[internal] = 'true'
  write(tree, 'package.json', `${JSON.stringify(retained, null, 2)}\n`)
  await refuse(
    f,
    tree,
    'a retained kit_only script must fail',
    `kit_only script retained in disk: ${internal}`,
  )
  delete retained.scripts[internal]
  delete retained.scripts[required]
  write(tree, 'package.json', `${JSON.stringify(retained, null, 2)}\n`)
  await refuse(
    f,
    tree,
    'dropping a required script must fail',
    `required package.json script dropped in disk: ${required}`,
  )
  write(tree, 'package.json', projected)
  rmSync(join(tree, 'README.md'))
  const other = await f.zero(tree, productIdentity)
  requireCase(
    other.code !== 0 &&
      other.out.includes('FORBIDDEN README.md') &&
      other.out.includes(`kit_only file reappeared in HEAD, index, disk: ${kept}`),
    'deleting a required file must stay FORBIDDEN beside a kit_only failure',
    other.out,
  )

  const smaller = JSON.parse(readFileSync(join(tree, zonesFile), 'utf8')) as {
    kit_only: { files: string[]; scripts: string[] }
  }
  smaller.kit_only = { files: ['scripts/kit/other-me.ts'], scripts: [internal] }
  write(tree, zonesFile, `${JSON.stringify(smaller, null, 2)}\n`)
  const roster = await f.zero(tree, productIdentity)
  requireCase(
    roster.code !== 0 &&
      roster.out.includes('kit_only policy differs from inherited pin (worktree)') &&
      roster.out.includes(`kit_only file reappeared in HEAD, index, disk: ${kept}`),
    'a mutated roster must not escape the inherited pin',
    roster.out,
  )
  await f.git(tree, 'checkout', '-q', '--', zonesFile)
  writeExceptions(tree, ['package.json', dayIn(30)])
  const excused = JSON.parse(projected) as { scripts: Record<string, string> }
  excused.scripts[internal] = 'true'
  delete excused.scripts[required]
  write(tree, 'package.json', `${JSON.stringify(excused, null, 2)}\n`)
  const waived = await f.zero(tree, productIdentity)
  requireCase(
    waived.code !== 0 &&
      waived.out.includes('OK  package.json') &&
      waived.out.includes(`kit_only script retained in disk: ${internal}`) &&
      waived.out.includes(`required package.json script dropped in disk: ${required}`),
    'an exception must not restore a kit command or drop a required script',
    waived.out,
  )
  console.log('dogfood kit-only: absence, projection, roster and kit refusal')
}
