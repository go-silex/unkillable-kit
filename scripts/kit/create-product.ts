// Materialize a Product in a fresh, dedicated clone. Never creates or pushes a remote.
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { materializeProductTemplates, validProductName } from './create-product-templates'
import {
  findProtectedOverlap,
  type ProtectedOverlap,
  productDestinations,
  type Zones,
} from './lib/create-product-destinations'
import { CommandFailure, gateFlags, productCommands, readUtf8 } from './lib/create-product-process'

class Refusal extends Error {}
const skipDisclosure = 'gh default repository: not configured (--skip-gh-default)'
const stopped =
  'create-product: stopped; existing remotes, files and commits were preserved. Fix the cause and continue manually or use a new dedicated clone.'

function die(message: string): never {
  throw new Refusal(message)
}

function configureStack(name: string, web: boolean) {
  const file = '.dev/stack.yml'
  let text = readUtf8(file)
  function replace(from: string, to: string) {
    if (!text.includes(from)) throw new Error(`stack template missing: ${from}`)
    text = text.replace(from, to)
  }
  replace('name: cf-chemin-a\n', `name: ${name}\n`)
  replace('  path: apps/example-api\n', `  path: apps/${name}-api\n`)
  replace('  component: unkillable-kit\n', `  component: ${name}\n`)
  if (web) replace('  path: apps/example-web\n', `  path: apps/${name}-web\n`)
  else {
    const start = text.indexOf('\nfrontend:\n')
    const end = text.indexOf('\nshared:\n', start)
    if (start < 0 || end < 0) throw new Error('stack frontend block missing')
    text = `${text.slice(0, start)}\nfrontend: null${text.slice(end)}`
  }
  replace(
    '    - apps/example-api/.dev.vars\n',
    `    - apps/example-api/.dev.vars\n    - apps/${name}-api/.dev.vars\n`,
  )
  writeFileSync(file, text)
}

function configureStarters(name: string, webStarter: WebStarter | undefined) {
  function patch(file: string, replacements: [string, string][]) {
    let text = readUtf8(file)
    for (const [from, to] of replacements) {
      if (!text.includes(from)) throw new Error(`${file}: missing ${from}`)
      text = text.replaceAll(from, to)
    }
    writeFileSync(file, text)
  }
  const api = `apps/${name}-api`
  patch(`${api}/package.json`, [['starter-api', `${name}-api`]])
  // Generate Wrangler's runtime declarations outside the scanned App source tree.
  const packageFile = `${api}/package.json`
  const pkg = JSON.parse(readUtf8(packageFile))
  const typesPath = `../../.wrangler/${name}-worker-configuration.d.ts`
  pkg.scripts.types = `mkdir -p ../../.wrangler && wrangler types ${typesPath} --include-env=false`
  pkg.scripts.typecheck = `${pkg.scripts.types} && bun check --no-script --no-pretty -p tsconfig.json`
  writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`)
  const tsconfigFile = `${api}/tsconfig.json`
  const tsconfig = JSON.parse(readUtf8(tsconfigFile))
  tsconfig.include.push(typesPath)
  writeFileSync(tsconfigFile, `${JSON.stringify(tsconfig, null, 2)}\n`)
  patch(`${api}/wrangler.toml`, [['starter-api', `${name}-api`]])
  patch(`${api}/kit-schema-manifest.json`, [['apps/starter-api', api]])
  patch(`${api}/vitest.config.ts`, [['starter-api', `${name}-api`]])
  patch(`${api}/README.md`, [
    ['starter-api', `${name}-api`],
    ['<product>', name],
  ])
  if (!webStarter) return
  const shell = webStarter === 'web-shell'
  const id: [string, string] = [`starter-${webStarter}`, `${name}-web`]
  const title: [string, string] = shell
    ? ['Starter Web Shell', name]
    : ['Starter Web', `${name} Web`]
  const files: Record<string, [string, string][]> = {
    'package.json': [id],
    'vitest.config.ts': [id],
    'README.md': [id, ['starter-api', `${name}-api`], title],
    ...(shell
      ? { 'src/identity/identity.ts': [id, title] }
      : { 'index.html': [title], 'src/app.tsx': [title] }),
  }
  for (const [file, replacements] of Object.entries(files))
    patch(`apps/${name}-web/${file}`, replacements)
}

type WebStarter = 'web' | 'web-shell'
function chooseWebStarter(current: WebStarter | undefined, option: string): WebStarter {
  if (current) die('choose one of --web and --web-shell')
  return option === '--web' ? 'web' : 'web-shell'
}

type LaunchArgs = {
  name: string
  productOrigin: string
  accept: boolean
  commit: boolean
  webStarter?: WebStarter
  mcp: boolean
  skipGh: boolean
}

function parseArgs(args: string[]): LaunchArgs | undefined {
  let name = ''
  let productOrigin = ''
  let accept = false
  let commit = false
  let webStarter: WebStarter | undefined
  let mcp = false
  let skipGh = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    switch (arg) {
      case '--origin': {
        const value = args[++i]
        if (value === undefined) die('missing --origin value')
        if (productOrigin) die('duplicate --origin')
        productOrigin = value
        break
      }
      case '--accept-parent-origin':
        accept = true
        break
      case '--commit':
        commit = true
        break
      case '--web':
      case '--web-shell':
        webStarter = chooseWebStarter(webStarter, arg)
        break
      case '--mcp':
        mcp = true
        break
      case '--skip-gh-default':
        skipGh = true
        break
      case '-h':
      case '--help':
        console.log(
          `usage: bun ${gateFlags.join(' ')} scripts/kit/create-product.ts <name> --origin <owner>/<repo> --accept-parent-origin --commit [--web | --web-shell] [--mcp] [--skip-gh-default]`,
        )
        return
      default:
        if (arg.startsWith('-')) die(`unknown option: ${arg}`)
        if (name) die('only one name is allowed')
        name = arg
    }
  }
  return { name, productOrigin, accept, commit, webStarter, mcp, skipGh }
}

function requireInvocation({ name, productOrigin, accept, commit, skipGh }: LaunchArgs) {
  if (!validProductName(name))
    die('name must be a lowercase slug without edge hyphens (maximum 39 characters)')
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(productOrigin) ||
    productOrigin.endsWith('/.') ||
    productOrigin.endsWith('/..') ||
    productOrigin.startsWith('.')
  )
    die('--origin must be owner/repo')
  if (!accept) die('--accept-parent-origin is required for a dedicated clone')
  if (!commit) die('--commit is required for the two local commits')
  for (const command of ['git', 'node', 'bun', 'tar', 'realpath'])
    if (!Bun.which(command)) die(`${command} is required`)
  if (!(skipGh || Bun.which('gh'))) die('gh is required unless --skip-gh-default is specified')
}

async function main(args: string[]) {
  const options = parseArgs(args)
  if (!options) return
  requireInvocation(options)
  const { name, productOrigin, webStarter, mcp, skipGh } = options
  const web = webStarter !== undefined

  const commands = productCommands()
  const git = (...args: string[]) => commands.text('git', args)
  const gitInherit = (...args: string[]) => commands.checked('git', args)
  async function checkHookPolicy() {
    const hooks = await commands.run('git', ['config', '--get', 'core.hooksPath'], { quiet: true })
    if (hooks.code === 0)
      die(
        'custom core.hooksPath prevents installing Kit hooks; use a clone without an inherited hooksPath',
      )
    if (hooks.code !== 1) throw new CommandFailure(hooks.code)
    if (Object.keys(process.env).some((key) => key.startsWith('LEFTHOOK')))
      die('unset LEFTHOOK environment overrides so normal Kit hooks can run')
  }

  async function checkClone() {
    const root = await commands
      .text('git', ['rev-parse', '--show-toplevel'], { quiet: true })
      .catch((error) => {
        if (error instanceof CommandFailure && !error.signal)
          die('run at the root of a git work tree')
        throw error
      })
    if (realpathSync(process.cwd()) !== realpathSync(root))
      die('run at the root of the dedicated clone')
    const gitDir = await git('rev-parse', '--git-dir')
    const commonDir = await git('rev-parse', '--git-common-dir')
    if (realpathSync(gitDir) !== realpathSync(commonDir))
      die('linked/shared worktrees are not supported')
    if (
      (await git('worktree', 'list', '--porcelain'))
        .split('\n')
        .filter((line) => line.startsWith('worktree ')).length !== 1
    )
      die('multiple worktrees are not supported')
    if (await git('status', '--porcelain', '--untracked-files=all'))
      die('working tree must be clean')
    if (statSync(await git('rev-parse', '--git-path', 'MERGE_HEAD'), { throwIfNoEntry: false }))
      die('finish the merge first')
    await checkHookPolicy()
    if ((await git('remote')) !== 'origin')
      die('expected exactly one remote named origin; already rewired or not a fresh clone')
  }

  async function checkOrigins() {
    const parentUrl = await git('remote', 'get-url', 'origin')
    const protocol = ['https://github.com/', 'git@github.com:'].find((prefix) =>
      parentUrl.startsWith(prefix),
    )
    if (!protocol) die('parent origin must use a GitHub HTTPS or SSH URL')
    const parentId = parentUrl.slice(protocol.length).replace(/\.git$/, '')
    const newUrl = `${protocol}${productOrigin}.git`
    let zones: Zones
    let allowed: string[]
    try {
      zones = JSON.parse(readUtf8('config/kit/zero-edit-zones.json'))
      allowed = zones.kit_origin_allowlist.map((entry) => entry.toLowerCase())
    } catch (error) {
      console.error(error)
      die('parent must be allowlisted and Product origin must not be allowlisted')
    }
    if (!allowed.includes(parentId.toLowerCase()) || allowed.includes(productOrigin.toLowerCase()))
      die('parent must be allowlisted and Product origin must not be allowlisted')
    const ghConfig = await commands.run(
      'git',
      ['config', '--local', '--get-regexp', '^remote\\..*\\.gh-resolved$'],
      { capture: true },
    )
    if (ghConfig.bytes.length) die('existing gh default configuration is not a fresh clone')
    if (ghConfig.code !== 0 && ghConfig.code !== 1) throw new CommandFailure(ghConfig.code)
    return { parentUrl, newUrl, zones }
  }

  function checkProtectedPaths(zones: Zones, protectedPaths: string[]) {
    let overlap: ProtectedOverlap | undefined
    try {
      overlap = findProtectedOverlap(zones, protectedPaths)
    } catch (error) {
      console.error(error)
      die('Product destination overlaps a protected Kit path')
    }
    if (overlap !== undefined) {
      console.error(`create-product: ${overlap.path} overlaps protected path ${overlap.overlap}`)
      die('Product destination overlaps a protected Kit path')
    }
  }

  function checkDestinations(zones: Zones, newPaths: string[], protectedPaths: string[]) {
    checkProtectedPaths(zones, protectedPaths)
    for (const path of newPaths)
      if (lstatSync(path, { throwIfNoEntry: false })) die(`destination already exists: ${path}`)
    if (!statSync('apps/starter-api/package.json', { throwIfNoEntry: false })?.isFile())
      die('API starter missing')
    const webPackage = `apps/starter-${webStarter}/package.json`
    if (webStarter && !statSync(webPackage, { throwIfNoEntry: false })?.isFile())
      die(`${webStarter.replace('-', ' ')} starter missing`)
    if (!statSync('scripts/kit/create-product-templates.ts', { throwIfNoEntry: false })?.isFile())
      die('product templates helper missing')
  }

  async function readParent() {
    const hasRef = async (ref: string) =>
      (await commands.run('git', ['rev-parse', '--verify', `${ref}^{commit}`], { quiet: true }))
        .code === 0
    const headSha = await git('rev-parse', '--verify', 'HEAD^{commit}').catch((error) => {
      if (error instanceof CommandFailure && !error.signal) die('HEAD is not a commit')
      throw error
    })
    const parentSha = (await hasRef('refs/remotes/origin/main'))
      ? await git('rev-parse', 'refs/remotes/origin/main^{commit}')
      : (await hasRef('refs/heads/main'))
        ? await git('rev-parse', 'refs/heads/main^{commit}')
        : headSha
    if (headSha !== parentSha) die('HEAD must equal the inherited parent tip')
    return parentSha
  }

  async function rewire(parentUrl: string, newUrl: string) {
    await gitInherit('remote', 'rename', 'origin', 'upstream')
    await gitInherit('remote', 'add', 'origin', newUrl)
    await gitInherit('remote', 'set-url', '--push', 'upstream', 'no_push')
    if (
      (await git('remote', 'get-url', 'upstream')) !== parentUrl ||
      (await git('remote', 'get-url', '--push', 'upstream')) !== 'no_push' ||
      (await git('remote', 'get-url', 'origin')) !== newUrl
    )
      die('remote verification failed; preserve this state and fix forward')
    if (skipGh) console.log(skipDisclosure)
    else {
      const result = await commands.run('gh', ['repo', 'set-default', 'origin'])
      if (result.code !== 0)
        die(
          'gh default failed after remote rewrite; ensure the Product repository exists and authentication works, then run gh repo set-default origin and proceed manually or use a new clone',
        )
      if (
        (await commands.text('gh', ['repo', 'set-default', '--view'])) !== productOrigin ||
        (await git('config', '--local', '--get', 'remote.origin.gh-resolved').catch((error) => {
          if (error instanceof CommandFailure && error.code === 1) return ''
          throw error
        })) !== 'base'
      )
        die('gh default verification failed; fix forward manually')
    }
  }

  async function installHooks() {
    // Install the inherited lockfile and its prepare hook before either commit.
    await commands.checked('bun', ['install', '--frozen-lockfile'])
    for (const hook of ['pre-commit', 'commit-msg']) {
      const path = await git('rev-parse', '--git-path', `hooks/${hook}`)
      try {
        accessSync(path, constants.X_OK)
      } catch {
        die(`Kit ${hook} hook was not installed`)
      }
    }
  }

  let rewiring = false
  try {
    await checkClone()
    const { parentUrl, newUrl, zones } = await checkOrigins()
    const { appPaths, newPaths, protectedPaths } = productDestinations(name, web, mcp)
    // Dependabot has its own bounded canonical-generation exception in zero-edit.
    checkDestinations(zones, newPaths, protectedPaths)
    const parentSha = await readParent()

    // From here on failure is intentionally fix-forward: never reset or clean the clone.
    rewiring = true
    await rewire(parentUrl, newUrl)

    await installHooks()
    mkdirSync('config/product', { recursive: true })
    writeFileSync(
      'config/product/inheritance.json',
      `{\n  "version": 1,\n  "upstreamCommit": "${parentSha}"\n}\n`,
    )
    configureStack(name, web)
    await gitInherit('add', '--', 'config/product/inheritance.json', '.dev/stack.yml')
    await gitInherit('commit', '-m', 'chore(product): pin kit inheritance')

    for (const kind of web ? ['api', 'web'] : ['api']) {
      const target = `apps/${name}-${kind}`
      mkdirSync(target, { recursive: true })
      // Products set their own route budgets; the Starter inventory is specific to the Kit App.
      await commands.archive(
        ['archive', parentSha, `apps/starter-${kind === 'web' ? webStarter : kind}`],
        [
          '-x',
          '-C',
          target,
          '--strip-components=2',
          '--exclude=apps/starter-api/src/worker-configuration.d.ts',
          '--exclude=apps/starter-api/src/test/d1-budgets',
        ],
      )
    }
    configureStarters(name, webStarter)
    await commands.checked('bun', [
      ...gateFlags,
      'scripts/kit/kit-schema-sync.ts',
      '--app',
      `apps/${name}-api`,
      '--modules',
      'core,audit',
    ])
    materializeProductTemplates(name, web, mcp)
    await commands.checked('bun', ['install'])
    for (const app of appPaths) await gitInherit('add', '--', `${app}/package.json`)
    await commands.checked('bun', [...gateFlags, 'scripts/kit/configure-product-dependabot.ts'])
    // The commit hook checks formatting without rewriting files: format generated files first.
    const format = ['x', '--no-install', 'biome', 'check', '--write', '--files-ignore-unknown=true']
    const generated = [...appPaths, 'config/product/deploy-gate.json', 'docs/product/AGENTS.md']
    await commands.checked('bun', [...format, '--no-errors-on-unmatched', '--', ...generated])
    await commands.checked('bun', ['run', 'zero-edit'])
    await gitInherit(
      'add',
      '--',
      appPaths[0],
      'scripts/product/validate.sh',
      '.github/workflows/product-ci.yml',
      '.github/dependabot.yml',
      'config/product/deploy-gate.json',
      'docs/product/AGENTS.md',
      'config/product/coverage-order.txt',
      'bun.lock',
    )
    for (const app of appPaths.slice(1)) await gitInherit('add', '--', app)
    await gitInherit('commit', '-m', `chore(product): bootstrap ${name} apps`)
    await commands.checked('bun', ['run', 'validate:full'])
    await commands.checked('bash', ['scripts/product/validate.sh'])
    console.log(
      skipGh
        ? skipDisclosure
        : `gh default repository: ${await commands.text('gh', ['repo', 'set-default', '--view'])}`,
    )
    console.log(
      `Deferred operator steps: allow merge commits only (gh repo edit ${productOrigin} --enable-merge-commit --enable-squash-merge=false --enable-rebase-merge=false); git push -u origin main; configure CI App secrets; issue-triage init --dry-run then write; configure Cloudflare locally and perform cutover.`,
    )
  } catch (error) {
    if (rewiring && !(error instanceof Refusal)) console.error(stopped)
    throw error
  } finally {
    commands.close()
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof CommandFailure))
      console.error(`create-product: ${error instanceof Error ? error.message : error}`)
    process.exitCode = error instanceof CommandFailure ? error.code : 1
  }
}
