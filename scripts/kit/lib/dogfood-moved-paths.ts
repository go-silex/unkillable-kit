import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  dayIn,
  type Fixture,
  productIdentity,
  requireCase,
  write,
  writeExceptions,
  writeInheritance,
} from './dogfood-fixture'

const source = 'packages/moved/kept.ts'
const destination = 'packages/moved/relocated.ts'
const outside = 'apps/acme-web/kept.ts'

/**
 * A protected rename is a deletion plus an addition. Each endpoint needs its own
 * exception; listing only the destination would let a destination exception pass.
 */
export async function movedPathCases(f: Fixture, work: string): Promise<void> {
  await f.seedKit(work)
  await f.git(work, 'config', 'diff.renames', 'true')
  write(work, source, 'export const kept = true\n')
  await f.commit(work, 'chore: inherited movable file')
  const base = await f.git(work, 'rev-parse', 'HEAD')
  writeInheritance(work, base)
  await f.commit(work, 'chore: pin inheritance')
  const pin = await f.git(work, 'rev-parse', 'HEAD')
  await expectMove(f, work, 'inherited file before a move is not a divergence', undefined, [], [])

  async function atPin(): Promise<void> {
    await f.git(work, 'reset', '--hard', pin)
    await f.git(work, 'clean', '-fd')
  }

  async function move(to: string, commit: boolean): Promise<void> {
    await atPin()
    mkdirSync(join(work, dirname(to)), { recursive: true })
    await f.git(work, 'mv', source, to)
    if (commit) await f.commit(work, 'chore: move a protected file')
  }

  await move(destination, true)
  writeExceptions(work, [destination, dayIn(30)])
  await expectMove(
    f,
    work,
    'destination exception does not cover the deleted source',
    source,
    [destination],
    [source],
  )

  await move(destination, true)
  writeExceptions(work, [source, dayIn(30)])
  await expectMove(
    f,
    work,
    'source exception stays active and does not cover the destination',
    destination,
    [source],
    [source],
  )

  await move(destination, true)
  writeExceptions(work, [source, dayIn(30)], [destination, dayIn(30)])
  await expectMove(
    f,
    work,
    'each renamed endpoint declared is accepted',
    undefined,
    [source, destination],
    [source, destination],
  )

  await move(destination, false)
  writeExceptions(work, [destination, dayIn(30)])
  await expectMove(
    f,
    work,
    'staged rename still requires an exception for the deleted source',
    source,
    [destination],
    [source],
  )

  await move(outside, true)
  const movedOut = await f.zero(work, productIdentity)
  requireCase(
    movedOut.code === 1 &&
      movedOut.out.includes(`FORBIDDEN ${source}`) &&
      !movedOut.out.includes(`FORBIDDEN ${outside}`),
    'rename out of a protected path stays forbidden on the source only',
    movedOut.out,
  )
  console.log(
    'dogfood moved paths: rename out of a protected path stays forbidden on the source only',
  )
}

async function expectMove(
  f: Fixture,
  work: string,
  label: string,
  forbidden: string | undefined,
  ok: string[],
  notStale: string[],
): Promise<void> {
  const { code, out } = await f.zero(work, productIdentity)
  const want = forbidden === undefined ? 0 : 1
  requireCase((code === 0) === (want === 0), `${label} (want rc=${want}, got ${code})`, out)
  if (forbidden !== undefined) {
    requireCase(
      out.includes(`FORBIDDEN ${forbidden}`),
      `${label}: missing FORBIDDEN ${forbidden}`,
      out,
    )
  }
  for (const path of ok) {
    requireCase(out.includes(`OK  ${path}`), `${label}: missing OK ${path}`, out)
  }
  for (const path of notStale) {
    requireCase(!out.includes(`STALE ${path}`), `${label}: unexpected STALE ${path}`, out)
  }
  console.log(`dogfood moved paths: ${label}`)
}
