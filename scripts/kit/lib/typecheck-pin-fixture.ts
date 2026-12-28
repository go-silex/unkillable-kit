import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fixtureGit } from '../lock-provenance/test-base.fixture'

export const installedPin = `bun@${Bun.version}`
const oldPin = 'bun@0.0.1'

type AssertReference = (
  name: string,
  expected: number,
  markers: string,
  tree: string,
  caseEnv?: NodeJS.ProcessEnv,
) => void

/**
 * Give `tree` the reference with its runtime imports, and a history whose merge-base with
 * origin/HEAD has another Bun pin. Commits carry only a root manifest, not the checked-out files.
 */
export function typecheckPinFixture(tree: string, scratch: string, env: NodeJS.ProcessEnv) {
  for (const file of [
    'typecheck-reference.ts',
    'lib/bun-check-flags.ts',
    'resolve-tree-identity.ts',
    'lock-provenance/git-base.ts',
    'lib/jsonc-strict.ts',
  ]) {
    const target = join(tree, 'scripts/kit', file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(import.meta.dir, '..', file), target)
  }
  const { git } = fixtureGit(tree)
  git('init', '-q')

  let commits = 0
  const commit = (manifest: string, ...parents: string[]) => {
    const source = join(scratch, 'base-package.json')
    writeFileSync(source, manifest)
    const blob = git('hash-object', '-w', source)
    git('update-index', '--add', '--cacheinfo', `100644,${blob},package.json`)
    // The counter keeps otherwise identical sibling commits distinct.
    const links = parents.flatMap((parent) => ['-p', parent])
    return git('commit-tree', git('write-tree'), '-m', `fixture ${++commits}`, ...links)
  }
  const pinned = (packageManager: string, ...parents: string[]) =>
    commit(JSON.stringify({ packageManager }), ...parents)
  const setHead = (rev: string) => git('update-ref', 'HEAD', rev)
  const setOriginHead = (rev: string) => git('update-ref', 'refs/remotes/origin/HEAD', rev)

  // HEAD changed the pin two commits ago; the merge-base with origin/HEAD still has the old one.
  const old = pinned(oldPin)
  const bumped = pinned(installedPin, old)
  const head = pinned(installedPin, bumped)
  const mainTip = pinned(installedPin, old)
  setHead(head)
  setOriginHead(mainTip)

  /** Expects a Kit origin; leaves the origin, history and root manifest as it found them. */
  function testPinComparison(
    assertReference: AssertReference,
    diagnostics: string,
    writeRootPin: (packageManager?: string) => void,
  ) {
    const pushEnv = (before: string) => {
      const event = join(scratch, `push-${before}.json`)
      writeFileSync(event, JSON.stringify({ before }))
      return { ...env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event }
    }
    const skipped = 'typecheck-reference: skipped (Bun pin unchanged\n!error TS'

    // The local merge-base has the old pin here, so only the GitHub base can allow a skip.
    assertReference(
      'push skips when event.before has the same pin',
      0,
      skipped,
      tree,
      pushEnv(bumped),
    )
    const merge = pinned(installedPin, bumped, pinned(oldPin, old))
    setHead(merge)
    assertReference('pull request skips on the merge first parent pin', 0, skipped, tree, {
      ...env,
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_SHA: merge,
    })
    setHead(head)

    // origin/HEAD moved past HEAD with another pin, so their merge-base is HEAD itself.
    setOriginHead(pinned(oldPin, head))
    assertReference('local run skips on the merge-base pin', 0, skipped, tree)

    const origin = git('remote', 'get-url', 'origin')
    git('remote', 'set-url', 'origin', 'https://github.com/example/unclassifiable.git')
    assertReference(
      'unclassifiable tree still checks both projects',
      1,
      `${diagnostics}\ntree classification failed; running reference:\ncannot classify repo`,
      tree,
    )
    git('remote', 'set-url', 'origin', origin)

    // Each remaining base would be skipped by a fallback to HEAD^ or to the local merge-base.
    assertReference(
      'push compares a pin changed before its last commit',
      1,
      diagnostics,
      tree,
      pushEnv(old),
    )
    for (const [name, manifest] of [
      ['an unparseable manifest', '{'],
      ['no pin', '{}'],
      ['a malformed pin', '{"packageManager":"bun@latest"}'],
    ] as const) {
      const caseEnv = pushEnv(commit(manifest))
      assertReference(`base with ${name} still compares`, 1, diagnostics, tree, caseEnv)
    }
    git('update-ref', '-d', 'refs/remotes/origin/HEAD')
    assertReference('missing comparison base still compares', 1, diagnostics, tree)
    setOriginHead(mainTip)

    writeRootPin('bun@0.0.2')
    assertReference(
      'new pin without the matching Bun cannot succeed',
      2,
      'run with the pinned Bun\n!error TS',
      tree,
    )
    writeRootPin()
  }

  return { git, testPinComparison }
}
