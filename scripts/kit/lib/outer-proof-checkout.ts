import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseKitRoster, ZONES_FILE } from './kit-apps.ts'
import { declareOmission } from './omission-fixture.ts'

export function createOmittedProduct(source: string, tree: string, env: NodeJS.ProcessEnv) {
  const gitEnv = { ...env }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
  const commit = (message: string) => {
    git(tree, 'add', '-A')
    git(
      tree,
      '-c',
      'user.name=Kit Fixture',
      '-c',
      'user.email=kit-fixture@example.com',
      'commit',
      '--allow-empty',
      '-m',
      message,
    )
    return git(tree, 'rev-parse', 'HEAD')
  }
  const head = git(source, 'rev-parse', 'HEAD')
  // Every hosted producer and the no-install join reproduce the same fixture commits.
  const date = `@${git(source, 'show', '-s', '--format=%ct', head)} +0000`
  gitEnv.GIT_AUTHOR_DATE = date
  gitEnv.GIT_COMMITTER_DATE = date
  git(source, 'clone', '--shared', '--no-checkout', source, tree)
  git(tree, 'switch', '--detach', head)
  git(tree, 'remote', 'set-url', 'origin', `https://github.com/${env.GITHUB_REPOSITORY}.git`)
  // The proof omits exactly the shipped allowlist, so no App joins it unproven (ADR-0027 D2).
  const apps = parseKitRoster(readFileSync(join(tree, ZONES_FILE), 'utf8')).omittable
  if (!apps.length) throw new Error(`${ZONES_FILE}: omittable_apps is empty; nothing to prove`)
  declareOmission(tree, head, apps)
  // This Product carries the inherited CI only; its own workflow list is empty.
  writeFileSync(join(tree, 'config/product/deploy-gate.json'), '{ "workflows": [] }\n')
  const stackPath = join(tree, '.dev/stack.yml')
  const stack = readFileSync(stackPath, 'utf8')
    .replace(/^name: .+$/m, 'name: example-product')
    .replace(/^ {2}component: .+$/m, '  component: example-product')
    .replace(/^ {2}path: apps\/example-api$/m, '  path: apps/example-product-api')
    .replace(/^frontend:\n(?:^ .*\n)+/m, 'frontend: null\n')
  // The stack contract declares names and paths; this fixture enrolls no extra workspaces.
  writeFileSync(stackPath, stack)
  return commit('test: omit the tranche 1 Kit Apps in a Product')
}
