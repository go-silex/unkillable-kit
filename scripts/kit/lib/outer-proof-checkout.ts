import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ZONES_FILE } from './kit-apps.ts'
import { declareOmission } from './omission-fixture.ts'

const apps = ['example-web', 'mcp-example', 'starter-api', 'starter-web']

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
  const path = join(tree, ZONES_FILE)
  const zones = readFileSync(path, 'utf8')
  // Keep the rest of the checked-in policy byte-for-byte, including formatter layout.
  const field = /^([ \t]*"omittable_apps": )\[[^\]]*\]/m
  if (!field.test(zones)) throw new Error(`${ZONES_FILE}: cannot find the test allowlist field`)
  const list = apps.map((app) => JSON.stringify(app)).join(', ')
  writeFileSync(path, zones.replace(field, `$1[${list}]`))
  const kit = commit('test: allow omission of the tranche 1 Kit Apps')
  declareOmission(tree, kit, apps)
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
